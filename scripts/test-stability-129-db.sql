-- TEST DATABASE ONLY, fixture rolled back. Requires configured test administrator PIN.
BEGIN;
SET LOCAL search_path=public,extensions;
DO $$
DECLARE aid bigint; tok text:=encode(gen_random_bytes(32),'hex'); suffix text:=encode(gen_random_bytes(6),'hex'); pin text;
 s uuid; g uuid; r uuid; r2 uuid; k uuid; newkey uuid; sp uuid; extra uuid; b jsonb; v jsonb;
BEGIN
 IF NOT (public.app_db_version()->'features' ? 'safe_backup_v1') THEN RAISE EXCEPTION 'apply 1.2.9 first'; END IF;
 SELECT id INTO aid FROM public.pin_accounts WHERE role='admin' AND enabled LIMIT 1;
 IF aid IS NULL THEN RAISE EXCEPTION 'configure test admin PIN'; END IF;
 INSERT INTO public.pin_sessions(account_id,token_hash,expires_at) VALUES(aid,digest(tok,'sha256'),now()+interval '1 hour');
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',tok)::text,true);
 LOOP pin:=lpad((floor(random()*1000000)::int)::text,6,'0'); EXIT WHEN NOT EXISTS(SELECT 1 FROM public.pin_accounts WHERE enabled AND crypt(pin,pin_hash)=pin_hash); END LOOP;
 v:=public.admin_onboard_site('QA safe backup','qa_safe_'||suffix,pin,'QA',1); s:=(v#>>'{site,id}')::uuid;
 SELECT id INTO g FROM public.signage_groups WHERE site_id=s LIMIT 1;
 INSERT INTO public.floor_spaces(site_id,group_id,name,space_type,x_pct,y_pct,width_pct,height_pct) VALUES(s,g,'QA reception','reception',10,10,20,20) RETURNING id INTO sp;
 INSERT INTO public.rooms(site_id,group_id,name,floor_space_id,map_x_pct,map_y_pct) VALUES(s,g,'QA TV',sp,20,20) RETURNING id,player_key INTO r,k;
 b:=public.admin_export_site_config(s);
 IF b->>'backup_format' IS DISTINCT FROM '2' OR b::text LIKE '%player_key%' OR position(k::text in b::text)>0 THEN RAISE EXCEPTION 'credential leaked'; END IF;
 IF b#>>'{rooms,0,floor_space_id}' IS DISTINCT FROM sp::text THEN RAISE EXCEPTION 'space ID missing'; END IF;
 INSERT INTO public.floor_spaces(site_id,group_id,name,space_type,x_pct,y_pct,width_pct,height_pct) VALUES(s,g,'QA extra','other',50,50,10,10) RETURNING id INTO extra;
 UPDATE public.rooms SET floor_space_id=NULL WHERE id=r;
 PERFORM public.admin_import_site_config(b);
 IF NOT EXISTS(SELECT 1 FROM public.rooms WHERE id=r AND player_key=k AND floor_space_id=sp) THEN RAISE EXCEPTION 'restore link or key lost'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.floor_spaces WHERE id=extra) THEN RAISE EXCEPTION 'new space deleted'; END IF;
 -- Legacy backup without floor_space_id must preserve current linkage.
 PERFORM public.admin_import_site_config(jsonb_set(b,'{rooms,0}',(b#>'{rooms,0}')-'floor_space_id'));
 IF NOT EXISTS(SELECT 1 FROM public.rooms WHERE id=r AND floor_space_id=sp AND player_key=k) THEN RAISE EXCEPTION 'legacy restore lost link'; END IF;
 IF public.player_key_revocation_status(k)->>'status' IS DISTINCT FROM 'active' OR public.player_key_revocation_status(gen_random_uuid())->>'status' IS DISTINCT FROM 'unknown' THEN RAISE EXCEPTION 'wrong active/unknown status'; END IF;
 v:=public.hospital_reset_display_key(r);
 SELECT player_key INTO newkey FROM public.rooms WHERE id=r;
 IF newkey=k OR public.player_key_revocation_status(k)->>'status' IS DISTINCT FROM 'revoked' OR public.player_key_revocation_status(newkey)->>'status' IS DISTINCT FROM 'active' THEN RAISE EXCEPTION 'key rotation evidence missing'; END IF;
 INSERT INTO public.rooms(site_id,group_id,name) VALUES(s,g,'QA delete') RETURNING id,player_key INTO r2,k;
 DELETE FROM public.rooms WHERE id=r2;
 IF public.player_key_revocation_status(k)->>'status' IS DISTINCT FROM 'revoked' THEN RAISE EXCEPTION 'delete evidence missing'; END IF;
 IF has_table_privilege('anon','public.player_key_revocations','select') OR has_table_privilege('authenticated','public.player_key_revocations','select') THEN RAISE EXCEPTION 'private evidence table exposed'; END IF;
 PERFORM set_config('request.headers','{}',true);
 BEGIN PERFORM public.admin_export_site_config(s); RAISE EXCEPTION 'unauthorized backup succeeded'; EXCEPTION WHEN raise_exception THEN IF SQLERRM<>'not allowed' THEN RAISE; END IF; END;
END $$;
SELECT 'PASS: safe backup, space restoration, active/unknown/revoked status, access restrictions' AS result;
ROLLBACK;
