BEGIN;
DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM public.schema_version WHERE version='2.36.9-audio-control') THEN RAISE EXCEPTION 'apply audio-control first'; END IF; END $$;
CREATE TABLE IF NOT EXISTS public.player_key_revocations (
 key_hash bytea PRIMARY KEY, revoked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.player_key_revocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.player_key_revocations FROM PUBLIC,anon,authenticated;
CREATE OR REPLACE FUNCTION public.record_player_key_revocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_catalog AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
   IF OLD.player_key IS NOT DISTINCT FROM NEW.player_key THEN RETURN NEW; END IF;
 END IF;
 IF OLD.player_key IS NOT NULL THEN
   INSERT INTO public.player_key_revocations(key_hash) VALUES(pg_catalog.sha256(pg_catalog.convert_to(OLD.player_key::text,'UTF8')))
   ON CONFLICT(key_hash) DO NOTHING;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.record_player_key_revocation() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS rooms_record_player_key_revocation ON public.rooms;
CREATE TRIGGER rooms_record_player_key_revocation AFTER UPDATE OF player_key OR DELETE ON public.rooms FOR EACH ROW EXECUTE FUNCTION public.record_player_key_revocation();
CREATE OR REPLACE FUNCTION public.player_key_revocation_status(p_key uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,pg_catalog AS $$
 SELECT jsonb_build_object('status', CASE
 WHEN p_key IS NULL THEN 'unknown'
 WHEN EXISTS(SELECT 1 FROM public.rooms WHERE player_key=p_key) THEN 'active'
 WHEN EXISTS(SELECT 1 FROM public.player_key_revocations WHERE key_hash=pg_catalog.sha256(pg_catalog.convert_to(p_key::text,'UTF8'))) THEN 'revoked'
 ELSE 'unknown' END)
$$;
REVOKE ALL ON FUNCTION public.player_key_revocation_status(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.player_key_revocation_status(uuid) TO anon,authenticated;
CREATE OR REPLACE FUNCTION public.admin_export_site_config(p_site uuid default null)
returns jsonb language plpgsql stable security definer set search_path=public as $$
declare v_site uuid:=coalesce(p_site,public.default_site_id());
begin
  if not coalesce(public.is_admin(),false) then raise exception 'not allowed'; end if;
  if not exists(select 1 from public.sites where id=v_site) then raise exception 'site not found'; end if;
  return jsonb_build_object('version','2.36.9','backup_format',2,
    'site',(select jsonb_build_object('id',s.id,'code',s.code,'name',s.name,'building_label',s.building_label,'catalog_config',s.catalog_config) from public.sites s where s.id=v_site),
    'settings',(select jsonb_build_object('site_id',ss.site_id,'floorplan_assets',ss.floorplan_assets,'operating_config',ss.operating_config) from public.site_settings ss where ss.site_id=v_site),
    'groups',coalesce((select jsonb_agg(jsonb_build_object('id',g.id,'site_id',g.site_id,'name',g.name,'kind',g.kind,'floor_number',g.floor_number,'care_type',g.care_type,'signage_purpose',g.signage_purpose,'target_audience',g.target_audience,'waiting_area_note',g.waiting_area_note,'signage_reason',g.signage_reason,'content_intro',g.content_intro,'content_topics',g.content_topics,'role_label',g.role_label,'default_playlist_id',g.default_playlist_id,'sort_order',g.sort_order) order by g.sort_order,g.created_at) from public.signage_groups g where g.site_id=v_site),'[]'::jsonb),
    'rooms',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'site_id',r.site_id,'name',r.name,'group_id',r.group_id,'room_mode',r.room_mode,'map_x_pct',r.map_x_pct,'map_y_pct',r.map_y_pct,'display_control_mode',r.display_control_mode,'display_note',r.display_note,'floor_space_id',r.floor_space_id) order by r.sort_order,r.created_at) from public.rooms r where r.site_id=v_site),'[]'::jsonb),
    'spaces',coalesce((select jsonb_agg(jsonb_build_object('id',fs.id,'site_id',fs.site_id,'group_id',fs.group_id,'name',fs.name,'space_type',fs.space_type,'x_pct',fs.x_pct,'y_pct',fs.y_pct,'width_pct',fs.width_pct,'height_pct',fs.height_pct,'sort_order',fs.sort_order,'patient_context_note',fs.patient_context_note,'content_reason',fs.content_reason) order by fs.sort_order,fs.created_at) from public.floor_spaces fs where fs.site_id=v_site),'[]'::jsonb),
    'exported_at',clock_timestamp());
