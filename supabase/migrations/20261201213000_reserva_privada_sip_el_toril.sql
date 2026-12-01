CREATE OR REPLACE FUNCTION contactia_privado.reservar_segun_horario(p_slug text, p_peticion uuid, p_zona uuid, p_fecha date, p_hora time without time zone, p_personas integer, p_nombre text, p_email text, p_telefono text, p_observaciones text, p_exigir_web boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare r public.restaurantes; instante timestamptz; civil timestamp; rangos jsonb;
 especial jsonb; dia text; franja text; minutos integer; desde integer; hasta integer;
 valido boolean:=false; candidato record; previo public.reservas;
begin
 if p_fecha is null or p_hora is null or extract(second from p_hora)<>0 or p_hora>=time '24:00'
    or p_zona is null or p_personas is null or p_personas not between 1 and 1000
    or p_peticion is null or p_nombre is null or length(trim(p_nombre)) not between 1 and 200
    or p_email is null or p_telefono is null or p_observaciones is null then
   raise exception 'DATOS_INVALIDOS' using errcode='22023'; end if;
 select * into r from public.restaurantes where slug=p_slug and (p_exigir_web is false or reservas_web_activas) for share;
 if not found then raise exception 'RESTAURANTE_NO_DISPONIBLE' using errcode='P0001'; end if;
 civil:=p_fecha+p_hora; instante:=civil at time zone r.zona_horaria;
 -- No interpretar silenciosamente horas inexistentes o ambiguas del cambio horario.
 if instante at time zone r.zona_horaria<>civil or
    (instante-interval '1 hour') at time zone r.zona_horaria=civil or
    (instante+interval '1 hour') at time zone r.zona_horaria=civil then
   raise exception 'HORA_AMBIGUA' using errcode='22023'; end if;
 select * into previo from public.reservas where restaurante_id=r.id and peticion_id=p_peticion;
 if found then
   if previo.inicio<>instante or previo.zona_id<>p_zona or previo.personas<>p_personas
    or previo.nombre<>p_nombre or previo.email<>p_email or previo.telefono<>p_telefono
    or previo.observaciones<>p_observaciones then raise exception 'PETICION_REUTILIZADA' using errcode='22023'; end if;
   if previo.estado='cancelada' then raise exception 'PETICION_CANCELADA' using errcode='P0001'; end if;
   return previo.id;
 end if;
 perform contactia_privado.validar_horario_reserva(r.id,p_fecha,p_hora);
 perform 1 from public.zonas where id=p_zona and restaurante_id=r.id and estado='activo' for share;
 if not found then raise exception 'ZONA_NO_DISPONIBLE' using errcode='P0001'; end if;
 -- Primero la mesa individual adecuada más pequeña; después combinaciones.
 -- No se acepta ninguna lista de mesas procedente del navegador.
 for candidato in
  select array[m.id] as ids from public.mesas m
  where m.restaurante_id=r.id and m.zona_id=p_zona and m.estado='libre'
   and p_personas between m.min_personas and m.capacidad order by m.capacidad,m.id
 loop
  begin
   return public.crear_reserva(r.id,p_peticion,candidato.ids,instante,p_personas,p_nombre,p_email,p_telefono,p_observaciones);
  exception when exclusion_violation then null; end;
 end loop;
 for candidato in
  select array_agg(cm.mesa_id order by cm.mesa_id) as ids
  from public.combinaciones_mesas c join public.combinacion_mesas cm on cm.combinacion_id=c.id
  join public.mesas m on m.id=cm.mesa_id and m.restaurante_id=c.restaurante_id
  where c.restaurante_id=r.id and c.zona_id=p_zona and c.activa and p_personas between c.min_personas and c.max_personas
  group by c.id having count(*) between 2 and 20 and bool_and(m.estado='libre' and m.zona_id=p_zona)
  order by sum(m.capacidad),c.id
 loop
  begin
   return public.crear_reserva(r.id,p_peticion,candidato.ids,instante,p_personas,p_nombre,p_email,p_telefono,p_observaciones);
  exception when exclusion_violation then null; end;
 end loop;
 raise exception 'SIN_DISPONIBILIDAD' using errcode='P0001';
end $function$;

revoke all on function contactia_privado.reservar_segun_horario(text,uuid,uuid,date,time,integer,text,text,text,text,boolean) from public, anon, authenticated;
grant execute on function contactia_privado.reservar_segun_horario(text,uuid,uuid,date,time,integer,text,text,text,text,boolean) to service_role;

create or replace function public.reservar_web(p_slug text, p_peticion uuid, p_zona uuid, p_fecha date,
  p_hora time, p_personas integer, p_nombre text, p_email text, p_telefono text, p_observaciones text default '')
returns uuid language sql set search_path = '' as $$
  select contactia_privado.reservar_segun_horario(p_slug,p_peticion,p_zona,p_fecha,p_hora,p_personas,p_nombre,p_email,p_telefono,p_observaciones,true);
$$;

create function public.reservar_piloto_el_toril(p_peticion uuid, p_zona uuid, p_fecha date,
  p_hora time, p_personas integer, p_nombre text, p_email text, p_telefono text, p_observaciones text)
returns uuid language sql set search_path = '' as $$
  select contactia_privado.reservar_segun_horario('restaurante-el-toril',p_peticion,p_zona,p_fecha,p_hora,p_personas,p_nombre,p_email,p_telefono,p_observaciones,false);
$$;

create function public.consultar_disponibilidad_piloto_el_toril(p_fecha date, p_hora time, p_zona uuid, p_personas integer)
returns jsonb language sql set search_path = '' as $$
  select contactia_privado.consultar_disponibilidad('restaurante-el-toril',p_fecha,p_hora,p_zona,p_personas,false);
$$;

revoke all on function public.reservar_piloto_el_toril(uuid,uuid,date,time,integer,text,text,text,text) from public, anon, authenticated;
revoke all on function public.consultar_disponibilidad_piloto_el_toril(date,time,uuid,integer) from public, anon, authenticated;
grant execute on function public.reservar_piloto_el_toril(uuid,uuid,date,time,integer,text,text,text,text) to service_role;
grant execute on function public.consultar_disponibilidad_piloto_el_toril(date,time,uuid,integer) to service_role;

create or replace function public.preparar_aviso_nueva_reserva_restaurante(p_reserva uuid, p_remitente text)
returns jsonb language plpgsql set search_path = '' as $$
declare mensaje jsonb;
begin
  insert into contactia_privado.avisos_nueva_reserva_restaurante(reserva_id, contenido)
  select r.id, jsonb_build_object(
    'from', p_remitente,
    'to', jsonb_build_array(lower(trim(c.datos->>'contacto_email'))),
    'subject', 'Nueva reserva · ' || t.nombre,
    'text', 'Nueva reserva en ' || t.nombre || E'\n\n' ||
      'Fecha y hora: ' || to_char(r.inicio at time zone t.zona_horaria,'DD/MM/YYYY HH24:MI') || E'\n' ||
      'Personas: ' || r.personas || E'\n' ||
      'Zona: ' || z.nombre || E'\n' ||
      'Referencia: ' || r.id || E'\n\n' ||
      'Puede consultar los detalles en el panel de Contactia.'
  )
  from public.reservas r
  join public.restaurantes t on t.id=r.restaurante_id
  join public.zonas z on z.id=r.zona_id and z.restaurante_id=t.id
  join contactia_privado.configuracion_interna_restaurantes c on c.restaurante_id=t.id
  where r.id=p_reserva and t.slug='restaurante-el-toril'
    and r.estado='confirmada' and r.reprogramado_en is null
    and r.creado_en > now()-interval '23 hours' and r.inicio > now()
    and nullif(trim(c.datos->>'contacto_email'),'') is not null
  on conflict (reserva_id) do nothing;

  select a.contenido into mensaje
  from contactia_privado.avisos_nueva_reserva_restaurante a
  join public.reservas r on r.id=a.reserva_id
  join public.restaurantes t on t.id=r.restaurante_id
  join contactia_privado.configuracion_interna_restaurantes c on c.restaurante_id=t.id
  where a.reserva_id=p_reserva and a.id_proveedor is null
    and t.slug='restaurante-el-toril'
    and r.estado='confirmada' and r.reprogramado_en is null
    and r.creado_en > now()-interval '23 hours' and r.inicio > now()
    and a.contenido->'to'->>0=lower(trim(c.datos->>'contacto_email'));
  return mensaje;
end;
$$;
