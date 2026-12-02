#!/bin/bash
# Clinic Signage Player 복구 에이전트 (macOS)
# 위치: ~/Library/Application Support/Clinic Signage Player/agent/csp-agent.sh  (앱 번들 밖 → 앱이 깨져도 동작)
#   run                  : LaunchAgent 진입점. 설치 상태 복구 → 플레이어 실행(exec)
#   recover              : 설치 상태 복구만
#   apply    PID NONCE   : 미리 준비된 새 버전(.update.app)으로 교체 → 검증 → 실패 시 원복 → 재실행
#   rollback PID NONCE   : 이전 정상 버전(.prev.app)으로 되돌림 → 검증 → 실패 시 원복 → 재실행
# 종료 코드: 0 정상 · 2 설치 실패(기존 버전 유지) · 3 복구 불가/실패 · 4 원복 검증 실패 · 5 다른 작업 진행 중 · 6 인자 오류
set -u
SELF="$(cd "$(dirname "$0")" && pwd)"
DATA="${CSP_DATA_DIR:-$(dirname "$SELF")}"
UPD="$DATA/updates"
EXE_NAME="Clinic Signage Player"
LABEL="com.dasaft.clinicsignage.player"
mkdir -p "$UPD"

kv_get() { [ -f "$1" ] && sed -n "s/^$2=//p" "$1" | head -n1; }
kv_write() { # file key=value ...
  local f="$1"; shift; local tmp="$f.$$.tmp"; : > "$tmp"
  for kv in "$@"; do printf '%s\n' "$kv" >> "$tmp"; done
  mv -f "$tmp" "$f"
}
txn_set() { # state [extra key=value...] — 기존 target/from 유지
  local st="$1"; shift
  local target from; target="$(kv_get "$UPD/txn.conf" target)"; from="$(kv_get "$UPD/txn.conf" from)"
  kv_write "$UPD/txn.conf" "state=$st" "target=${TXN_TARGET:-$target}" "from=${TXN_FROM:-$from}" "at=$(date +%s)" "$@"
}
log() {
  local f="$UPD/agent.log"
  if [ -f "$f" ] && [ "$(wc -c < "$f")" -gt 262144 ]; then mv -f "$f" "$f.1"; fi
  printf '[%s] %s\n' "$(date -u '+%F %T')" "$*" >> "$f"
}
crash_point() { [ "${CSP_CRASH_AT:-}" = "$1" ] && { log "TEST crash at $1"; kill -9 $$; }; return 0; }

APP="$(kv_get "$DATA/agent/agent.conf" APP_PATH)"
AUTOSTART="$(kv_get "$DATA/agent/agent.conf" AUTOSTART)"
[ -n "$APP" ] || { log "agent.conf missing APP_PATH"; exit 6; }
DIR="$(dirname "$APP")"; BASE="$(basename "$APP" .app)"
PREV="$DIR/.$BASE.prev.app"; NEXT="$DIR/.$BASE.update.app"; NEXT_MARK="$DIR/.$BASE.update.complete"; FAILED="$DIR/.$BASE.failed.app"; PREV_OLD="$DIR/.$BASE.prev-old.app"

size_of() { [ -f "$1" ] && wc -c < "$1" | tr -d ' ' || echo -1; }
# app_ok PATH [unused] [asar_size] [exe_size]
app_ok() {
  local d="$1" as="${3:-0}" es="${4:-0}"
  [ -d "$d" ] || return 1
  [ -f "$d/Contents/MacOS/$EXE_NAME" ] || return 1
  [ -f "$d/Contents/Resources/app.asar" ] || return 1
  [ "${as:-0}" -gt 0 ] 2>/dev/null && { [ "$(size_of "$d/Contents/Resources/app.asar")" = "$as" ] || return 1; }
  [ "${es:-0}" -gt 0 ] 2>/dev/null && { [ "$(size_of "$d/Contents/MacOS/$EXE_NAME")" = "$es" ] || return 1; }
  return 0
}
ig() { kv_get "$UPD/integrity.conf" "$1"; }
inst_ok() { app_ok "$APP" 0 "$(ig inst_asar_size)" "$(ig inst_exe_size)"; }
prev_ok() { app_ok "$PREV" 0 "$(ig prev_asar_size)" "$(ig prev_exe_size)"; }
prev_ok_at() { app_ok "$1" 0 "$(ig prev_asar_size)" "$(ig prev_exe_size)"; }
# 앱이 서명·검증 후 남긴 준비 완료 표시가 있어야 새 버전으로 인정 (번들 서명을 깨지 않도록 번들 밖에 둔다)
staged_ok() { app_ok "$NEXT" 0 && [ -f "$NEXT_MARK" ]; }

