create table contactia_privado.avisos_nueva_reserva_restaurante (
  reserva_id uuid primary key references public.reservas(id) on delete cascade,
  contenido jsonb not null,
  id_proveedor text
);
alter table contactia_privado.avisos_nueva_reserva_restaurante enable row level security;
revoke all on contactia_privado.avisos_nueva_reserva_restaurante from public, anon, authenticated;
grant select, insert, update on contactia_privado.avisos_nueva_reserva_restaurante to service_role;

create function public.preparar_aviso_nueva_reserva_restaurante(p_reserva uuid, p_remitente text)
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
    and t.reservas_web_activas and r.estado='confirmada' and r.reprogramado_en is null
    and r.creado_en > now()-interval '23 hours' and r.inicio > now()
    and nullif(trim(c.datos->>'contacto_email'),'') is not null
  on conflict (reserva_id) do nothing;

  select a.contenido into mensaje
  from contactia_privado.avisos_nueva_reserva_restaurante a
  join public.reservas r on r.id=a.reserva_id
  join public.restaurantes t on t.id=r.restaurante_id
  join contactia_privado.configuracion_interna_restaurantes c on c.restaurante_id=t.id
  where a.reserva_id=p_reserva and a.id_proveedor is null
    and t.slug='restaurante-el-toril' and t.reservas_web_activas
    and r.estado='confirmada' and r.reprogramado_en is null
    and r.creado_en > now()-interval '23 hours' and r.inicio > now()
    and a.contenido->'to'->>0=lower(trim(c.datos->>'contacto_email'));
  return mensaje;
end;
$$;

create function public.finalizar_aviso_nueva_reserva_restaurante(p_reserva uuid, p_id_proveedor text)
returns void language sql set search_path = '' as $$
  update contactia_privado.avisos_nueva_reserva_restaurante
  set id_proveedor=p_id_proveedor
  where reserva_id=p_reserva and id_proveedor is null and length(p_id_proveedor) between 1 and 100;
$$;

revoke all on function public.preparar_aviso_nueva_reserva_restaurante(uuid,text) from public, anon, authenticated;
revoke all on function public.finalizar_aviso_nueva_reserva_restaurante(uuid,text) from public, anon, authenticated;
grant execute on function public.preparar_aviso_nueva_reserva_restaurante(uuid,text) to service_role;
grant execute on function public.finalizar_aviso_nueva_reserva_restaurante(uuid,text) to service_role;
