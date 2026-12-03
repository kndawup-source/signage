-- ===== Clinic Signage 웹 2.36.9 + 설치형 플레이어 1.2.3 : 명령 상태·대상 기기·업데이트 정책 =====
-- 추가 전용(additive). 병원·TV·영상·관리자·재생목록 데이터는 변경하지 않는다. 웹 버전 표기는 2.36.9 유지.
-- 선행: v2.36.9-desktop-player-1.2.2.sql  · 다시 실행해도 안전(멱등).
-- 바뀌는 점
--  1) desktop_player_status: 명령 대상 기기·명령 상태(pending→delivered→received→running→done/failed/expired/superseded)·승인 기기 여부 열 추가
--  2) desktop_player_report: 최초 보고 INSERT 경쟁 제거(ON CONFLICT), 유효한 명령 결과일 때만 10초 보고 제한 예외,
--     재시작 명령은 한 번만 전달(1.2.2 플레이어의 재시작 반복 방지), 승인 기기에만 명령 전달, 업데이트 정책 반환
--  3) desktop_update_policy: 전체/병원 단위 자동 업데이트 긴급 중지(hold)·최고 허용 버전(max_version)
BEGIN;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.schema_version WHERE version='2.36.9-desktop-1.2.2') THEN
  RAISE EXCEPTION '먼저 v2.36.9-desktop-player-1.2.2.sql을 실행하세요.';
 END IF;
END $$;

ALTER TABLE public.desktop_player_status
  ADD COLUMN IF NOT EXISTS device_managed boolean,
  ADD COLUMN IF NOT EXISTS command_target_device text,
  ADD COLUMN IF NOT EXISTS command_status text,
  ADD COLUMN IF NOT EXISTS command_delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS command_received_at timestamptz,
  ADD COLUMN IF NOT EXISTS command_completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS command_error text;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='desktop_player_status_command_status_check') THEN
  ALTER TABLE public.desktop_player_status ADD CONSTRAINT desktop_player_status_command_status_check
   CHECK (command_status IS NULL OR command_status IN ('pending','delivered','received','running','done','failed','expired','superseded'));
 END IF;
END $$;
-- 1.2.2 마이그레이션 시점의 대기 명령은 pending 으로 간주
UPDATE public.desktop_player_status SET command_status='pending' WHERE pending_command IS NOT NULL AND command_status IS NULL;

