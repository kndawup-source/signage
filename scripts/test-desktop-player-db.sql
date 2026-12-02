-- TEST DB ONLY. 설치형 플레이어 상태 보고/원격 명령 (v2.36.9-desktop-player-1.2.2.sql) 검증.
-- 모든 변경(임시 병원·세션 포함)은 마지막에 ROLLBACK 된다. 실행 전 테스트 관리자 PIN 계정이 있어야 한다.
BEGIN;
SET LOCAL search_path=public,extensions;
DO $$
DECLARE admin_id bigint; staff_id bigint; token text:=encode(gen_random_bytes(32),'hex'); staff_token text:=encode(gen_random_bytes(32),'hex');
  suffix text:=encode(gen_random_bytes(6),'hex'); a uuid; b uuid; g uuid; ra uuid; rb uuid; ka uuid; kb uuid; x jsonb; pin text; denied boolean; cmd uuid; dev1 text:='device-AAAAAAAAAAAAAAAA'; dev2 text:='device-BBBBBBBBBBBBBBBB';
  t1 timestamptz;
BEGIN
 IF NOT (public.app_db_version()->'features' ? 'desktop_status_v1') THEN RAISE EXCEPTION 'Apply v2.36.9-desktop-player-1.2.2.sql first'; END IF;
 IF public.app_db_version()->>'version' <> '2.36.9' THEN RAISE EXCEPTION 'Web/DB version label must stay 2.36.9'; END IF;
 SELECT id INTO admin_id FROM public.pin_accounts WHERE role='admin' AND enabled LIMIT 1;
 IF admin_id IS NULL THEN RAISE EXCEPTION 'Configure a test admin first'; END IF;
 INSERT INTO public.pin_sessions(account_id,token_hash,expires_at) VALUES(admin_id,digest(token,'sha256'),now()+interval '1 hour');
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 LOOP pin:=lpad((floor(random()*1000000)::int)::text,6,'0'); EXIT WHEN NOT EXISTS(SELECT 1 FROM public.pin_accounts WHERE enabled AND crypt(pin,pin_hash)=pin_hash); END LOOP;
 x:=public.admin_onboard_site('QA desktop A','qa_dsk_a_'||suffix,pin,'QA',1); a:=(x#>>'{site,id}')::uuid;
 LOOP pin:=lpad((floor(random()*1000000)::int)::text,6,'0'); EXIT WHEN NOT EXISTS(SELECT 1 FROM public.pin_accounts WHERE enabled AND crypt(pin,pin_hash)=pin_hash); END LOOP;
 x:=public.admin_onboard_site('QA desktop B','qa_dsk_b_'||suffix,pin,'QA',1); b:=(x#>>'{site,id}')::uuid;
 SELECT id INTO g FROM public.signage_groups WHERE site_id=a LIMIT 1;
 INSERT INTO public.rooms(site_id,group_id,name) VALUES(a,g,'QA TV A') RETURNING id,player_key INTO ra,ka;
 SELECT id INTO g FROM public.signage_groups WHERE site_id=b LIMIT 1;
 INSERT INTO public.rooms(site_id,group_id,name) VALUES(b,g,'QA TV B') RETURNING id,player_key INTO rb,kb;
 IF ka IS NULL OR kb IS NULL THEN RAISE EXCEPTION 'rooms.player_key default missing'; END IF;

 -- 입력 검증
 IF public.desktop_player_report(gen_random_uuid(),dev1,'{}')->>'error'<>'unknown_key' THEN RAISE EXCEPTION 'unknown key accepted'; END IF;
 IF public.desktop_player_report(ka,'bad',jsonb_build_object('app_version','1.2.2'))->>'error'<>'invalid_device' THEN RAISE EXCEPTION 'bad device accepted'; END IF;
 IF public.desktop_player_report(ka,dev1,jsonb_build_object('pad',repeat('x',20000)))->>'error'<>'invalid_report' THEN RAISE EXCEPTION 'oversize report accepted'; END IF;
 IF public.desktop_player_report(ka,dev1,'[1]'::jsonb)->>'error'<>'invalid_report' THEN RAISE EXCEPTION 'non-object report accepted'; END IF;

 -- 첫 보고
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.2','os','win32 10.0.19045','update',jsonb_build_object('phase','idle'),'playback',jsonb_build_object('state','active','playing',true)));
 IF NOT (x->>'ok')::boolean OR x ? 'command' THEN RAISE EXCEPTION 'first report failed: %',x; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=ra AND site_id=a AND app_version='1.2.2' AND update_phase='idle' AND playback_state='active' AND device_id=dev1) THEN RAISE EXCEPTION 'status row missing'; END IF;
 PERFORM public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','<script>'));
 IF (SELECT app_version FROM public.desktop_player_status WHERE room_id=ra)<>'1.2.2' THEN RAISE EXCEPTION 'invalid version stored'; END IF;

 -- 병원 관리자: 자기 병원만 조회·명령
 SELECT id INTO staff_id FROM public.pin_accounts WHERE role='staff' AND site_id=a;
 INSERT INTO public.pin_sessions(account_id,token_hash,expires_at) VALUES(staff_id,digest(staff_token,'sha256'),now()+interval '1 hour');
 PERFORM set_config('request.headers',jsonb_build_object('x-signage-session',staff_token)::text,true);
 x:=public.hospital_desktop_players(a);
 IF jsonb_array_length(x)<>1 OR x->0->>'room_id'<>ra::text OR x->0->>'app_version'<>'1.2.2' THEN RAISE EXCEPTION 'list failed: %',x; END IF;
 denied:=false; BEGIN PERFORM public.hospital_desktop_players(b); EXCEPTION WHEN insufficient_privilege THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'other hospital list allowed'; END IF;
 denied:=false; BEGIN PERFORM public.hospital_desktop_command(rb,'reload'); EXCEPTION WHEN insufficient_privilege THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'other hospital command allowed'; END IF;
 denied:=false; BEGIN PERFORM public.hospital_desktop_command(ra,'format_disk'); EXCEPTION WHEN raise_exception THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'unknown command allowed'; END IF;
 x:=public.hospital_desktop_command(ra,'restart_app'); cmd:=(x->>'command_id')::uuid;
 IF cmd IS NULL OR NOT EXISTS(SELECT 1 FROM public.audit_log WHERE entity_id=ra::text AND summary LIKE '%restart_app%') THEN RAISE EXCEPTION 'command/audit failed'; END IF;
 IF public.hospital_desktop_players(a)->0->>'pending_command'<>'restart_app' THEN RAISE EXCEPTION 'pending command not listed'; END IF;

 -- 플레이어가 명령을 받고(보고 간격 제한 중에도 전달) 다음 보고에서 확인
 PERFORM set_config('request.headers','{}',true);
 SELECT reported_at INTO t1 FROM public.desktop_player_status WHERE room_id=ra;
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.2'));
 IF x#>>'{command,type}'<>'restart_app' OR x#>>'{command,id}'<>cmd::text THEN RAISE EXCEPTION 'command not delivered: %',x; END IF;
 IF (SELECT reported_at FROM public.desktop_player_status WHERE room_id=ra)<>t1 THEN RAISE EXCEPTION 'rate limit not applied'; END IF;
 x:=public.desktop_player_report(ka,dev1,jsonb_build_object('app_version','1.2.2','ack_command_id',cmd::text,'update',jsonb_build_object('phase','downloading','progress',0.5)));
 IF x ? 'command' THEN RAISE EXCEPTION 'command repeated after ack'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=ra AND pending_command IS NULL AND command_ack_at IS NOT NULL AND update_phase='downloading' AND NOT report ? 'ack_command_id') THEN RAISE EXCEPTION 'ack not stored'; END IF;

 -- 같은 키를 다른 PC가 사용
 PERFORM public.desktop_player_report(ka,dev2,jsonb_build_object('app_version','1.2.2','ack_command_id','none'));
 IF public.app_db_version()->'features' ? 'desktop_status_v3' THEN
   IF NOT EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=ra AND other_device_at IS NOT NULL AND other_device_id=dev2 AND device_id=dev1) THEN RAISE EXCEPTION 'rate-limited device conflict not flagged or representative overwritten'; END IF;
 ELSE
   IF NOT EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=ra AND other_device_at IS NOT NULL AND device_id=dev2) THEN RAISE EXCEPTION 'device conflict not flagged'; END IF;
 END IF;

 -- 기기 연결 해제/교체(키 변경) 후 이전 키는 보고 불가
 UPDATE public.rooms SET player_key=gen_random_uuid() WHERE id=ra;
 IF public.desktop_player_report(ka,dev1,'{}')->>'error'<>'unknown_key' THEN RAISE EXCEPTION 'revoked key accepted'; END IF;

 -- 브라우저 송출 TV(rb)는 영향 없음 / 디스플레이 삭제 시 행도 삭제
 PERFORM public.desktop_player_report(kb,dev1,jsonb_build_object('app_version','1.2.2'));
 DELETE FROM public.rooms WHERE id=rb;
 IF EXISTS(SELECT 1 FROM public.desktop_player_status WHERE room_id=rb) THEN RAISE EXCEPTION 'cascade delete failed'; END IF;
END $$;

-- anon 권한: RPC 호출만 가능, 표 직접 접근 불가
SET LOCAL ROLE anon;
DO $$ DECLARE denied boolean:=false; BEGIN
 BEGIN PERFORM 1 FROM public.desktop_player_status LIMIT 1; EXCEPTION WHEN insufficient_privilege THEN denied:=true; END;
 IF NOT denied THEN RAISE EXCEPTION 'anon can read desktop_player_status'; END IF;
 IF public.desktop_player_report(gen_random_uuid(),'device-AAAAAAAAAAAAAAAA','{}')->>'error'<>'unknown_key' THEN RAISE EXCEPTION 'anon rpc failed'; END IF;
END $$;
RESET ROLE;
SELECT 'desktop player DB tests passed' AS result;
ROLLBACK;
