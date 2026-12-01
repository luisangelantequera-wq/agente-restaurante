'use strict';
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const { createClient } = require('@supabase/supabase-js');
const config = require('../config/supabase-desarrollo.json');
const { fechaValida } = require('./ajustes-restaurante');
const { enviarConfirmacion, mensajeConfirmacion } = require('./correo-supabase');
const { enviarAvisoNuevaReserva } = require('./aviso-nueva-reserva-supabase');
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const HASH=/^[a-f0-9]{64}$/;
function secretoGestion(env,slug,peticion){return crypto.createHmac('sha256',env.CONTACTIA_SUPABASE_SERVER_KEY).update(`contactia:gestion:v1:${slug}:${peticion.toLowerCase()}`).digest('hex');}
function hashGestion(token){return crypto.createHash('sha256').update(token).digest('hex');}
function claveServidorValida(clave) {
  if (typeof clave !== 'string') return false;
  if (clave.startsWith('sb_secret_')) return clave.length>20;
  try { return JSON.parse(Buffer.from(clave.split('.')[1], 'base64url')).role === 'service_role'; }
  catch { return false; }
}
function clienteServidor(env) {
  return createClient(config.url, env.CONTACTIA_SUPABASE_SERVER_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(12000) }) }
  });
}
async function verificarTurnstile({ token, ip, hostname, peticion, secret, action='reservar', fetchImpl = fetch }) {
  const respuesta = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ secret, response: token, remoteip: ip }), signal: AbortSignal.timeout(8000)
  });
  if (!respuesta.ok) throw new Error('Turnstile no disponible');
  const datos = await respuesta.json();
  return datos.success === true && datos.hostname === hostname && datos.action === action && datos.cdata === peticion;
}
function validarReserva(body,{permitirSinCorreo=false}={}) {
  const permitidos = ['accion','slug','peticion_id','zona_id','fecha','hora','personas','nombre','email','telefono','observaciones','turnstile_token','whatsapp_autorizado'];
  const sinCorreo=permitirSinCorreo&&body.correo_no_comprendido===true&&body.email===''&&body.whatsapp_autorizado===true;
  if(permitirSinCorreo)permitidos.push('correo_no_comprendido');
  if(Object.hasOwn(body,'correo_no_comprendido')&&!sinCorreo)return false;
  if(Object.hasOwn(body,'whatsapp_autorizado') && typeof body.whatsapp_autorizado!=='boolean')return false;
  if (Object.keys(body).some(k => !permitidos.includes(k)) || typeof body.peticion_id!=='string' || typeof body.zona_id!=='string' || typeof body.hora!=='string' ||
      !UUID.test(body.peticion_id) || !UUID.test(body.zona_id) ||
      !fechaValida(body.fecha) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(body.hora) ||
      !Number.isInteger(body.personas) || body.personas<1 || body.personas>1000) return false;
  for (const [campo,maximo] of [['nombre',200],['email',254],['telefono',40],['observaciones',4000]]) {
    const valor=body[campo];
    if (typeof valor !== 'string' || valor.length>maximo || /[\x00-\x1f\x7f]/.test(valor)) return false;
  }
  return body.nombre.trim().length>0 && (sinCorreo||/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) &&
    /^\+?[0-9 ()-]{7,40}$/.test(body.telefono) && typeof body.turnstile_token==='string' &&
    body.turnstile_token.length>0 && body.turnstile_token.length<=2048;
}

