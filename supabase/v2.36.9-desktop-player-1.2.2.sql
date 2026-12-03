-- ===== Clinic Signage 웹 2.36.9 + 설치형 플레이어 1.2.2 : 설치형 플레이어 상태 보고 / 원격 명령 =====
-- 추가 전용(additive) 마이그레이션. 기존 테이블·함수·데이터를 바꾸지 않는다. 웹 버전 표기는 2.36.9 그대로 유지한다.
-- 선행: v2.36.9-video-delete-scoped.sql (schema_version 2.36.9)
-- 다시 실행해도 안전하다(멱등).
BEGIN;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.schema_version WHERE version='2.36.9') THEN
  RAISE EXCEPTION '먼저 v2.36.9-video-delete-scoped.sql을 실행하세요.';
 END IF;
END $$;

-- 1) 설치형 플레이어 상태 (디스플레이당 1행). 브라우저 송출 TV는 이 표에 행이 없다(기존 방식 그대로).
CREATE TABLE IF NOT EXISTS public.desktop_player_status (
  room_id uuid PRIMARY KEY REFERENCES public.rooms(id) ON DELETE CASCADE,
  site_id uuid REFERENCES public.sites(id) ON DELETE CASCADE,
  device_id text,
  app_version text,
  platform text,
  update_phase text,
  playback_state text,
  report jsonb NOT NULL DEFAULT '{}'::jsonb,
  reported_at timestamptz,
  other_device_id text,
  other_device_at timestamptz,
  pending_command text CHECK (pending_command IS NULL OR pending_command IN ('reload','restart_app','check_update','update_now')),
  command_id uuid,
  command_at timestamptz,
  command_ack_at timestamptz,
  last_command text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS desktop_player_status_site_idx ON public.desktop_player_status(site_id);
ALTER TABLE public.desktop_player_status ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.desktop_player_status FROM PUBLIC, anon, authenticated;

-- 2) 설치형 플레이어 → 서버 보고 (TV 키로 인증, anon 호출). 대기 중인 원격 명령을 돌려준다.
CREATE OR REPLACE FUNCTION public.desktop_player_report(p_key uuid, p_device_id text, p_report jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
  v_room uuid; v_site uuid; v_now timestamptz := clock_timestamp();
  v_row public.desktop_player_status; v_dev text := left(coalesce(p_device_id,''),64);
  v_ver text; v_phase text; v_state text; v_ack text;
BEGIN
  IF p_key IS NULL THEN RETURN jsonb_build_object('ok',false,'error','unknown_key'); END IF;
  -- 키 교체(연결 해제·재연결)와 순서를 맞춘다
  SELECT id, site_id INTO v_room, v_site FROM public.rooms WHERE player_key = p_key FOR SHARE;
  IF v_room IS NULL THEN RETURN jsonb_build_object('ok',false,'error','unknown_key'); END IF;
  IF v_dev !~ '^[A-Za-z0-9_-]{16,64}$' THEN RETURN jsonb_build_object('ok',false,'error','invalid_device'); END IF;
  IF p_report IS NULL OR jsonb_typeof(p_report) <> 'object' OR pg_column_size(p_report) > 16384 THEN
    RETURN jsonb_build_object('ok',false,'error','invalid_report');
  END IF;
  v_ver := CASE WHEN (p_report->>'app_version') ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$' THEN p_report->>'app_version' END;
  v_phase := left(coalesce(p_report#>>'{update,phase}',''),24);
  v_state := left(coalesce(p_report#>>'{playback,state}',''),24);
  v_ack := p_report->>'ack_command_id';

  SELECT * INTO v_row FROM public.desktop_player_status WHERE room_id = v_room FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO public.desktop_player_status(room_id,site_id,device_id,app_version,platform,update_phase,playback_state,report,reported_at,updated_at)
    VALUES (v_room,v_site,v_dev,v_ver,left(coalesce(p_report->>'os',''),60),v_phase,v_state,p_report - 'ack_command_id',v_now,v_now);
    RETURN jsonb_build_object('ok',true,'server_time',v_now);
  END IF;

  -- 같은 TV 키를 다른 PC가 쓰고 있으면 표시한다 (최근 15분 안에 두 기기가 번갈아 보고)
  IF v_row.device_id IS NOT NULL AND v_row.device_id <> v_dev AND v_row.reported_at > v_now - interval '15 minutes' THEN
    v_row.other_device_id := v_row.device_id; v_row.other_device_at := v_now;
  END IF;

  -- 지나치게 잦은 보고는 저장하지 않는다 (명령 전달은 계속)
  IF v_row.reported_at IS NULL OR v_row.reported_at < v_now - interval '10 seconds' OR v_ack IS NOT NULL THEN
    UPDATE public.desktop_player_status SET
      site_id=v_site, device_id=v_dev, app_version=coalesce(v_ver,app_version), platform=left(coalesce(p_report->>'os',''),60),
      update_phase=v_phase, playback_state=v_state, report=p_report - 'ack_command_id', reported_at=v_now, updated_at=v_now,
      other_device_id=v_row.other_device_id, other_device_at=v_row.other_device_at,
      pending_command=CASE WHEN v_ack IS NOT NULL AND v_ack = command_id::text THEN NULL ELSE pending_command END,
      command_ack_at=CASE WHEN v_ack IS NOT NULL AND v_ack = command_id::text THEN v_now ELSE command_ack_at END
    WHERE room_id=v_room
    RETURNING * INTO v_row;
  END IF;

  IF v_row.pending_command IS NOT NULL AND v_row.command_at > v_now - interval '1 hour' THEN
    RETURN jsonb_build_object('ok',true,'server_time',v_now,'command',jsonb_build_object('id',v_row.command_id,'type',v_row.pending_command,'at',v_row.command_at));
  END IF;
  RETURN jsonb_build_object('ok',true,'server_time',v_now);
END $$;
REVOKE ALL ON FUNCTION public.desktop_player_report(uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.desktop_player_report(uuid,text,jsonb) TO anon, authenticated;

-- 3) 관리자 화면: 병원의 설치형 플레이어 목록
CREATE OR REPLACE FUNCTION public.hospital_desktop_players(p_site uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF NOT public.can_manage_site(p_site) THEN RAISE EXCEPTION '접근 권한이 없습니다.' USING ERRCODE='42501'; END IF;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'room_id',d.room_id,'app_version',d.app_version,'platform',d.platform,'update_phase',d.update_phase,
      'playback_state',d.playback_state,'report',d.report,'reported_at',d.reported_at,
      'other_device_at',d.other_device_at,
      'pending_command',CASE WHEN d.command_at > clock_timestamp() - interval '1 hour' THEN d.pending_command END,
      'command_at',d.command_at,'command_ack_at',d.command_ack_at,'last_command',d.last_command,
      'server_time',clock_timestamp()))
    FROM public.desktop_player_status d JOIN public.rooms r ON r.id=d.room_id
    WHERE r.site_id=p_site), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.hospital_desktop_players(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.hospital_desktop_players(uuid) TO anon, authenticated;

-- 4) 관리자 화면: 원격 명령 (새로고침 / 프로그램 재시작 / 업데이트 확인 / 지금 업데이트)
CREATE OR REPLACE FUNCTION public.hospital_desktop_command(p_room uuid, p_command text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_site uuid; v_name text; v_id uuid := gen_random_uuid(); v_now timestamptz := clock_timestamp();
BEGIN
  IF p_command IS NULL OR p_command NOT IN ('reload','restart_app','check_update','update_now') THEN
    RAISE EXCEPTION '지원하지 않는 명령입니다.';
  END IF;
  SELECT r.site_id, r.name INTO v_site, v_name FROM public.rooms r WHERE r.id=p_room;
  IF v_site IS NULL THEN RAISE EXCEPTION '디스플레이를 찾을 수 없습니다.'; END IF;
  IF NOT public.can_manage_site(v_site) THEN RAISE EXCEPTION '접근 권한이 없습니다.' USING ERRCODE='42501'; END IF;
  UPDATE public.desktop_player_status
     SET pending_command=p_command, command_id=v_id, command_at=v_now, command_ack_at=NULL, last_command=p_command, updated_at=v_now
   WHERE room_id=p_room;
  IF NOT FOUND THEN RAISE EXCEPTION '이 디스플레이는 설치형 플레이어 보고 기록이 없습니다.'; END IF;
  INSERT INTO public.audit_log(site_id,actor_role,action,entity_type,entity_id,summary,after_state)
  VALUES (v_site, public.pin_session_role(), 'update', 'display', p_room::text, '설치형 플레이어 원격 명령: '||p_command, jsonb_build_object('command',p_command,'command_id',v_id));
  RETURN jsonb_build_object('ok',true,'command_id',v_id,'command',p_command,'room',v_name);
END $$;
REVOKE ALL ON FUNCTION public.hospital_desktop_command(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.hospital_desktop_command(uuid,text) TO anon, authenticated;

-- 5) 기능 표시 (웹 버전은 2.36.9 유지, 기능 목록에 desktop_status_v1 추가)
CREATE OR REPLACE FUNCTION public.app_db_version()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT jsonb_build_object('version','2.36.9','features',jsonb_build_array('pairing_v2','display_key_reset','pairing_v3','site_catalog_v1','video_delete_impact_v1','layout_atomic_v1','selected_reload_v1','security_v1','trusted_revoke_v1','video_delete_scoped_v1','desktop_status_v1'))
$$;
INSERT INTO public.schema_version(version,applied_at) VALUES('2.36.9-desktop-1.2.2',clock_timestamp()) ON CONFLICT(version) DO UPDATE SET applied_at=excluded.applied_at;
NOTIFY pgrst,'reload schema';
COMMIT;