LOCK="$UPD/installer.lock.d"
lock_held() {
  [ -d "$LOCK" ] || return 1
  local pid; pid="$(cat "$LOCK/pid" 2>/dev/null)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then return 0; fi
  rm -rf "$LOCK"; return 1
}
acquire() { lock_held && return 1; mkdir "$LOCK" 2>/dev/null || return 1; echo $$ > "$LOCK/pid"; return 0; }
release() { rm -rf "$LOCK"; }
mv_retry() { local i; for i in 1 2 3 4 5; do mv "$1" "$2" 2>>"$UPD/agent.log" && return 0; sleep 1; done; return 1; }

relaunch() {
  if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then launchctl kickstart -k "gui/$(id -u)/$LABEL"
  else open -n "$APP" --args "$@"; fi
}

ACTIVE=" verifying_files swap_old swap_new restoring rollback_swap rollback_restore "
recover() {
  local before result="ok"
  lock_held && { echo skipped_busy; return; }
  before="$(kv_get "$UPD/txn.conf" state)"
  if ! inst_ok; then
    log "install not usable (txn=$before)"
    if [ -e "$APP" ]; then rm -rf "$FAILED"; mv_retry "$APP" "$FAILED" || result="restore_verify_failed"; fi
    if [ "$result" = "ok" ]; then
      if prev_ok; then mv_retry "$PREV" "$APP" && result="restored_previous" || result="restore_verify_failed"
      elif staged_ok; then mv_retry "$NEXT" "$APP" && { rm -f "$NEXT_MARK"; result="restored_new"; } || result="restore_verify_failed"
      else result="unrecoverable"; fi
    fi
    case "$result" in restored_*) app_ok "$APP" 0 || result="restore_verify_failed";; esac
    log "recover result: $result"
  fi
  if app_ok "$APP" 0; then
    # 이전 버전을 잠시 옮겨 둔 상태(.prev-old)에서 멈췄으면 되돌린다
    if [ ! -e "$PREV" ] && app_ok "$PREV_OLD" 0; then mv_retry "$PREV_OLD" "$PREV"; fi
    # 준비 중인 새 버전(.update.app)은 설치 작업이 없을 때만 정리
    case "$ACTIVE" in *" $before "*) rm -rf "$NEXT" "$NEXT_MARK";; esac
    rm -rf "$FAILED" "$PREV_OLD"
  fi
  case "$ACTIVE" in *" $before "*)
    local st="interrupted"; [ "$result" = "ok" ] || st="recovered"
    txn_set "$st" "recovered_result=$result" "recovered_from=$before" "recovered_at=$(date +%s)";;
  esac
  if [ "$result" != "ok" ] || case "$ACTIVE" in *" $before "*) true;; *) false;; esac; then
    kv_write "$UPD/recovery.conf" "result=$result" "at=$(date +%s)" "txn_before=$before"
  fi
  echo "$result"
}

wait_pid() {
  local pid="$1" i
  [ -n "$pid" ] && [ "$pid" -gt 0 ] 2>/dev/null || return 0
  for i in $(seq 1 60); do kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
  kill -9 "$pid" 2>/dev/null; sleep 1
}

