-- TEST DATABASE ONLY. All fixtures are rolled back. Run after configuring test PINs.
BEGIN;
SET LOCAL search_path=public,extensions;
DO $$
DECLARE aid bigint; token text:=encode(gen_random_bytes(32),'hex'); suffix text:=encode(gen_random_bytes(6),'hex');
  s uuid; g uuid; r uuid; k uuid; cmd uuid; p text; x jsonb; snapshot jsonb; owner text:='device-OWNER-123456789'; other text:='device-OTHER-123456789';
BEGIN
 IF NOT (public.app_db_version()->'features' ? 'desktop_status_v3') THEN RAISE EXCEPTION 'Apply 1.2.4 migration'; END IF;
 SELECT id INTO aid FROM public.pin_accounts WHERE role='admin' AND enabled LIMIT 1;
 IF aid IS NULL THEN RAISE EXCEPTION 'Configure test admin PIN first'; END IF;
 INSERT INTO public.pin_sessions(account_id,token_hash,expires_at) VALUES(aid,digest(token,'sha256'),now()+interval '1 hour');
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 LOOP p:=lpad((floor(random()*1000000)::int)::text,6,'0'); EXIT WHEN NOT EXISTS(SELECT 1 FROM public.pin_accounts WHERE enabled AND crypt(p,pin_hash)=pin_hash); END LOOP;
 x:=public.admin_onboard_site('QA d124','qa_d124_'||suffix,p,'QA',1); s:=(x#>>'{site,id}')::uuid;
 SELECT id INTO g FROM public.signage_groups WHERE site_id=s LIMIT 1;
 INSERT INTO public.rooms(site_id,group_id,name) VALUES(s,g,'QA TV') RETURNING id,player_key INTO r,k;
 INSERT INTO public.display_pairing_owner(room_id,device_id,player_key) VALUES(r,owner,k);
 PERFORM set_config('request.headers','{}',true);
 x:=public.desktop_player_report(k,other,jsonb_build_object('app_version','9.9.9'));
 IF EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=r) THEN RAISE EXCEPTION 'unapproved initial report created representative'; END IF;
 PERFORM public.desktop_player_report(k,owner,jsonb_build_object('app_version','1.2.4','playback',jsonb_build_object('state','playing')));
 PERFORM public.desktop_player_report(k,other,jsonb_build_object('app_version','9.9.9'));
 IF NOT EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=r AND device_id=owner AND app_version='1.2.4' AND playback_state='playing' AND other_device_id=other) THEN RAISE EXCEPTION 'representative or duplicate diagnostic incorrect'; END IF;
 SELECT to_jsonb(d) INTO snapshot FROM public.desktop_player_status d WHERE room_id=r;
 FOR i IN 1..10 LOOP
   PERFORM public.desktop_player_report(k,'device-ROTATE-12345678-'||i,'{}');
 END LOOP;
 IF snapshot IS DISTINCT FROM (SELECT to_jsonb(d) FROM public.desktop_player_status d WHERE room_id=r) THEN RAISE EXCEPTION 'duplicate reports bypassed write interval'; END IF;
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 x:=public.hospital_desktop_command(r,'reload'); cmd:=(x->>'command_id')::uuid;
 PERFORM set_config('request.headers','{}',true);
 x:=public.desktop_player_report(k,other,'{}'); IF x ? 'command' THEN RAISE EXCEPTION 'unauthorized command delivered'; END IF;
 x:=public.desktop_player_report(k,owner,'{}'); IF x#>>'{command,id}' IS DISTINCT FROM cmd::text THEN RAISE EXCEPTION 'owner command not delivered'; END IF;
 PERFORM public.desktop_player_report(k,owner,jsonb_build_object('command_result',jsonb_build_object('id',cmd,'status','running')));
 PERFORM public.desktop_player_report(k,owner,jsonb_build_object('command_result',jsonb_build_object('id',cmd,'status','done')));
 SELECT to_jsonb(d) INTO snapshot FROM public.desktop_player_status d WHERE room_id=r;
 FOR i IN 1..10 LOOP
   x:=public.desktop_player_report(k,owner,jsonb_build_object('app_version','9.9.9','command_result',jsonb_build_object('id',cmd,'status','done')));
   IF x->>'command_result_ack' IS DISTINCT FROM cmd::text THEN RAISE EXCEPTION 'terminal repeat not acknowledged'; END IF;
 END LOOP;
 IF snapshot IS DISTINCT FROM (SELECT to_jsonb(d) FROM public.desktop_player_status d WHERE room_id=r) THEN RAISE EXCEPTION 'terminal ack caused extra write'; END IF;
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 x:=public.hospital_desktop_command(r,'restart_app'); cmd:=(x->>'command_id')::uuid;
 PERFORM set_config('request.headers','{}',true);
 PERFORM public.desktop_player_report(k,owner,'{}');
 PERFORM public.desktop_player_report(k,owner,jsonb_build_object('command_result',jsonb_build_object('id',cmd,'status','running')));
 UPDATE public.desktop_player_status SET command_at=clock_timestamp()-interval '2 hours' WHERE room_id=r;
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 IF public.hospital_desktop_players(s)->0->>'command_status' IS DISTINCT FROM 'expired' THEN RAISE EXCEPTION 'offline command did not display expiry'; END IF;
 PERFORM set_config('request.headers','{}',true);
 PERFORM public.desktop_player_report(k,owner,jsonb_build_object('command_result',jsonb_build_object('id',cmd,'status','done')));
 IF NOT EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=r AND command_status='expired' AND pending_command IS NULL) THEN RAISE EXCEPTION 'late completion revived expired command'; END IF;
END $$;
SELECT 'PASS: 1.2.4 representative state, duplicate writes, terminal ack, expiration' AS result;
ROLLBACK;