CREATE TABLE IF NOT EXISTS public.desktop_update_policy (
  scope text PRIMARY KEY CHECK (scope='global' OR scope ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  hold boolean NOT NULL DEFAULT false,
  max_version text CHECK (max_version IS NULL OR max_version ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$'),
  note text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.desktop_update_policy ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.desktop_update_policy FROM PUBLIC, anon, authenticated;

-- 버전 비교 (x.y.z). 잘못된 값은 NULL
CREATE OR REPLACE FUNCTION public.desktop_version_key(p text)
RETURNS int[] LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$' THEN string_to_array(p,'.')::int[] END
$$;
REVOKE ALL ON FUNCTION public.desktop_version_key(text) FROM PUBLIC, anon, authenticated;

-- 전체 + 병원 정책을 합친 실제 적용 정책 (하나라도 중지면 중지, 최고 허용 버전은 낮은 쪽)
CREATE OR REPLACE FUNCTION public.desktop_effective_policy(p_site uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT jsonb_build_object(
    'hold', coalesce(bool_or(hold),false),
    'max_version', (SELECT x.max_version FROM public.desktop_update_policy x
                     WHERE x.scope IN ('global', p_site::text) AND x.max_version IS NOT NULL
                     ORDER BY public.desktop_version_key(x.max_version) ASC LIMIT 1),
    'scopes', coalesce(jsonb_agg(scope) FILTER (WHERE hold),'[]'::jsonb))
  FROM public.desktop_update_policy WHERE scope IN ('global', p_site::text)
$$;
REVOKE ALL ON FUNCTION public.desktop_effective_policy(uuid) FROM PUBLIC, anon, authenticated;

-- 설치형 플레이어 → 서버 보고 (TV 키 인증, anon). 1.2.2 / 1.2.3 플레이어 모두 호환.
CREATE OR REPLACE FUNCTION public.desktop_player_report(p_key uuid, p_device_id text, p_report jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
  v_room uuid; v_site uuid; v_now timestamptz := clock_timestamp();
  v_row public.desktop_player_status; v_dev text := left(coalesce(p_device_id,''),64);
  v_ver text; v_phase text; v_state text; v_managed boolean;
  v_res jsonb; v_res_id text; v_res_status text; v_res_valid boolean := false; v_clean jsonb; v_cmd jsonb;
BEGIN
  IF p_key IS NULL THEN RETURN jsonb_build_object('ok',false,'error','unknown_key'); END IF;
  SELECT id, site_id INTO v_room, v_site FROM public.rooms WHERE player_key = p_key FOR SHARE;
  IF v_room IS NULL THEN RETURN jsonb_build_object('ok',false,'error','unknown_key'); END IF;
  IF v_dev !~ '^[A-Za-z0-9_-]{16,64}$' THEN RETURN jsonb_build_object('ok',false,'error','invalid_device'); END IF;
  IF p_report IS NULL OR jsonb_typeof(p_report) <> 'object' OR pg_column_size(p_report) > 16384 THEN
    RETURN jsonb_build_object('ok',false,'error','invalid_report');
  END IF;
  v_ver := CASE WHEN (p_report->>'app_version') ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,6}$' THEN p_report->>'app_version' END;
  v_phase := left(coalesce(p_report#>>'{update,phase}',''),24);
  v_state := left(coalesce(p_report#>>'{playback,state}',''),24);
  -- 연결 코드로 승인된 기기인지 (TV 키 ↔ 기기)
  v_managed := EXISTS(SELECT 1 FROM public.display_pairing_owner o WHERE o.room_id=v_room AND o.player_key=p_key AND o.device_id=v_dev);
  v_clean := p_report - 'ack_command_id' - 'command_result';

  -- 최초 보고 경쟁 제거: 행을 먼저 확보한 뒤 잠근다
  INSERT INTO public.desktop_player_status(room_id,site_id,device_id,app_version,platform,update_phase,playback_state,report,reported_at,device_managed,updated_at)
  VALUES (v_room,v_site,v_dev,v_ver,left(coalesce(p_report->>'os',''),60),v_phase,v_state,v_clean,v_now,v_managed,v_now)
  ON CONFLICT (room_id) DO NOTHING;
  SELECT * INTO v_row FROM public.desktop_player_status WHERE room_id = v_room FOR UPDATE;

  -- 명령 결과: 현재 명령 ID 와 일치할 때만 유효 (1.2.2 의 ack_command_id 는 완료로 간주)
  v_res := CASE WHEN jsonb_typeof(p_report->'command_result')='object' THEN p_report->'command_result'
                WHEN p_report ? 'ack_command_id' THEN jsonb_build_object('id',p_report->>'ack_command_id','status','done') END;
  v_res_id := v_res->>'id'; v_res_status := v_res->>'status';
  v_res_valid := v_res_id IS NOT NULL AND v_row.command_id IS NOT NULL AND v_res_id = v_row.command_id::text
                 AND v_res_status IN ('received','running','done','failed')
                 AND (v_row.command_target_device IS NULL OR v_row.command_target_device = v_dev);

  -- 같은 TV 키를 다른 PC가 사용 (보고 간격 제한과 무관하게 항상 기록)
  IF v_row.device_id IS NOT NULL AND v_row.device_id <> v_dev AND v_row.reported_at > v_now - interval '15 minutes' THEN
    UPDATE public.desktop_player_status SET other_device_id=v_row.device_id, other_device_at=v_now, device_id=v_dev, device_managed=v_managed, updated_at=v_now WHERE room_id=v_room;
    v_row.other_device_id := v_row.device_id; v_row.other_device_at := v_now;
  END IF;

  IF v_row.reported_at IS NULL OR v_row.reported_at < v_now - interval '10 seconds' OR v_res_valid OR v_row.reported_at = v_now THEN
    UPDATE public.desktop_player_status SET
      site_id=v_site, device_id=v_dev, device_managed=v_managed, app_version=coalesce(v_ver,app_version),
      platform=left(coalesce(p_report->>'os',''),60), update_phase=v_phase, playback_state=v_state, report=v_clean,
      reported_at=v_now, updated_at=v_now, other_device_id=v_row.other_device_id, other_device_at=v_row.other_device_at
    WHERE room_id=v_room;
  END IF;

  IF v_res_valid THEN
    UPDATE public.desktop_player_status SET
      command_status = CASE WHEN command_status IN ('done','failed') THEN command_status ELSE v_res_status END,
      command_received_at = coalesce(command_received_at, v_now),
      command_completed_at = CASE WHEN v_res_status IN ('done','failed') THEN coalesce(command_completed_at, v_now) ELSE command_completed_at END,
      command_error = CASE WHEN v_res_status='failed' THEN left(coalesce(v_res->>'error',''),200) ELSE command_error END,
      command_ack_at = CASE WHEN v_res_status IN ('done','failed') THEN v_now ELSE command_ack_at END,
      pending_command = CASE WHEN v_res_status IN ('done','failed') THEN NULL ELSE pending_command END,
      updated_at = v_now
    WHERE room_id=v_room;
  END IF;

  SELECT * INTO v_row FROM public.desktop_player_status WHERE room_id = v_room;
  -- 1시간 지난 명령은 만료
  IF v_row.pending_command IS NOT NULL AND v_row.command_at < v_now - interval '1 hour' AND v_row.command_status IN ('pending','delivered') THEN
    UPDATE public.desktop_player_status SET command_status='expired', pending_command=NULL, updated_at=v_now WHERE room_id=v_room;
    v_row.pending_command := NULL;
  END IF;
  -- 전달: 대상 기기에만. pending 은 바로, delivered 는 10분 뒤 재전달(단, 재시작 명령은 한 번만 — 재시작 반복 방지)
  IF v_row.pending_command IS NOT NULL
     AND (v_row.command_target_device IS NULL OR v_row.command_target_device = v_dev)
     AND (v_row.command_status = 'pending'
          OR (v_row.command_status = 'delivered' AND v_row.pending_command <> 'restart_app' AND v_row.command_delivered_at < v_now - interval '10 minutes')) THEN
    UPDATE public.desktop_player_status SET command_status='delivered', command_delivered_at=v_now, updated_at=v_now WHERE room_id=v_room;
    v_cmd := jsonb_build_object('id',v_row.command_id,'type',v_row.pending_command,'at',v_row.command_at);
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object('ok',true,'server_time',v_now,'device_managed',v_managed,
    'command',v_cmd,'command_result_ack',CASE WHEN v_res_valid THEN v_res_id END,
    'update_policy',public.desktop_effective_policy(v_site) || jsonb_build_object('site_id',v_site)));
END $$;
REVOKE ALL ON FUNCTION public.desktop_player_report(uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.desktop_player_report(uuid,text,jsonb) TO anon, authenticated;

-- 관리자 화면: 병원의 설치형 플레이어 목록
CREATE OR REPLACE FUNCTION public.hospital_desktop_players(p_site uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF NOT public.can_manage_site(p_site) THEN RAISE EXCEPTION '접근 권한이 없습니다.' USING ERRCODE='42501'; END IF;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'room_id',d.room_id,'app_version',d.app_version,'platform',d.platform,'update_phase',d.update_phase,
      'playback_state',d.playback_state,'report',d.report,'reported_at',d.reported_at,
      'other_device_at',d.other_device_at,'device_managed',d.device_managed,
      'paired_device',(o.device_id IS NOT NULL),
      'pending_command',CASE WHEN d.command_status IN ('pending','delivered','received','running') THEN d.pending_command END,
      'command_status',d.command_status,'command_error',d.command_error,'command_at',d.command_at,
      'command_delivered_at',d.command_delivered_at,'command_received_at',d.command_received_at,'command_completed_at',d.command_completed_at,
      'command_ack_at',d.command_ack_at,'last_command',d.last_command,
      'update_policy',public.desktop_effective_policy(p_site),
      'server_time',clock_timestamp()))
    FROM public.desktop_player_status d JOIN public.rooms r ON r.id=d.room_id
    LEFT JOIN public.display_pairing_owner o ON o.room_id=d.room_id AND o.player_key=r.player_key
    WHERE r.site_id=p_site), '[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.hospital_desktop_players(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.hospital_desktop_players(uuid) TO anon, authenticated;

-- 관리자 화면: 원격 명령. 대상 = 연결 코드로 승인된 기기(없으면 마지막으로 보고한 기기)
CREATE OR REPLACE FUNCTION public.hospital_desktop_command(p_room uuid, p_command text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_site uuid; v_name text; v_key uuid; v_id uuid := gen_random_uuid(); v_now timestamptz := clock_timestamp();
        v_target text; v_prev public.desktop_player_status;
BEGIN
  IF p_command IS NULL OR p_command NOT IN ('reload','restart_app','check_update','update_now') THEN
    RAISE EXCEPTION '지원하지 않는 명령입니다.';
  END IF;
  SELECT r.site_id, r.name, r.player_key INTO v_site, v_name, v_key FROM public.rooms r WHERE r.id=p_room;
  IF v_site IS NULL THEN RAISE EXCEPTION '디스플레이를 찾을 수 없습니다.'; END IF;
  IF NOT public.can_manage_site(v_site) THEN RAISE EXCEPTION '접근 권한이 없습니다.' USING ERRCODE='42501'; END IF;
  SELECT * INTO v_prev FROM public.desktop_player_status WHERE room_id=p_room FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION '이 디스플레이는 설치형 플레이어 보고 기록이 없습니다.'; END IF;
  SELECT o.device_id INTO v_target FROM public.display_pairing_owner o WHERE o.room_id=p_room AND o.player_key=v_key;
  v_target := coalesce(v_target, v_prev.device_id);
  IF v_target IS NULL THEN RAISE EXCEPTION '명령을 받을 기기가 없습니다.'; END IF;
  UPDATE public.desktop_player_status
     SET pending_command=p_command, command_id=v_id, command_at=v_now, command_status='pending', command_target_device=v_target,
         command_delivered_at=NULL, command_received_at=NULL, command_completed_at=NULL, command_error=NULL, command_ack_at=NULL,
         last_command=p_command, updated_at=v_now
   WHERE room_id=p_room;
  INSERT INTO public.audit_log(site_id,actor_role,action,entity_type,entity_id,summary,before_state,after_state)
  VALUES (v_site, public.pin_session_role(), 'update', 'display', p_room::text, '설치형 플레이어 원격 명령: '||p_command,
          CASE WHEN v_prev.command_status IN ('pending','delivered','received','running') THEN jsonb_build_object('superseded',v_prev.command_id,'command',v_prev.pending_command) END,
          jsonb_build_object('command',p_command,'command_id',v_id,'target_device',left(v_target,8)||'…'));
  RETURN jsonb_build_object('ok',true,'command_id',v_id,'command',p_command,'room',v_name,
    'superseded',CASE WHEN v_prev.command_status IN ('pending','delivered','received','running') THEN v_prev.command_id END);
END $$;
REVOKE ALL ON FUNCTION public.hospital_desktop_command(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.hospital_desktop_command(uuid,text) TO anon, authenticated;

-- 슈퍼어드민: 자동 업데이트 정책 (전체 'global' 또는 병원 id). hold=true 면 해당 범위 PC는 다운로드·설치를 멈춘다.
CREATE OR REPLACE FUNCTION public.admin_set_desktop_update_policy(p_scope text, p_hold boolean, p_max_version text, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_site uuid;
BEGIN
  IF NOT coalesce(public.is_admin(),false) THEN RAISE EXCEPTION 'not allowed' USING ERRCODE='42501'; END IF;
  IF p_scope IS NULL OR (p_scope <> 'global' AND NOT EXISTS(SELECT 1 FROM public.sites WHERE id::text=p_scope)) THEN
    RAISE EXCEPTION '범위는 global 또는 병원 id 여야 합니다.';
  END IF;
  IF p_max_version IS NOT NULL AND public.desktop_version_key(p_max_version) IS NULL THEN RAISE EXCEPTION '버전 형식이 올바르지 않습니다.'; END IF;
  v_site := CASE WHEN p_scope='global' THEN NULL ELSE p_scope::uuid END;
  IF NOT coalesce(p_hold,false) AND p_max_version IS NULL THEN
    DELETE FROM public.desktop_update_policy WHERE scope=p_scope;
  ELSE
    INSERT INTO public.desktop_update_policy(scope,hold,max_version,note,updated_at) VALUES (p_scope,coalesce(p_hold,false),p_max_version,left(p_note,200),clock_timestamp())
    ON CONFLICT (scope) DO UPDATE SET hold=excluded.hold,max_version=excluded.max_version,note=excluded.note,updated_at=excluded.updated_at;
  END IF;
  INSERT INTO public.audit_log(site_id,actor_role,action,entity_type,entity_id,summary,after_state)
  VALUES (v_site,'admin','update','desktop_update_policy',p_scope,'설치형 플레이어 업데이트 정책 변경',jsonb_build_object('hold',p_hold,'max_version',p_max_version));
  RETURN coalesce((SELECT jsonb_agg(to_jsonb(p) ORDER BY p.scope) FROM public.desktop_update_policy p),'[]'::jsonb);
END $$;
REVOKE ALL ON FUNCTION public.admin_set_desktop_update_policy(text,boolean,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_set_desktop_update_policy(text,boolean,text,text) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.app_db_version()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT jsonb_build_object('version','2.36.9','features',jsonb_build_array('pairing_v2','display_key_reset','pairing_v3','site_catalog_v1','video_delete_impact_v1','layout_atomic_v1','selected_reload_v1','security_v1','trusted_revoke_v1','video_delete_scoped_v1','desktop_status_v1','desktop_status_v2'))
$$;
INSERT INTO public.schema_version(version,applied_at) VALUES('2.36.9-desktop-1.2.3',clock_timestamp()) ON CONFLICT(version) DO UPDATE SET applied_at=excluded.applied_at;
NOTIFY pgrst,'reload schema';
COMMIT;
