-- 1.2.4 additive desktop reporting hardening
BEGIN;
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM public.schema_version WHERE version='2.36.9-desktop-1.2.3') THEN RAISE EXCEPTION 'Apply desktop 1.2.3 first'; END IF;
END $$;
CREATE OR REPLACE FUNCTION public.desktop_player_report(p_key uuid, p_device_id text, p_report jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE
  v_room uuid; v_site uuid; v_now timestamptz := clock_timestamp();
  v_row public.desktop_player_status; v_dev text := left(coalesce(p_device_id,''),64);
  v_ver text; v_phase text; v_state text; v_managed boolean;
  v_res jsonb; v_res_id text; v_res_status text; v_res_valid boolean := false; v_res_change boolean := false; v_owner text; v_clean jsonb; v_cmd jsonb;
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
  SELECT o.device_id INTO v_owner FROM public.display_pairing_owner o WHERE o.room_id=v_room AND o.player_key=p_key;
   v_managed := coalesce(v_owner = v_dev,false);
  v_clean := p_report - 'ack_command_id' - 'command_result';

   IF v_owner IS NOT NULL AND NOT v_managed AND NOT EXISTS (SELECT 1 FROM public.desktop_player_status WHERE room_id=v_room) THEN
     RETURN jsonb_build_object('ok',true,'device_managed',false,'update_policy',public.desktop_effective_policy(v_site) || jsonb_build_object('site_id',v_site));
   END IF;
   -- 최초 보고 경쟁 제거: 행을 먼저 확보한 뒤 잠근다
  INSERT INTO public.desktop_player_status(room_id,site_id,device_id,app_version,platform,update_phase,playback_state,report,reported_at,device_managed,updated_at)
  VALUES (v_room,v_site,v_dev,v_ver,left(coalesce(p_report->>'os',''),60),v_phase,v_state,v_clean,v_now,v_managed,v_now)
  ON CONFLICT (room_id) DO NOTHING;
  SELECT * INTO v_row FROM public.desktop_player_status WHERE room_id = v_room FOR UPDATE;

  IF v_row.pending_command IS NOT NULL AND v_row.command_at < v_now - interval '1 hour' AND v_row.command_status IN ('pending','delivered','received','running') THEN
    UPDATE public.desktop_player_status SET command_status='expired', pending_command=NULL, command_completed_at=v_now, updated_at=v_now WHERE room_id=v_room;
    v_row.pending_command := NULL; v_row.command_status := 'expired';
  END IF;

  -- 명령 결과: 현재 명령 ID 와 일치할 때만 유효 (1.2.2 의 ack_command_id 는 완료로 간주)
  v_res := CASE WHEN jsonb_typeof(p_report->'command_result')='object' THEN p_report->'command_result'
                WHEN p_report ? 'ack_command_id' THEN jsonb_build_object('id',p_report->>'ack_command_id','status','done') END;
  v_res_id := v_res->>'id'; v_res_status := v_res->>'status';
  v_res_valid := v_res_id IS NOT NULL AND v_row.command_id IS NOT NULL AND v_res_id = v_row.command_id::text
                 AND v_res_status IN ('received','running','done','failed')
                 AND (v_row.command_target_device IS NULL OR v_row.command_target_device = v_dev)
                  AND (v_owner IS NULL OR v_managed);
   v_res_change := coalesce(v_res_valid AND v_row.pending_command IS NOT NULL AND
     ((v_row.command_status IN ('pending','delivered') AND v_res_status IN ('received','running','done','failed'))
       OR (v_row.command_status='received' AND v_res_status IN ('running','done','failed'))
       OR (v_row.command_status='running' AND v_res_status IN ('done','failed'))),false);

   -- 승인 기기의 대표 상태는 다른 기기가 덮어쓰지 못한다. 중복 기록도 10초 제한.
   IF v_row.device_id IS DISTINCT FROM v_dev AND v_row.reported_at > v_now - interval '15 minutes'
      AND (v_row.other_device_at IS NULL OR v_row.other_device_at < v_now - interval '10 seconds') THEN
     UPDATE public.desktop_player_status SET other_device_id=CASE WHEN v_owner IS NOT NULL AND v_managed THEN v_row.device_id ELSE v_dev END,
       other_device_at=v_now, updated_at=v_now WHERE room_id=v_room;
     v_row.other_device_id := CASE WHEN v_owner IS NOT NULL AND v_managed THEN v_row.device_id ELSE v_dev END;
     v_row.other_device_at := v_now;
   END IF;

  IF (v_owner IS NULL OR v_managed) AND (v_row.reported_at IS NULL OR v_row.reported_at < v_now - interval '10 seconds' OR v_res_change OR v_row.reported_at = v_now OR (v_managed AND (v_row.device_id IS DISTINCT FROM v_dev OR NOT coalesce(v_row.device_managed,false)))) THEN
    IF v_owner IS NULL AND v_row.device_id IS DISTINCT FROM v_dev THEN v_row.other_device_id := v_row.device_id; END IF;
    UPDATE public.desktop_player_status SET
      site_id=v_site, device_id=v_dev, device_managed=v_managed, app_version=coalesce(v_ver,app_version),
      platform=left(coalesce(p_report->>'os',''),60), update_phase=v_phase, playback_state=v_state, report=v_clean,
      reported_at=v_now, updated_at=v_now, other_device_id=v_row.other_device_id, other_device_at=v_row.other_device_at
    WHERE room_id=v_room;
  END IF;

  IF v_res_change THEN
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
  IF v_row.pending_command IS NOT NULL AND v_row.command_at < v_now - interval '1 hour' AND v_row.command_status IN ('pending','delivered','received','running') THEN
    UPDATE public.desktop_player_status SET command_status='expired', pending_command=NULL, updated_at=v_now WHERE room_id=v_room;
    v_row.pending_command := NULL;
  END IF;
  -- 전달: 대상 기기에만. pending 은 바로, delivered 는 10분 뒤 재전달(단, 재시작 명령은 한 번만 — 재시작 반복 방지)
  IF v_row.pending_command IS NOT NULL
     AND (v_owner IS NULL OR v_managed)
     AND (v_row.command_target_device IS NULL OR v_row.command_target_device = v_dev)
     AND (v_row.command_status = 'pending'
          OR (v_row.command_status = 'delivered' AND v_row.pending_command <> 'restart_app' AND v_row.command_delivered_at < v_now - interval '10 minutes')) THEN
    UPDATE public.desktop_player_status SET command_status='delivered', command_delivered_at=v_now, updated_at=v_now WHERE room_id=v_room;
    v_cmd := jsonb_build_object('id',v_row.command_id,'type',v_row.pending_command,'at',v_row.command_at);
  END IF;

  RETURN jsonb_strip_nulls(jsonb_build_object('ok',true,'server_time',v_now,'device_managed',v_managed,
    'command',v_cmd,'command_result_ack',CASE WHEN v_res_valid THEN v_res_id END,
    'command_result_obsolete',CASE WHEN v_res_id IS NOT NULL AND v_res_id IS DISTINCT FROM v_row.command_id::text AND (v_owner IS NULL OR v_managed) THEN v_res_id END,
    'update_policy',public.desktop_effective_policy(v_site) || jsonb_build_object('site_id',v_site)));
END $$;
REVOKE ALL ON FUNCTION public.desktop_player_report(uuid,text,jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.desktop_player_report(uuid,text,jsonb) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.hospital_desktop_players(p_site uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public AS $$
BEGIN
  IF NOT public.can_manage_site(p_site) THEN RAISE EXCEPTION '접근 권한이 없습니다.' USING ERRCODE='42501'; END IF;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'room_id',d.room_id,'app_version',d.app_version,'platform',d.platform,'update_phase',d.update_phase,
      'playback_state',d.playback_state,'report',d.report,'reported_at',CASE WHEN o.device_id IS NULL OR o.device_id=d.device_id THEN d.reported_at END,
      'other_device_at',d.other_device_at,'device_managed',CASE WHEN o.device_id IS NOT NULL THEN o.device_id=d.device_id ELSE false END,
      'paired_device',(o.device_id IS NOT NULL),
      'pending_command',CASE WHEN d.command_status IN ('pending','delivered','received','running') AND d.command_at >= now()-interval '1 hour' THEN d.pending_command END,
      'command_status',CASE WHEN d.command_status IN ('pending','delivered','received','running') AND d.command_at < now()-interval '1 hour' THEN 'expired' ELSE d.command_status END,'command_error',d.command_error,'command_at',d.command_at,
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

CREATE OR REPLACE FUNCTION public.app_db_version()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
 SELECT jsonb_build_object('version','2.36.9','features',jsonb_build_array('pairing_v2','display_key_reset','pairing_v3','site_catalog_v1','video_delete_impact_v1','layout_atomic_v1','selected_reload_v1','security_v1','trusted_revoke_v1','video_delete_scoped_v1','desktop_status_v1','desktop_status_v2','desktop_status_v3'))
$$;
INSERT INTO public.schema_version(version,applied_at) VALUES('2.36.9-desktop-1.2.4',clock_timestamp()) ON CONFLICT(version) DO UPDATE SET applied_at=excluded.applied_at;
NOTIFY pgrst,'reload schema';
COMMIT;
