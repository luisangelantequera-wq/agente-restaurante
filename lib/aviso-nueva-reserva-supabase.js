'use strict';

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

async function enviarAvisoNuevaReserva({cliente,env,slug,reserva,fetchImpl=fetch}) {
  if (slug!=='restaurante-el-toril' || env.VERCEL_ENV!=='preview' ||
      env.VERCEL_GIT_COMMIT_REF!=='migracion-supabase-fase-1' ||
      env.CONTACTIA_SUPABASE_EMAIL_ENABLED!=='1' || !env.RESEND_API_KEY ||
      !env.EMAIL_FROM || /[\r\n]/.test(env.EMAIL_FROM)) return;

  try {
    const {data:mensaje,error}=await cliente.rpc('preparar_aviso_nueva_reserva_restaurante',{
      p_reserva:reserva,p_remitente:env.EMAIL_FROM
    });
    if(error)throw error;
    if(!mensaje || mensaje.to?.length!==1 || !EMAIL.test(mensaje.to[0]))return;

    const respuesta=await fetchImpl('https://api.resend.com/emails',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(7000),
      headers:{Authorization:`Bearer ${env.RESEND_API_KEY}`,'Content-Type':'application/json',
        'Idempotency-Key':`contactia-aviso-nueva-reserva-v1/${reserva}`},
      body:JSON.stringify(mensaje)
    });
    if(!respuesta.ok){console.warn('Contactia: aviso interno no aceptado',respuesta.status);return;}
    const {id}=await respuesta.json();
    if(typeof id!=='string' || id.length<1 || id.length>100)throw Error('Respuesta no válida');
    const guardado=await cliente.rpc('finalizar_aviso_nueva_reserva_restaurante',{
      p_reserva:reserva,p_id_proveedor:id
    });
    if(guardado.error)throw guardado.error;
  }catch{
    console.warn('Contactia: no se pudo completar el aviso interno de nueva reserva.');
  }
}

module.exports={enviarAvisoNuevaReserva};