function fallo(status,mensaje,codigo){throw Object.assign(new Error(mensaje),{status,codigo});}
async function registrarReserva({cliente,env,body,correo=enviarConfirmacion,whatsapp}){
  const secreto=secretoGestion(env,body.slug,body.peticion_id);
  const sinCorreo=body.correo_no_comprendido===true;
  if(sinCorreo&&!(env.CONTACTIA_SUPABASE_WHATSAPP_ENABLED==='1'&&body.email===''&&body.whatsapp_autorizado===true))fallo(422,'Falta la autorización para WhatsApp.');
  const resultado=await cliente.rpc(sinCorreo?'reservar_voz_sin_correo':'reservar_web_con_avisos',{
    p_slug:body.slug,p_peticion:body.peticion_id,p_zona:body.zona_id,p_fecha:body.fecha,p_hora:body.hora,
    p_personas:body.personas,p_nombre:body.nombre.trim(),p_email:body.email,p_telefono:body.telefono,p_observaciones:body.observaciones,p_hash:hashGestion(secreto),
    p_whatsapp:env.CONTACTIA_SUPABASE_WHATSAPP_ENABLED==='1' && body.whatsapp_autorizado===true
  });
  if (resultado.error) {
    const codigo=resultado.error.code, mensaje=resultado.error.message;
    if (codigo==='23P01' || mensaje==='SIN_DISPONIBILIDAD') fallo(409,'No quedan mesas para esos datos. Prueba otra hora o zona.');
    if (mensaje==='FUERA_HORARIO') fallo(422,'El restaurante no admite reservas a esa hora o en esa fecha.');
    if (codigo==='22023') fallo(422,'Revisa los datos, la hora y la antelación de la reserva.');
    if (['ZONA_NO_DISPONIBLE','RESTAURANTE_NO_DISPONIBLE','PETICION_CANCELADA'].includes(mensaje)) fallo(409,'No se puede confirmar esta solicitud. Actualiza el formulario.');
    throw new Error('Reserva no disponible');
  }
  if (typeof resultado.data!=='string' || !UUID.test(resultado.data)) throw new Error('Respuesta no válida');
  if(env.CONTACTIA_SUPABASE_GESTION_VOZ_ENABLED==='1')await require('./codigo-gestion-voz').registrar({cliente,env,body,hash:hashGestion(secreto)});
  const avisoRestaurante=enviarAvisoNuevaReserva({cliente,env,slug:body.slug,reserva:resultado.data});
  // El correo nunca convierte una reserva confirmada en un error de creación.
  if(sinCorreo){
    let estado='pendiente';
    try{estado=await (whatsapp||require('./avisos-supabase').enviarSinCorreo)({cliente,env,reserva:resultado.data,hash:hashGestion(secreto)});}catch{}
    await avisoRestaurante;
    return {ok:true,referencia:`PRUEBA-${resultado.data}`,mensaje:estado==='aceptado'?'Reserva de prueba confirmada. La confirmación por WhatsApp ha sido aceptada por el proveedor.':'Reserva de prueba confirmada. El WhatsApp está pendiente de revisión; todavía no podemos confirmar su envío.',gestion_url:`/gestion-prueba.html#restaurante=${body.slug}&token=${secreto}`};
  }
  let estadoCorreo='pendiente';
  try{estadoCorreo=await correo({cliente,env,slug:body.slug,peticion:body.peticion_id,hash:hashGestion(secreto),token:secreto});}catch{}
  await avisoRestaurante;
  return {ok:true,referencia:`PRUEBA-${resultado.data}`,mensaje:mensajeConfirmacion(estadoCorreo),
    gestion_url:`/gestion-prueba.html#restaurante=${body.slug}&token=${secreto}`};
}
function crearHandler({ env=process.env, clientFactory=clienteServidor, turnstile=verificarTurnstile, correo=enviarConfirmacion, correoGestion, whatsappGestion, whatsapp }={}) {
  return async function(req,res,body) {
    const enviar=(status,datos)=>{
      res.statusCode=status; res.setHeader('Content-Type','application/json; charset=utf-8');
      res.setHeader('Cache-Control','private, no-store');res.setHeader('X-Content-Type-Options','nosniff');
      return res.end(JSON.stringify(datos));
    };
    if (env.VERCEL_ENV!=='preview' || env.VERCEL_GIT_COMMIT_REF!=='migracion-supabase-fase-1' ||
        env.CONTACTIA_WEB_SUPABASE_ENABLED!=='1') return enviar(404,{ok:false,error:'Formulario no disponible.'});
    const host=String(req.headers?.host||'').toLowerCase();
    const hosts=[env.VERCEL_URL,env.VERCEL_BRANCH_URL,env.CONTACTIA_PUBLIC_HOSTNAME].filter(Boolean).map(h=>h.toLowerCase());
    if (req.method!=='POST' || !/^[a-z0-9.-]+$/.test(host) || !hosts.includes(host) ||
        req.headers.origin!==`https://${host}` || (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site']!=='same-origin')) {
      return enviar(403,{ok:false,error:'Solicitud no autorizada.'});
    }
    if (!String(req.headers['content-type']||'').startsWith('application/json')) return enviar(415,{ok:false,error:'Formato no admitido.'});
    if (!body || typeof body!=='object' || Array.isArray(body) || Buffer.byteLength(JSON.stringify(body))>16000) return enviar(400,{ok:false,error:'Solicitud no válida.'});
    if (!['supabase_web_config','supabase_web_reservar','supabase_web_chat_config','supabase_web_fecha','supabase_web_disponibilidad','supabase_web_informacion','supabase_voz_sesion','supabase_voz_turno','supabase_gestion_consultar','supabase_gestion_cancelar','supabase_gestion_reprogramar'].includes(body.accion) || !['prueba-sol','prueba-luna','prueba-cielo'].includes(body.slug)) {
      return enviar(400,{ok:false,error:'Solicitud no válida.'});
    }
    const reservar=body.accion==='supabase_web_reservar';
    const voz=body.accion==='supabase_voz_sesion',turnoVoz=body.accion==='supabase_voz_turno';
    if(turnoVoz){
      if(!require('./voz-supabase').configurada(env)||body.slug!=='prueba-sol')return enviar(404,{ok:false,error:'Voz no disponible.'});
      if(Object.keys(body).some(k=>!['accion','slug','conversacion_token','mensaje'].includes(k))||typeof body.conversacion_token!=='string'||body.conversacion_token.length>12000||
        typeof body.mensaje!=='string'||!body.mensaje.trim()||body.mensaje.length>1000||/[\x00-\x1f\x7f]/.test(body.mensaje))return enviar(400,{ok:false,error:'Turno de voz no válido.'});
    }
    if(voz){
      if(!require('./voz-supabase').configurada(env)||body.slug!=='prueba-sol')return enviar(404,{ok:false,error:'La llamada de prueba todavía no está disponible.'});
      if(Object.keys(body).some(k=>!['accion','slug','peticion_id','turnstile_token'].includes(k))||typeof body.peticion_id!=='string'||!UUID.test(body.peticion_id)||
        typeof body.turnstile_token!=='string'||!body.turnstile_token.length||body.turnstile_token.length>2048)return enviar(400,{ok:false,error:'Solicitud de voz no válida.'});
    }
    const informativa=body.accion==='supabase_web_informacion';
    if(informativa && (typeof body.pregunta!=='string'||!body.pregunta.trim()||body.pregunta.length>500||/[\x00-\x1f\x7f]/.test(body.pregunta)||
      Object.keys(body).some(k=>!['accion','slug','pregunta'].includes(k))))return enviar(400,{ok:false,error:'Pregunta no válida.'});
    const gestion=body.accion.startsWith('supabase_gestion_'), accionGestion=gestion?body.accion.slice('supabase_gestion_'.length):null;
    const mutacionGestion=gestion&&accionGestion!=='consultar';
    if(gestion){
      const permitidos=['accion','slug','token',...(mutacionGestion?['operacion_id','inicio_anterior']:[]),...(accionGestion==='reprogramar'?['fecha','hora']:[])];
      if(Object.keys(body).some(k=>!permitidos.includes(k)) || typeof body.token!=='string' || !HASH.test(body.token) ||
        (mutacionGestion&&(typeof body.operacion_id!=='string'||!UUID.test(body.operacion_id)||typeof body.inicio_anterior!=='string'||
          !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(body.inicio_anterior)||!Number.isFinite(Date.parse(body.inicio_anterior)))) ||
        (accionGestion==='reprogramar'&&(!fechaValida(body.fecha)||typeof body.hora!=='string'||!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(body.hora)))){
        return enviar(400,{ok:false,error:'Solicitud de gestión no válida.'});
      }
    }
    const calendario=body.accion==='supabase_web_fecha', disponibilidad=body.accion==='supabase_web_disponibilidad';
    if (calendario || disponibilidad) {
      const permitidos=['accion','slug','fecha',...(disponibilidad?['hora','personas','zona_id']:[])];
      if (Object.keys(body).some(k=>!permitidos.includes(k)) || !fechaValida(body.fecha) ||
          (disponibilidad && (typeof body.hora!=='string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(body.hora) ||
           typeof body.zona_id!=='string' || !UUID.test(body.zona_id) || !Number.isInteger(body.personas) || body.personas<1 || body.personas>1000))) {
        return enviar(400,{ok:false,error:'Revisa la fecha, hora, personas y zona.'});
      }
    }
    if (reservar && !validarReserva(body)) return enviar(400,{ok:false,error:'Revisa los datos del formulario y la verificación.'});
    if (!claveServidorValida(env.CONTACTIA_SUPABASE_SERVER_KEY) || !env.TURNSTILE_SECRET_KEY ||
        !env.TURNSTILE_SITE_KEY || /00000000000000000000/.test(env.TURNSTILE_SITE_KEY)) {
      return enviar(503,{ok:false,error:'El formulario todavía no está disponible. Inténtalo más tarde.'});
    }
    // Cabeceras sobrescritas por Vercel. No usar CF-Connecting-IP suministrada por el navegador.
    const ip=String(req.headers['x-vercel-forwarded-for']||req.headers['x-forwarded-for']||'').split(',')[0].trim();
    if (!isIP(ip)) return enviar(400,{ok:false,error:'No se pudo verificar el origen de la solicitud.'});
    try {
      const cliente=clientFactory(env);
      const clave=crypto.createHmac('sha256',env.CONTACTIA_SUPABASE_SERVER_KEY).update(ip).digest('hex');
      const motorVoz=turnoVoz?require('./conversacion-voz-servidor'):null;
      const sesionVoz=turnoVoz?motorVoz.abrir(env,body.conversacion_token,{slug:body.slug,host,huella:clave}):null;
      const limite=await cliente.rpc('consumir_limite_web',{p_clave:clave,p_accion:reservar||voz||mutacionGestion?'reserva':'lectura'});
      if (limite.error) throw new Error('Límite no disponible');
      if (limite.data!==true) {res.setHeader('Retry-After','60');return enviar(429,{ok:false,error:'Demasiados intentos. Espera un minuto.'});}
      if(turnoVoz){
        return enviar(200,await motorVoz.procesar({env,sesion:sesionVoz,mensaje:body.mensaje,cliente,correoGestion,whatsappGestion,reservar:async datos=>{
          const reserva={accion:'supabase_web_reservar',slug:body.slug,...datos,turnstile_token:'autorizado-en-iniciar-voz',whatsapp_autorizado:datos.whatsapp_autorizado===true};
          if(!validarReserva(reserva,{permitirSinCorreo:sesionVoz.whatsappDisponible===true}))fallo(400,'Revise los datos de la reserva.');
          const cuota=await cliente.rpc('consumir_limite_web',{p_clave:clave,p_accion:'reserva'});
          if(cuota.error)throw Error('No se pudo verificar el límite.');
          if(cuota.data!==true)fallo(429,'Demasiados intentos. Espere un minuto.');
          return registrarReserva({cliente,env,body:reserva,correo,whatsapp});
        }}));
      }
      if(voz){
        const humano=await turnstile({token:body.turnstile_token,ip,hostname:host,peticion:body.peticion_id,secret:env.TURNSTILE_SECRET_KEY,action:'iniciar_voz'});
        if(!humano)return enviar(403,{ok:false,error:'Repita la verificación para iniciar la llamada.'});
        const restaurante=await cliente.from('restaurantes').select('id,nombre,zona_horaria').eq('slug',body.slug).eq('reservas_web_activas',true).maybeSingle();
        if(restaurante.error)throw Error('voz');
        if(!restaurante.data)return enviar(404,{ok:false,error:'Restaurante no disponible.'});
        const zonas=await cliente.from('zonas').select('id,nombre').eq('restaurante_id',restaurante.data.id).eq('estado','activo').order('nombre');
        if(zonas.error)throw Error('Zonas no disponibles');
        if(!zonas.data?.length)return enviar(409,{ok:false,error:'No hay zonas abiertas para reservar.'});
        const acceso=require('./voz-supabase').sesion(env,body.slug,body.peticion_id);
        const config={nombre:restaurante.data.nombre,zonaHoraria:restaurante.data.zona_horaria||'Europe/Madrid',zonas:zonas.data};
        return enviar(200,{ok:true,...acceso,conversacion_token:require('./conversacion-voz-servidor').iniciar(env,{slug:body.slug,host,huella:clave,room:acceso.room,peticion:body.peticion_id,config})});
      }
      if(informativa){
        const resultado=await cliente.from('restaurantes').select('nombre,telefono_publico,direccion,web,informacion_publica,zona_horaria,horario_reservas,dias_cierre,cierres_especiales')
          .eq('slug',body.slug).eq('reservas_web_activas',true).maybeSingle();
        if(resultado.error)throw Error('informacion');
        if(!resultado.data)return enviar(404,{ok:false,error:'Restaurante no disponible.'});
        return enviar(200,{ok:true,respuesta:require('./informacion-publica-respuestas').responder(resultado.data,body.pregunta)});
      }
      if(gestion){
        const resultado=await require('./correo-gestion-supabase').gestionar({cliente,env,enviarCorreo:correoGestion,enviarWhatsApp:whatsappGestion,args:{p_slug:body.slug,p_hash:hashGestion(body.token),p_accion:accionGestion,
          p_operacion:mutacionGestion?body.operacion_id:null,p_inicio_anterior:mutacionGestion?body.inicio_anterior:null,
          p_fecha:accionGestion==='reprogramar'?body.fecha:null,p_hora:accionGestion==='reprogramar'?body.hora:null}});
        if(resultado.error){
          const {code,message}=resultado.error;
          if(code==='P0002')return enviar(404,{ok:false,error:'Este enlace no está disponible o ha caducado.'});
          if(code==='40001')return enviar(409,{ok:false,error:'La reserva ha cambiado. Actualice los datos antes de continuar.'});
          if(code==='23P01')return enviar(409,{ok:false,error:'Las mesas de su reserva no están disponibles a esa hora. Elija otra hora o fecha.'});
          if(message==='FUERA_HORARIO')return enviar(422,{ok:false,error:'La hora elegida está fuera del horario de reservas de ese día.'});
          if(code==='22023')return enviar(422,{ok:false,error:'Revise la fecha, la hora, la antelación mínima y la disponibilidad de la zona.'});
          if(code==='55000')return enviar(409,{ok:false,error:'El estado de la reserva ya no permite esta operación. Actualice los datos.'});
          throw new Error('Gestión no disponible');
        }
        const d=resultado.data;
        if(!d||typeof d.referencia!=='string'||typeof d.inicio!=='string'||typeof d.puede_cambiar!=='boolean'||typeof d.puede_cancelar!=='boolean')throw new Error('Respuesta no válida');
        const reserva={};for(const k of ['referencia','restaurante','nombre','fecha','hora','personas','zona','estado','inicio','puede_cambiar','puede_cancelar'])reserva[k]=d[k];
        return enviar(200,{ok:true,reserva});
      }
      if (calendario || disponibilidad) {
        const resultado=await cliente.rpc('consultar_disponibilidad_web',{p_slug:body.slug,p_fecha:body.fecha,
          p_hora:disponibilidad?body.hora:null,p_zona:disponibilidad?body.zona_id:null,p_personas:disponibilidad?body.personas:null});
        if (resultado.error) {
          if (resultado.error.message==='FUERA_HORARIO') return enviar(422,{ok:false,codigo:'FUERA_HORARIO',error:'El restaurante no admite reservas a esa hora o en esa fecha.'});
          if (resultado.error.message==='ZONA_NO_DISPONIBLE') return enviar(409,{ok:false,error:'La zona ya no está disponible. Inicia una nueva reserva para consultar las zonas abiertas.'});
          if (resultado.error.code==='22023') return enviar(422,{ok:false,error:'Revisa la fecha, la hora y la antelación mínima de la reserva.'});
          throw new Error('Consulta no disponible');
        }
        const d=resultado.data;
        if (disponibilidad && typeof d?.disponible==='boolean') return enviar(200,{ok:true,disponible:d.disponible});
        if (calendario && typeof d?.fecha_admitida==='boolean' && Array.isArray(d.horario) && d.horario.every(h=>typeof h==='string' && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(h))) {
          return enviar(200,{ok:true,fecha_admitida:d.fecha_admitida,horario:d.horario});
        }
        throw new Error('Respuesta no válida');
      }
      if (!reservar) {
        const restaurante=await cliente.from('restaurantes').select('id,nombre,zona_horaria').eq('slug',body.slug).eq('reservas_web_activas',true).maybeSingle();
        if (restaurante.error) throw new Error('Configuración no disponible');
        if (!restaurante.data) return enviar(404,{ok:false,error:'Restaurante no disponible.'});
        const zonas=await cliente.from('zonas').select('id,nombre').eq('restaurante_id',restaurante.data.id).eq('estado','activo').order('nombre');
        if (zonas.error) throw new Error('Zonas no disponibles');
        return enviar(200,{ok:true,nombre:restaurante.data.nombre,zonas:zonas.data,siteKey:env.TURNSTILE_SITE_KEY,
          ...(env.CONTACTIA_SUPABASE_WHATSAPP_ENABLED==='1'?{whatsappDisponible:true}:{}),
          ...(body.slug==='prueba-sol'&&require('./voz-supabase').configurada(env)?{vozDisponible:true}:{}),
          ...(body.accion==='supabase_web_chat_config'?{zonaHoraria:restaurante.data.zona_horaria||'Europe/Madrid'}:{})});
      }
      const humano=await turnstile({token:body.turnstile_token,ip,hostname:host,peticion:body.peticion_id,secret:env.TURNSTILE_SECRET_KEY});
      if (!humano) return enviar(403,{ok:false,error:'Repite la verificación de seguridad.'});
      return enviar(200,await registrarReserva({cliente,env,body,correo}));
    } catch(error) {
      if([400,403,409,422,429].includes(error.status))return enviar(error.status,{ok:false,error:error.message});
      return enviar(503,{ok:false,error:reservar?'No se pudo comprobar el resultado. Reintenta con los mismos datos y la misma solicitud para evitar duplicados.':'El servicio no está disponible. Inténtalo más tarde.'});
    }
  };
}
module.exports=crearHandler();
module.exports.crearHandler=crearHandler;
module.exports.validarReserva=validarReserva;
module.exports.verificarTurnstile=verificarTurnstile;
module.exports.clienteServidor=clienteServidor;
module.exports.claveServidorValida=claveServidorValida;
module.exports.secretoGestion=secretoGestion;
module.exports.hashGestion=hashGestion;

module.exports.registrarReserva=registrarReserva;
