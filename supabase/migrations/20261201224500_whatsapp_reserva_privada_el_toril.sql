create function public.reservar_piloto_el_toril_sin_correo(p_peticion uuid, p_zona uuid, p_fecha date,
  p_hora time, p_personas integer, p_nombre text, p_email text, p_telefono text, p_observaciones text, p_hash text)
returns uuid language plpgsql set search_path = '' as $$
declare rid uuid; restaurante bigint;
begin
  if p_email is distinct from '' or p_hash is null or p_hash !~ '^[a-f0-9]{64}$'
     or p_telefono is null or p_telefono !~ '^\+34[67][0-9]{8}$' then
    raise exception 'DATOS_INVALIDOS' using errcode='22023';
  end if;
  rid:=public.reservar_piloto_el_toril(p_peticion,p_zona,p_fecha,p_hora,p_personas,p_nombre,p_email,p_telefono,p_observaciones);
  select restaurante_id into strict restaurante from public.reservas where id=rid;
  insert into contactia_privado.enlaces_gestion(hash,restaurante_id,reserva_id)
    values(p_hash,restaurante,rid) on conflict do nothing;
  if not exists(select 1 from contactia_privado.enlaces_gestion where hash=p_hash and reserva_id=rid) then
    raise exception 'ENLACE_INVALIDO' using errcode='22023';
  end if;
  insert into contactia_privado.contactos_reserva_web(reserva_id,whatsapp_autorizado,correo_no_comprendido,consentimiento_version)
    values(rid,true,true,'confirmacion-sin-correo-v1') on conflict do nothing;
  if not exists(select 1 from contactia_privado.contactos_reserva_web where reserva_id=rid and whatsapp_autorizado and correo_no_comprendido) then
    raise exception 'CONSENTIMIENTO_CAMBIADO' using errcode='22023';
  end if;
  return rid;
end;
$$;
revoke all on function public.reservar_piloto_el_toril_sin_correo(uuid,uuid,date,time,integer,text,text,text,text,text) from public, anon, authenticated;
grant execute on function public.reservar_piloto_el_toril_sin_correo(uuid,uuid,date,time,integer,text,text,text,text,text) to service_role;
