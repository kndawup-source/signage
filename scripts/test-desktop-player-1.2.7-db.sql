-- TEST DATABASE ONLY. All fixtures are rolled back. Run after configuring test PINs.
BEGIN;
SET LOCAL search_path=public,extensions;
DO $$
DECLARE aid bigint; token text:=encode(gen_random_bytes(32),'hex'); suffix text:=encode(gen_random_bytes(6),'hex');
  s uuid; g uuid; r uuid; k uuid; cmd uuid; p text; x jsonb; snapshot jsonb; owner text:='device-OWNER-123456789'; other text:='device-OTHER-123456789';
BEGIN
 IF NOT (public.app_db_version()->'features' ? 'desktop_control_v1') THEN RAISE EXCEPTION 'Apply 1.2.7 migration'; END IF;
 SELECT id INTO aid FROM public.pin_accounts WHERE role='admin' AND enabled LIMIT 1;
 IF aid IS NULL THEN RAISE EXCEPTION 'Configure test admin PIN first'; END IF;
 INSERT INTO public.pin_sessions(account_id,token_hash,expires_at) VALUES(aid,digest(token,'sha256'),now()+interval '1 hour');
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 LOOP p:=lpad((floor(random()*1000000)::int)::text,6,'0'); EXIT WHEN NOT EXISTS(SELECT 1 FROM public.pin_accounts WHERE enabled AND crypt(p,pin_hash)=pin_hash); END LOOP;
 x:=public.admin_onboard_site('QA d127','qa_d127_'||suffix,p,'QA',1); s:=(x#>>'{site,id}')::uuid;
 SELECT id INTO g FROM public.signage_groups WHERE site_id=s LIMIT 1;
 INSERT INTO public.rooms(site_id,group_id,name) VALUES(s,g,'QA TV') RETURNING id,player_key INTO r,k;
 INSERT INTO public.display_pairing_owner(room_id,device_id,player_key) VALUES(r,owner,k);
 IF public.hospital_set_selected_pause(s,ARRAY[r],true)<>1 THEN RAISE EXCEPTION 'pause count'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.rooms WHERE id=r AND paused) THEN RAISE EXCEPTION 'pause not persisted'; END IF;
 IF public.hospital_reception_state(s)#>>'{rooms,0,paused}' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'pause missing in admin state'; END IF;
 IF public.hospital_set_selected_pause(s,ARRAY[r],false)<>1 THEN RAISE EXCEPTION 'resume count'; END IF;
 IF EXISTS(SELECT 1 FROM public.rooms WHERE id=r AND paused) THEN RAISE EXCEPTION 'resume not persisted'; END IF;
 PERFORM set_config('request.headers','{}',true);
 BEGIN PERFORM public.hospital_set_selected_pause(s,ARRAY[r],true); RAISE EXCEPTION 'unauthorized pause allowed'; EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 PERFORM public.desktop_player_report(k,owner,jsonb_build_object('app_version','1.2.7'));
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 PERFORM public.hospital_desktop_command(r,'reload');
 x:=public.hospital_reset_display_key(r);
 IF x->>'ok' IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'reset failed'; END IF;
 IF EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=r) OR EXISTS(SELECT 1 FROM public.display_pairing_owner WHERE room_id=r) THEN RAISE EXCEPTION 'stale device status'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.rooms WHERE id=r AND name='QA TV' AND player_key<>k) THEN RAISE EXCEPTION 'room not preserved'; END IF;
 PERFORM set_config('request.headers','{}',true);
 x:=public.desktop_player_report(k,owner,'{}'); IF x->>'error' IS DISTINCT FROM 'unknown_key' THEN RAISE EXCEPTION 'old key accepted'; END IF;
END $$;
SELECT 'PASS: pause/resume, authorization and device reset' AS result;
ROLLBACK;