do_apply() {
  local pid="$1" nonce="$2" target
  acquire || { log "apply refused: busy"; exit 5; }
  kv_write "$UPD/installer.started" "nonce=$nonce" "mode=apply" "at=$(date +%s)"
  wait_pid "$pid"
  target="$(sed -n 's/^version=//p' "$NEXT_MARK" 2>/dev/null | head -n1)"
  TXN_TARGET="$target" txn_set verifying_files
  if ! staged_ok; then txn_set failed "result=staged_invalid"; release; log "apply: staged app invalid"; relaunch --update-failed=staged_invalid; exit 2; fi
  crash_point before_swap
  txn_set swap_old
  rm -rf "$PREV_OLD"
  if [ -e "$PREV" ]; then mv_retry "$PREV" "$PREV_OLD" || { txn_set failed "result=prev_locked"; release; relaunch --update-failed=prev_locked; exit 2; }; fi
  if ! mv_retry "$APP" "$PREV"; then
    [ -e "$PREV_OLD" ] && mv_retry "$PREV_OLD" "$PREV"
    txn_set failed "result=swap_current"; release; log "apply: cannot move current app"; relaunch --update-failed=swap_current; exit 2
  fi
  crash_point after_swap_old
  txn_set swap_new
  if ! mv_retry "$NEXT" "$APP" || ! app_ok "$APP" 0; then
    txn_set restoring
    [ -e "$APP" ] && { rm -rf "$FAILED"; mv_retry "$APP" "$FAILED"; }
    if mv_retry "$PREV" "$APP" && app_ok "$APP" 0; then
      [ -e "$PREV_OLD" ] && mv_retry "$PREV_OLD" "$PREV"
      rm -rf "$FAILED"
      txn_set failed "result=swap_new_restored"; release; log "apply: new app swap failed, previous restored"; relaunch --update-failed=swap_new; exit 2
    fi
    txn_set failed "result=restore_verify_failed"; release; log "apply: RESTORE FAILED"; exit 4
  fi
  crash_point after_swap_new
  rm -f "$NEXT_MARK"
  rm -rf "$PREV_OLD"
  txn_set installed "result=ok"
  release
  log "apply: installed $target"
  relaunch --post-update
  exit 0
}

do_rollback() {
  local pid="$1" nonce="$2"
  acquire || { log "rollback refused: busy"; exit 5; }
  kv_write "$UPD/installer.started" "nonce=$nonce" "mode=rollback" "at=$(date +%s)"
  wait_pid "$pid"
  txn_set rollback_swap
  if ! prev_ok; then txn_set rollback_failed "result=no_valid_previous"; release; log "rollback: previous missing/damaged"; relaunch --update-failed=rollback_unavailable; exit 3; fi
  rm -rf "$FAILED"
  if ! mv_retry "$APP" "$FAILED"; then txn_set rollback_failed "result=current_locked"; release; relaunch --update-failed=rollback_locked; exit 3; fi
  crash_point rollback_after_move_current
  if ! mv_retry "$PREV" "$APP" || ! prev_ok_at "$APP"; then
    txn_set rollback_restore
    if [ -e "$APP" ]; then mv_retry "$APP" "$PREV"; fi
    if mv_retry "$FAILED" "$APP" && app_ok "$APP" 0; then
      txn_set rollback_failed "result=swap_failed_restored"; release; relaunch --update-failed=rollback_swap_failed_restored; exit 3
    fi
    txn_set rollback_failed "result=restore_verify_failed"; release; log "rollback: RESTORE FAILED"; exit 4
  fi
  rm -rf "$FAILED"
  txn_set rolled_back "result=ok"
  release
  log "rollback: done"
  relaunch --post-rollback
  exit 0
}

MODE="${1:-run}"
case "$MODE" in
  recover) r="$(recover)"; case "$r" in ok|restored_*|skipped_busy) exit 0;; restore_verify_failed) exit 4;; *) exit 3;; esac;;
  apply) do_apply "${2:-0}" "${3:-}";;
  rollback) do_rollback "${2:-0}" "${3:-}";;
  run)
    # 설치/복구 작업이 진행 중이면 끝날 때까지 최대 2분 기다린다
    for i in $(seq 1 120); do lock_held || break; sleep 1; done
    r="$(recover)"
    [ "$AUTOSTART" = "0" ] && { log "autostart disabled"; exit 0; }
    rm -f "$DATA/stopped.flag"
    app_ok "$APP" 0 || { log "player not started: no usable installation ($r)"; exit 0; }
    exec "$APP/Contents/MacOS/$EXE_NAME" --launchd
    ;;
  *) exit 6;;
esac
