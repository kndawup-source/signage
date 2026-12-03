-- TEST DB ONLY. 설치형 플레이어 1.2.3 SQL(v2.36.9-desktop-player-1.2.3.sql) 검증. 모든 변경은 ROLLBACK.
-- 명령 대상 기기·상태 단계·재시작 1회 전달·만료·대체, 유효한 명령 결과만 보고 제한 예외, 승인 기기 판별, 업데이트 정책.
BEGIN;
SET LOCAL search_path=public,extensions;
DO $$
DECLARE admin_id bigint; staff_id bigint; token text:=encode(gen_random_bytes(32),'hex'); staff_token text:=encode(gen_random_bytes(32),'hex');
  suffix text:=encode(gen_random_bytes(6),'hex'); a uuid; b uuid; g uuid; ra uuid; ka uuid; x jsonb; pin text; denied boolean; cmd uuid; t1 timestamptz;
  dev1 text:='device-OWNER00000000001'; dev2 text:='device-OTHER00000000002';
BEGIN
 IF NOT (public.app_db_version()->'features' ? 'desktop_status_v2') OR public.app_db_version()->>'version'<>'2.36.9' THEN RAISE EXCEPTION 'Apply v2.36.9-desktop-player-1.2.3.sql first (version label must stay 2.36.9)'; END IF;
 SELECT id INTO admin_id FROM public.pin_accounts WHERE role='admin' AND enabled LIMIT 1;
 IF admin_id IS NULL THEN RAISE EXCEPTION 'Configure a test admin first'; END IF;
 INSERT INTO public.pin_sessions(account_id,token_hash,expires_at) VALUES(admin_id,digest(token,'sha256'),now()+interval '1 hour');
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 LOOP pin:=lpad((floor(random()*1000000)::int)::text,6,'0'); EXIT WHEN NOT EXISTS(SELECT 1 FROM public.pin_accounts WHERE enabled AND crypt(pin,pin_hash)=pin_hash); END LOOP;
 x:=public.admin_onboard_site('QA d123 A','qa_d123_a_'||suffix,pin,'QA',1); a:=(x#>>'{site,id}')::uuid;
 LOOP pin:=lpad((floor(random()*1000000)::int)::text,6,'0'); EXIT WHEN NOT EXISTS(SELECT 1 FROM public.pin_accounts WHERE enabled AND crypt(pin,pin_hash)=pin_hash); END LOOP;
 x:=public.admin_onboard_site('QA d123 B','qa_d123_b_'||suffix,pin,'QA',1); b:=(x#>>'{site,id}')::uuid;
 SELECT id INTO g FROM public.signage_groups WHERE site_id=a LIMIT 1;
 INSERT INTO public.rooms(site_id,group_id,name) VALUES(a,g,'QA TV') RETURNING id,player_key INTO ra,ka;
 INSERT INTO public.display_pairing_owner(room_id,device_id,player_key) VALUES(ra,dev1,ka);

 -- 승인 기기 판별
 x:=public.desktop_player_report(ka,dev2,jsonb_build_object('app_version','1.2.3'));
 IF (x->>'device_managed')::boolean IS DISTINCT FROM false THEN RAISE EXCEPTION 'unbound device marked managed: %',x; END IF;
 UPDATE public.desktop_player_status SET reported_at=reported_at-interval '20 minutes' WHERE room_id=ra;
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.3'));
 IF (x->>'device_managed')::boolean IS DISTINCT FROM true THEN RAISE EXCEPTION 'owner device not managed: %',x; END IF;
 IF x#>>'{update_policy,hold}'<>'false' THEN RAISE EXCEPTION 'default policy must not hold: %',x; END IF;

 -- 명령: 대상은 승인 기기(dev1). 다른 기기는 받지 못함
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 x:=public.hospital_desktop_command(ra,'reload'); cmd:=(x->>'command_id')::uuid;
 IF (SELECT command_target_device FROM public.desktop_player_status WHERE room_id=ra)<>dev1 OR (SELECT command_status FROM public.desktop_player_status WHERE room_id=ra)<>'pending' THEN RAISE EXCEPTION 'command target/status wrong'; END IF;
 PERFORM set_config('request.headers','{}',true);
 UPDATE public.desktop_player_status SET reported_at=reported_at-interval '1 minute' WHERE room_id=ra;
 x:=public.desktop_player_report(ka,dev2,jsonb_build_object('app_version','1.2.3'));
 IF x ? 'command' THEN RAISE EXCEPTION 'command delivered to non-target device'; END IF;
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.3'));
 IF x#>>'{command,id}'<>cmd::text THEN RAISE EXCEPTION 'command not delivered to target: %',x; END IF;
 IF (SELECT command_status FROM public.desktop_player_status WHERE room_id=ra)<>'delivered' THEN RAISE EXCEPTION 'not marked delivered'; END IF;
 -- 10분 안에는 다시 전달하지 않음
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.3'));
 IF x ? 'command' THEN RAISE EXCEPTION 'redelivered too early'; END IF;

 -- 결과: 잘못된 ID 는 무시되고 보고 제한도 우회하지 못함
 SELECT reported_at INTO t1 FROM public.desktop_player_status WHERE room_id=ra;
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.3','update',jsonb_build_object('phase','checking'),'command_result',jsonb_build_object('id',gen_random_uuid(),'status','done')));
 IF x ? 'command_result_ack' OR (SELECT reported_at FROM public.desktop_player_status WHERE room_id=ra)<>t1 OR (SELECT update_phase FROM public.desktop_player_status WHERE room_id=ra)='checking' THEN RAISE EXCEPTION 'invalid command result bypassed rate limit'; END IF;
 -- 유효한 결과: received → running → done (보고 제한 예외)
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.3','command_result',jsonb_build_object('id',cmd,'status','received')));
 IF x->>'command_result_ack'<>cmd::text OR (SELECT command_status FROM public.desktop_player_status WHERE room_id=ra)<>'received' THEN RAISE EXCEPTION 'received not stored: %',x; END IF;
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.3','command_result',jsonb_build_object('id',cmd,'status','running')));
 IF (SELECT command_status FROM public.desktop_player_status WHERE room_id=ra)<>'running' THEN RAISE EXCEPTION 'running not stored'; END IF;
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.3','command_result',jsonb_build_object('id',cmd,'status','failed','error','boom')));
 IF NOT EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=ra AND command_status='failed' AND command_error='boom' AND pending_command IS NULL AND command_completed_at IS NOT NULL) THEN RAISE EXCEPTION 'failure not stored'; END IF;
 -- 다른 기기가 보낸 결과는 무효
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 x:=public.hospital_desktop_command(ra,'check_update'); cmd:=(x->>'command_id')::uuid;
 PERFORM set_config('request.headers','{}',true);
 x:=public.desktop_player_report(ka,dev2,jsonb_build_object('app_version','1.2.3','command_result',jsonb_build_object('id',cmd,'status','done')));
 IF (SELECT command_status FROM public.desktop_player_status WHERE room_id=ra)<>'pending' THEN RAISE EXCEPTION 'non-target result accepted'; END IF;

 -- 재시작 명령은 한 번만 전달 (1.2.2 플레이어 재시작 반복 방지), 대체된 명령 기록
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 x:=public.hospital_desktop_command(ra,'restart_app'); cmd:=(x->>'command_id')::uuid;
 IF x->>'superseded' IS NULL THEN RAISE EXCEPTION 'superseded command not reported'; END IF;
 PERFORM set_config('request.headers','{}',true);
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.2'));
 IF x#>>'{command,type}'<>'restart_app' THEN RAISE EXCEPTION 'restart not delivered'; END IF;
 UPDATE public.desktop_player_status SET command_delivered_at=now()-interval '30 minutes', reported_at=reported_at-interval '1 minute' WHERE room_id=ra;
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.2'));
 IF x ? 'command' THEN RAISE EXCEPTION 'restart redelivered (restart loop)'; END IF;
 -- 1.2.2 방식 ack_command_id 는 완료로 처리
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.2','ack_command_id',cmd::text));
 IF (SELECT command_status FROM public.desktop_player_status WHERE room_id=ra)<>'done' THEN RAISE EXCEPTION 'legacy ack not completed'; END IF;
 -- 재시작이 아닌 명령은 10분 뒤 재전달, 1시간 뒤 만료
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 x:=public.hospital_desktop_command(ra,'reload'); cmd:=(x->>'command_id')::uuid;
 PERFORM set_config('request.headers','{}',true);
 x:=public.desktop_player_report(ka,dev1,'{}'::jsonb);
 UPDATE public.desktop_player_status SET command_delivered_at=now()-interval '11 minutes', reported_at=reported_at-interval '1 minute' WHERE room_id=ra;
 x:=public.desktop_player_report(ka,dev1,'{}'::jsonb);
 IF x#>>'{command,id}'<>cmd::text THEN RAISE EXCEPTION 'reload not redelivered'; END IF;
 UPDATE public.desktop_player_status SET command_at=now()-interval '2 hours', reported_at=reported_at-interval '1 minute' WHERE room_id=ra;
 x:=public.desktop_player_report(ka,dev1,'{}'::jsonb);
 IF x ? 'command' OR (SELECT command_status FROM public.desktop_player_status WHERE room_id=ra)<>'expired' THEN RAISE EXCEPTION 'command not expired'; END IF;

 -- 업데이트 정책: 슈퍼어드민만, 전체/병원, 낮은 최고 버전 우선
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 PERFORM public.admin_set_desktop_update_policy('global',false,'1.4.0','qa');
 PERFORM public.admin_set_desktop_update_policy(a::text,true,'1.3.0','qa site');
 PERFORM set_config('request.headers','{}',true);
 UPDATE public.desktop_player_status SET reported_at=reported_at-interval '1 minute' WHERE room_id=ra;
 x:=public.desktop_player_report(ka,dev1,'{}'::jsonb);
 IF x#>>'{update_policy,hold}'<>'true' OR x#>>'{update_policy,max_version}'<>'1.3.0' THEN RAISE EXCEPTION 'policy merge wrong: %',x; END IF;
 SELECT id INTO staff_id FROM public.pin_accounts WHERE role='staff' AND site_id=a;
 INSERT INTO public.pin_sessions(account_id,token_hash,expires_at) VALUES(staff_id,digest(staff_token,'sha256'),now()+interval '1 hour');
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',staff_token)::text,true);
 denied:=false; BEGIN PERFORM public.admin_set_desktop_update_policy('global',true,NULL); EXCEPTION WHEN insufficient_privilege THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'hospital staff changed global policy'; END IF;
 x:=public.hospital_desktop_players(a);
 IF x->0->>'device_managed'<>'true' OR x->0->>'paired_device'<>'true' OR x->0->>'command_status'<>'expired' OR x->0#>>'{update_policy,hold}'<>'true' THEN RAISE EXCEPTION 'admin list wrong: %',x; END IF;
 denied:=false; BEGIN PERFORM public.hospital_desktop_players(b); EXCEPTION WHEN insufficient_privilege THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'other hospital list allowed'; END IF;
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 PERFORM public.admin_set_desktop_update_policy(a::text,false,NULL);
 IF EXISTS(SELECT 1 FROM public.desktop_update_policy WHERE scope=a::text) THEN RAISE EXCEPTION 'policy not cleared'; END IF;
 denied:=false; BEGIN PERFORM public.admin_set_desktop_update_policy('bogus',true,NULL); EXCEPTION WHEN raise_exception THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'invalid scope accepted'; END IF;
END $$;
SET LOCAL ROLE anon;
DO $$ DECLARE denied boolean:=false; BEGIN
 BEGIN PERFORM 1 FROM public.desktop_update_policy LIMIT 1; EXCEPTION WHEN insufficient_privilege THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'anon can read desktop_update_policy'; END IF;
END $$;
RESET ROLE;
SELECT 'desktop player 1.2.3 DB tests passed' AS result;
ROLLBACK;