end $$;
CREATE OR REPLACE FUNCTION public.admin_import_site_config(p_config jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare v_site uuid; g jsonb; r jsonb; sp jsonb; v_groups int:=0; v_rooms int:=0; v_spaces int:=0;
begin
  if not coalesce(public.is_admin(),false) then raise exception 'not allowed'; end if;
  v_site:=nullif(p_config#>>'{site,id}','')::uuid;
  if v_site is null then raise exception 'backup site ID required'; end if;
  perform pg_advisory_xact_lock(hashtextextended('site-config-restore:'||v_site::text,0));
  if not exists(select 1 from public.sites where id=v_site) then raise exception 'site not found'; end if;
  if jsonb_typeof(p_config#>'{site,catalog_config}')='object' then
    perform public.hospital_save_site_catalog(v_site,(select (catalog_config->>'revision')::integer from public.sites where id=v_site),p_config#>'{site,catalog_config}');
  end if;
  update public.sites set name=coalesce(nullif(p_config#>>'{site,name}',''),name),building_label=coalesce(nullif(p_config#>>'{site,building_label}',''),building_label),updated_at=clock_timestamp() where id=v_site;
  if jsonb_typeof(p_config->'settings')='object' then insert into public.site_settings(site_id,floorplan_assets,operating_config,updated_at) values(v_site,coalesce(p_config#>'{settings,floorplan_assets}','{}'::jsonb),coalesce(p_config#>'{settings,operating_config}','{}'::jsonb),clock_timestamp()) on conflict(site_id) do update set floorplan_assets=excluded.floorplan_assets,operating_config=excluded.operating_config,updated_at=clock_timestamp(); end if;
  if jsonb_typeof(p_config->'groups')='array' then for g in select * from jsonb_array_elements(p_config->'groups') loop
    if not exists(select 1 from public.signage_groups where id=(g->>'id')::uuid and site_id=v_site) then raise exception 'backup group missing or foreign'; end if;
    if nullif(g->>'default_playlist_id','') is not null and not exists(select 1 from public.playlists where id=(g->>'default_playlist_id')::uuid and (site_id is null or site_id=v_site)) then raise exception 'backup playlist missing or foreign'; end if;
    update public.signage_groups set name=coalesce(nullif(g->>'name',''),name),kind=coalesce(nullif(g->>'kind',''),kind),floor_number=coalesce((g->>'floor_number')::smallint,floor_number),care_type=coalesce(nullif(g->>'care_type',''),care_type),signage_purpose=g->>'signage_purpose',target_audience=g->>'target_audience',waiting_area_note=g->>'waiting_area_note',signage_reason=g->>'signage_reason',content_intro=g->>'content_intro',content_topics=coalesce(array(select jsonb_array_elements_text(coalesce(g->'content_topics','[]'::jsonb))),'{}'::text[]),role_label=g->>'role_label',default_playlist_id=nullif(g->>'default_playlist_id','')::uuid,sort_order=coalesce((g->>'sort_order')::int,sort_order) where id=(g->>'id')::uuid and site_id=v_site; if found then v_groups:=v_groups+1; end if; end loop; end if;
  if jsonb_typeof(p_config->'spaces')='array' then
    for sp in select * from jsonb_array_elements(p_config->'spaces') loop
      if nullif(sp->>'id','') is null then raise exception 'backup space ID missing'; end if;
      if exists(select 1 from public.floor_spaces where id=(sp->>'id')::uuid and site_id<>v_site) then raise exception 'backup space belongs to another site'; end if;
      if exists(select 1 from public.rooms where site_id=v_site and floor_space_id=(sp->>'id')::uuid and group_id is distinct from nullif(sp->>'group_id','')::uuid) then raise exception 'cannot move a linked space to another group during restore'; end if;
      insert into public.floor_spaces(id,site_id,group_id,name,space_type,x_pct,y_pct,width_pct,height_pct,sort_order,patient_context_note,content_reason)
      values((sp->>'id')::uuid,v_site,nullif(sp->>'group_id','')::uuid,coalesce(nullif(sp->>'name',''),'공간'),coalesce(nullif(sp->>'space_type',''),'other'),(sp->>'x_pct')::numeric,(sp->>'y_pct')::numeric,(sp->>'width_pct')::numeric,(sp->>'height_pct')::numeric,coalesce((sp->>'sort_order')::int,0),sp->>'patient_context_note',sp->>'content_reason')
      on conflict(id) do update set group_id=excluded.group_id,name=excluded.name,space_type=excluded.space_type,x_pct=excluded.x_pct,y_pct=excluded.y_pct,width_pct=excluded.width_pct,height_pct=excluded.height_pct,sort_order=excluded.sort_order,patient_context_note=excluded.patient_context_note,content_reason=excluded.content_reason,updated_at=clock_timestamp()
      where floor_spaces.site_id=v_site;
      if not found then raise exception 'backup space update rejected'; end if;
      v_spaces:=v_spaces+1;
    end loop;
  end if;
  if jsonb_typeof(p_config->'rooms')='array' then for r in select * from jsonb_array_elements(p_config->'rooms') loop
    if not exists(select 1 from public.rooms where id=(r->>'id')::uuid and site_id=v_site) then raise exception 'backup TV missing or foreign'; end if;
    if nullif(r->>'group_id','') is not null and not exists(select 1 from public.signage_groups where id=(r->>'group_id')::uuid and site_id=v_site) then raise exception 'backup TV group missing or foreign'; end if;
    update public.rooms set name=coalesce(nullif(r->>'name',''),name),group_id=case when r ? 'group_id' then nullif(r->>'group_id','')::uuid else group_id end,floor_space_id=case when r ? 'floor_space_id' then nullif(r->>'floor_space_id','')::uuid else floor_space_id end,room_mode=coalesce(nullif(r->>'room_mode',''),room_mode),map_x_pct=nullif(r->>'map_x_pct','')::numeric,map_y_pct=nullif(r->>'map_y_pct','')::numeric,display_control_mode=coalesce(nullif(r->>'display_control_mode',''),display_control_mode),display_note=r->>'display_note' where id=(r->>'id')::uuid and site_id=v_site; if found then v_rooms:=v_rooms+1; end if; end loop; end if;
  if exists(select 1 from public.rooms r join public.floor_spaces f on f.id=r.floor_space_id where r.site_id=v_site and (f.site_id<>v_site or f.group_id is distinct from r.group_id)) then raise exception 'restored TV/space link is inconsistent'; end if;
  perform public.audit_event(v_site,'restore','site_config',v_site::text,'사이트 설정 병합 복원',null,jsonb_build_object('groups',v_groups,'rooms',v_rooms,'spaces',v_spaces));
  return jsonb_build_object('ok',true,'groups',v_groups,'rooms',v_rooms,'spaces',v_spaces,'mode','merge');
end $function$;
REVOKE ALL ON FUNCTION public.admin_export_site_config(uuid),public.admin_import_site_config(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_export_site_config(uuid),public.admin_import_site_config(jsonb) TO anon,authenticated;
CREATE OR REPLACE FUNCTION public.app_db_version()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT jsonb_build_object('version','2.36.9','features',jsonb_build_array('pairing_v2','display_key_reset','pairing_v3','site_catalog_v1','video_delete_impact_v1','layout_atomic_v1','selected_reload_v1','security_v1','trusted_revoke_v1','video_delete_scoped_v1','desktop_status_v1','desktop_status_v2','desktop_status_v3','desktop_control_v1','audio_control_v1','safe_backup_v1','explicit_player_revoke_v1'))
$$;
INSERT INTO public.schema_version(version,applied_at) VALUES('2.36.9-stability-1.2.9',clock_timestamp()) ON CONFLICT(version) DO UPDATE SET applied_at=excluded.applied_at;
NOTIFY pgrst,'reload schema';
COMMIT;
