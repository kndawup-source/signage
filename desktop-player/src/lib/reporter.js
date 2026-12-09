'use strict';
// 중앙 관리자 화면으로 상태를 보고하고 원격 명령을 받는다.
// DB 함수: public.desktop_player_report(p_key uuid, p_device_id text, p_report jsonb)
// 1.2.3: 명령 ID·상태를 commands.json 에 영속 저장 → 같은 명령은 한 번만 실행(재시작 반복 방지),
//        received → running → done/failed 결과를 서버가 확인할 때까지 보고, 서버의 업데이트 정책(hold/max_version) 수신
const MIN = 60 * 1000;

class StatusReporter {
  constructor({ rpc, getKey, deviceId, buildReport, onCommand, commands, onPolicy, onRevoked, log, now = () => Date.now(), intervalMs = 5 * MIN, minGapMs = 30000 }) {
    Object.assign(this, { rpc, getKey, deviceId, buildReport, onCommand, commands, onPolicy, onRevoked, log, now, intervalMs, minGapMs });
    this.lastSentAt = 0;
    this.nextAt = now() + 20000 + Math.floor(Math.random() * 40000);
    this.urgent = false;
    this.disabledUntil = 0;
    this.busy = false;
    this.lastResult = null;
    this.lastSuccessAt = 0;
    this.deviceManaged = null;
    this.generation = 0; this.retryUntil = 0;
  }
  resetConnection() { this.generation++; this.retryUntil = 0; this.lastSentAt = 0; this.lastSuccessAt = 0; this.lastResult = null; this.deviceManaged = null; this.disabledUntil = 0; this.nextAt = 0; this.urgent = true; }
  connectionRestored() { this.retryUntil = 0; this.nextAt = 0; this.urgent = true; }
  poke() { this.urgent = true; }

  async tick() {
    const t = this.now();
    if (this.busy || t < this.disabledUntil || t < this.retryUntil) return;
    const due = t >= this.nextAt || (this.urgent && t - this.lastSentAt >= this.minGapMs);
    if (!due) return;
    const key = this.getKey();
    if (!key) { this.nextAt = t + this.intervalMs; this.urgent = false; return; }
    const generation = this.generation;
    this.busy = true;
    this.urgent = false;
    try {
      const report = this.buildReport();
      const pending = this.commands?.pendingResult();
      if (pending) report.command_result = { id: pending.id, status: pending.status, ...(pending.error ? { error: String(pending.error).slice(0, 200) } : {}) };
      const res = await this.rpc('desktop_player_report', { p_key: key, p_device_id: this.deviceId(), p_report: report });
      // A report for an old key may complete after pairing with another TV.
      if (this.getKey() !== key || this.generation !== generation) { this.urgent = true; return; }
      this.lastSentAt = this.now();
      this.nextAt = this.lastSentAt + this.intervalMs + Math.floor((Math.random() * 2 - 1) * 30000);
      this.lastResult = { ok: !!res?.ok, at: new Date(this.lastSentAt).toISOString(), error: res?.error || null };
      if (res?.ok) this.lastSuccessAt = this.lastSentAt;
      if (res?.error === 'unknown_key') { this.nextAt = this.now() + 15 * MIN; this.deviceManaged = null; await this.onRevoked?.(key); return; }
      if (typeof res?.device_managed === 'boolean') this.deviceManaged = res.device_managed;
      if (res?.update_policy && typeof res.update_policy === 'object') { try { this.onPolicy?.(res.update_policy); } catch (_) {} }
      // 결과 확인: 서버가 받은 결과는 다시 보내지 않는다 (완료/실패는 확정, received/running 은 다음 단계에서 다시 보냄)
      if (pending && (res?.command_result_ack === pending.id || res?.command_result_obsolete === pending.id)) this.commands.ack(pending.id, pending.status);
      const cmd = res?.command;
      if (cmd && cmd.id && cmd.type) await this.handleCommand(String(cmd.id), String(cmd.type), generation);
    } catch (e) {
      if (this.getKey() !== key || this.generation !== generation) return;
      const msg = String(e?.message || e);
      this.lastResult = { ok: false, at: new Date(this.now()).toISOString(), error: msg.slice(0, 120) };
      if (msg === 'server_not_ready') { this.disabledUntil = this.now() + 60 * MIN; this.log('상태 보고 함수 없음 (DB 마이그레이션 전) — 1시간 뒤 재시도'); }
      else { this.nextAt = this.retryUntil = this.now() + 10 * MIN; this.lastSentAt = this.now(); this.urgent = false; }
    } finally { this.busy = false; }
  }

  async handleCommand(id, type, generation = this.generation) {
    if (this.commands && !this.commands.receive(id, type)) {
      // 이미 받은(실행한) 명령 — 다시 실행하지 않고 기록된 결과만 다시 보고
      const it = this.commands.get(id);
      this.log('이미 처리한 명령 — 재실행 안 함', id, type, it?.status);
      // 서버가 같은 명령을 다시 보냈다 = 결과를 받지 못했다 → 기록된 결과를 다음 보고에 다시 싣는다
      if (it) this.commands.mark(id, it.status, it.error ? { error: it.error } : {});
      this.urgent = true;
      return;
    }
    this.urgent = true;
    try {
      this.commands?.mark(id, 'running');
      const result = await this.onCommand(type, { id });
      if (this.generation !== generation) return;
      if (result && result.status === 'failed') this.commands?.mark(id, 'failed', { error: result.error || 'failed' });
      else if (result?.status !== 'running') this.commands?.mark(id, 'done', result && result.detail ? { detail: result.detail } : {});
    } catch (e) {
      if (this.generation !== generation) return;
      this.log('명령 처리 실패', type, e.message);
      this.commands?.mark(id, 'failed', { error: String(e.message || e).slice(0, 200) });
    }
  }
}

module.exports = { StatusReporter };
