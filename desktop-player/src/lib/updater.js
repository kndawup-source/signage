'use strict';
// 설치형 프로그램(Electron) 자동 업데이트 — 1.2.4 안정화판.
// 웹 콘텐츠(player.html/js)는 웹 플레이어가 따로 갱신한다. 이 모듈은 프로그램 파일만 다룬다.
//
// 확인(서명·만료·철회·배포 비율·재전송 방지) → 다운로드(이어받기·속도 제한·오류 분류) → 무결성(sha512·크기)
// → 준비 → 설치 직전 매니페스트 재검증·파일 재해시 → 설치 프로그램 시작 확인 후 종료
// → 새 버전 검증: 실제 영상 재생(또는 서버가 송출하지 않는 시간이면 화면 정상 + 로컬 영상 디코딩 자가 시험)
// → 성공 시 이전 버전을 최소 72시간 보존 / 실패 시 이전 버전 무결성 확인 후 자동 복구
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { verifyManifest, compareVersions, rolloutBucket, platformKey, normalizeKey } = require('./update-manifest');

const MIN = 60 * 1000, HOUR = 60 * MIN;
const DEFAULTS = {
  checkIntervalMs: 6 * HOUR,
  checkJitterMs: 30 * MIN,
  firstCheckDelayMs: [3 * MIN, 15 * MIN],
  failureBackoffMs: [30 * MIN, HOUR, 3 * HOUR, 6 * HOUR],
  verifyTimeoutMs: 15 * MIN,            // 인터넷이 될 때 새 버전이 정상 송출을 보여야 하는 시간
  verifyHealthyMs: 2 * MIN,             // 연속 정상 시간
  verifyOfflineGraceMs: 5 * MIN,        // 오프라인 동안 기한을 이만큼씩 연장
  verifyOfflineMaxMs: 24 * HOUR,        // 연장 최대 기한 (설치 시점부터)
  maxBootAttempts: 3,
  keepPreviousMs: 72 * HOUR,            // 이전 정상 버전 최소 보존
  maxBytesPerSec: 2.5 * 1024 * 1024,
  minFreeBytes: 1024 * 1024 * 1024,
  blockAfterInstallFailMs: 24 * HOUR,
  blockAfterRollbackMs: 7 * 24 * HOUR,
  boundaryWaitMs: 10 * MIN,
  applyRetryMs: 10 * MIN,
  maxApplyAttempts: 3,
  fetchTimeoutMs: 20000,
  downloadIdleTimeoutMs: 60000
};
const ACTIVE = ['verifying', 'rolling_back', 'applying'];

function sha512File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha512');
    fs.createReadStream(file).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('base64')));
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function fsError(e, what) {
  const c = e && e.code;
  if (c === 'ENOSPC') return Object.assign(new Error('disk_full'), { code: c });
  if (c === 'EPERM' || c === 'EACCES' || c === 'EBUSY') return Object.assign(new Error(`file_blocked_by_security_software:${what}`), { code: c });
  return e;
}

class Updater {
  constructor(deps) {
    this.d = deps;
    this.o = { ...DEFAULTS, ...(deps.options || {}) };
    this.now = deps.now || (() => Date.now());
    this.log = deps.log || (() => {});
    this.busy = false;
    this.boundaryWaitStartedAt = 0;
    this.forceApply = false;
    this.lastPersistedPlaying = null;
    fs.mkdirSync(deps.dir, { recursive: true });
  }

  // ---- 상태 -------------------------------------------------------------
  state() { return this.d.store.read(); }
  setState(patch, event) {
    const next = this.d.store.update(s => {
      const n = { ...s, ...patch, current: this.d.appVersion, updatedAt: new Date(this.now()).toISOString() };
      if (event) n.history = [...(Array.isArray(s.history) ? s.history : []), { at: new Date(this.now()).toISOString(), event, version: patch.target || s.target || null, error: patch.error || null }].slice(-12);
      return n;
    });
    try { this.d.onStateChange?.(this.publicState(next)); } catch (_) {}
    return next;
  }
  publicState(s = this.state()) {
    const sup = this.d.installer.supported();
    const v = s.verify || null;
    return {
      phase: s.phase || 'idle', current: this.d.appVersion, target: s.target || null, from: s.from || null, latest: s.latestVersion || null,
      progress: typeof s.progress === 'number' ? Math.round(s.progress * 1000) / 1000 : null,
      error: s.error || null, error_at: s.errorAt || null, last_check_at: s.lastCheckAt || null,
      next_check_at: s.nextCheckAt ? new Date(s.nextCheckAt).toISOString() : null,
      supported: sup.ok, unsupported_reason: sup.reason || null,
      verify: v && s.phase === 'verifying' ? { boot: v.boot, deadline: new Date(v.deadline).toISOString(), offline_limit: new Date(v.absoluteDeadline).toISOString(), self_test: v.selfTestOk ?? null } : null,
      committed_at: s.committedAt || null, verified_by: s.verifiedBy || null, local_only: !!s.localOnly,
      previous_kept_until: s.prevKeepUntil && !s.prevCleaned ? new Date(s.prevKeepUntil).toISOString() : null,
      policy: s.policy || null, halted: !!s.halted, current_revoked: !!s.currentRevoked,
      agent_recovery: s.agentRecovery || null, release_sequence: s.maxSequence || 0,
      history: (s.history || []).slice(-5)
    };
  }
  blocked(version, s = this.state()) { return Number(s.blocked?.[version] || 0) > this.now(); }
  block(version, ms) {
    const s = this.state();
    const blocked = Object.fromEntries(Object.entries(s.blocked || {}).filter(([, t]) => Number(t) > this.now()));
    if (version) blocked[version] = this.now() + ms;
    return blocked;
  }
  failure(error, extra = {}) {
    const s = this.state();
    const n = Math.min((s.failures || 0) + 1, this.o.failureBackoffMs.length);
    this.log('업데이트 실패', error);
    return this.setState({ phase: 'failed', error: String(error).slice(0, 300), errorAt: new Date(this.now()).toISOString(), failures: n, nextCheckAt: this.now() + this.o.failureBackoffMs[n - 1], progress: null, verify: null, ...extra }, 'failed');
  }

  // ---- 시작 시: 설치 결과·복구 에이전트 결과 반영 ------------------------------------
  /** @returns {'normal'|'verifying'|'rollback'} */
  onStartup(args = {}) {
    const s = this.state();
    const v = this.d.appVersion;
    const inst = this.d.installer;
    const txn = inst.readTxn?.() || {};
    const rec = inst.readRecovery?.() || {};
    if (rec.result && Number(rec.at) && Number(rec.at) !== Number(s.agentRecovery?.at_ms || 0)) {
      this.setState({ agentRecovery: { result: rec.result, at: new Date(Number(rec.at)).toISOString(), at_ms: Number(rec.at), txn_before: rec.txn_before || null } }, `agent_recovery:${rec.result}`);
    }
    if (!s.firstCheckAt) {
      const [a, b] = this.o.firstCheckDelayMs;
      this.setState({ nextCheckAt: this.now() + a + Math.floor(Math.random() * (b - a)), firstCheckAt: true });
    }
    if (s.phase === 'applying') {
      if (s.target === v) { this.beginVerify(); return 'verifying'; }
      let reason;
      if (txn.state === 'failed') reason = `install_failed:${txn.result || 'unknown'}`;
      else if (txn.state === 'recovered' || txn.state === 'interrupted') reason = `install_interrupted:${txn.recovered_from || ''}:${txn.recovered_result || ''}`;
      else if (typeof args['update-failed'] === 'string') reason = `install_failed:${args['update-failed']}`;
      else reason = 'install_not_applied';
      this.failure(reason, { blocked: this.block(s.target, this.o.blockAfterInstallFailMs), target: s.target });
      return 'normal';
    }
    if (s.phase === 'verifying') {
      if (s.target !== v) {
        this.failure(`verification_interrupted_previous_restored:${txn.recovered_result || txn.state || ''}`, { blocked: this.block(s.target, this.o.blockAfterRollbackMs) });
        return 'normal';
      }
      const verify = { ...(s.verify || {}) };
      verify.boot = (verify.boot || 1) + 1;
      if (verify.boot > this.o.maxBootAttempts) { this.setState({ verify }, 'boot_loop'); return 'rollback'; }
      verify.playingSince = null;
      this.setState({ verify });
      return 'verifying';
    }
    if (s.phase === 'rolling_back') {
      if (v !== s.target) {
        this.setState({ phase: 'rolled_back', error: s.error || 'rolled_back', errorAt: new Date(this.now()).toISOString(), blocked: this.block(s.target, this.o.blockAfterRollbackMs), progress: null, verify: null, nextCheckAt: this.now() + this.o.checkIntervalMs }, 'rolled_back');
      } else {
        const why = txn.state === 'rollback_failed' ? txn.result : (args['update-failed'] || 'unknown');
        this.failure(`rollback_failed:${why}`, { blocked: this.block(s.target, this.o.blockAfterRollbackMs) });
      }
      return 'normal';
    }
    if (s.phase === 'downloading' || s.phase === 'checking') this.setState({ phase: 'idle', progress: null });
    return 'normal';
  }
  beginVerify() {
    const t = this.now();
    this.setState({ phase: 'verifying', localOnly: false, prevKeepUntil: null, prevCleaned: false, prevVersion: this.state().from || null, error: null, progress: null, verify: { startedAt: t, deadline: t + this.o.verifyTimeoutMs, absoluteDeadline: t + this.o.verifyOfflineMaxMs, boot: 1, playingSince: null, selfTestOk: null } }, 'installed');
    try { this.d.installer.refreshIntegrity?.(this.d.appVersion, this.state().from); } catch (e) { this.log('무결성 정보 갱신 실패', e.message); }
  }

  /**
   * 새 버전 검증 (probe 주기마다)
   * sig: { online, expects(true|false|null), playing, idleOk, pairingOk, selfTestOk(true|false|null) }
   * 오류 화면·멈춘 영상·응답 없는 화면은 절대 성공으로 보지 않는다.
   */
  verifyTick(sig = {}) {
    const s = this.state();
    if (s.phase !== 'verifying' || !s.verify) return null;
    const t = this.now();
    const v = { ...s.verify };
    let dirty = false;
    if (sig.selfTestOk !== undefined && sig.selfTestOk !== null && v.selfTestOk !== sig.selfTestOk) { v.selfTestOk = sig.selfTestOk; dirty = true; }
    if (sig.playing) { if (!v.playingSince) { v.playingSince = t; dirty = true; } }
    else if (v.playingSince) { v.playingSince = null; dirty = true; }
    const stableFor = t - Number(v.startedAt || t);
    // A deliberate local stop is not a decoder failure. Preserve rollback until actual playback resumes.
    if (sig.intentionalStop && v.selfTestOk === true && stableFor >= this.o.verifyHealthyMs) {
      if (!s.localOnly) this.setState({ localOnly: true, verify: v, verifiedBy: 'intentional_stop_local_decode' }, 'local_only_pending');
      else if (dirty) this.d.store.update(x => ({ ...x, verify: v }));
      return 'local_only';
    }
    let by = null;
    if (sig.playing && v.playingSince && t - v.playingSince >= this.o.verifyHealthyMs) by = 'playback';
    else if (sig.expects === false && sig.idleOk && v.selfTestOk === true && stableFor >= this.o.verifyHealthyMs) by = 'idle_screen_and_local_decode';
    else if (sig.pairingOk && v.selfTestOk === true && stableFor >= this.o.verifyHealthyMs) by = 'pairing_screen_and_local_decode';
    if (by && (!s.localOnly || by === 'playback')) { this.commit(by); return 'succeeded'; }
    if (s.localOnly) {
      // After the offline limit, do not commit or replace the rollback copy. Only
      // actual playback can promote this state. A continuous online playback failure
      // has its own bounded verification window (network downtime is not counted).
      if (sig.online === true && sig.expects === true) {
        if (!v.onlineResumeAt) { v.onlineResumeAt = t; v.deadline = t + this.o.verifyTimeoutMs; dirty = true; }
        if (dirty) this.d.store.update(x => ({ ...x, verify: v }));
        return t > v.deadline ? 'rollback' : null;
      }
      if (v.onlineResumeAt) { v.onlineResumeAt = null; dirty = true; }
      if (dirty) this.d.store.update(x => ({ ...x, verify: v }));
      return 'local_only';
    }
    const offline = sig.online === false || sig.expects === null || sig.expects === undefined;
    if (offline && !sig.playing) {
      const want = Math.min(Math.max(v.deadline, t + this.o.verifyOfflineGraceMs), v.absoluteDeadline);
      if (want !== v.deadline) { v.deadline = want; dirty = true; }
      if (t >= v.absoluteDeadline) {
        if (v.selfTestOk === true) {
          if (!s.localOnly) this.setState({ localOnly: true, verify: v, verifiedBy: 'offline_limit_local_decode' }, 'local_only_pending');
          return 'local_only';
        }
        this.d.store.update(x => ({ ...x, verify: v }));
        return 'rollback';
      }
    }
    if (dirty) this.d.store.update(x => ({ ...x, verify: v }));
    if (t > v.deadline) return 'rollback';
    return null;
  }

  commit(by, localOnly = false) {
    const t = this.now();
    const s = this.state();
    this.setState({ phase: 'succeeded', error: null, failures: 0, verify: null, committedAt: new Date(t).toISOString(), verifiedBy: by, localOnly,
      prevKeepUntil: t + this.o.keepPreviousMs, prevCleaned: false, prevVersion: s.from || null, nextCheckAt: t + this.o.checkIntervalMs, applyAttempts: 0 }, localOnly ? 'succeeded_local_only' : 'succeeded');
    (async () => {
      try { await this.d.installer.recordInstalled?.(this.d.appVersion); this.d.installer.refreshIntegrity?.(this.d.appVersion, s.from || null); }
      catch (e) { this.log('설치 기록 실패', e.message); }
      for (const f of await fsp.readdir(this.d.dir).catch(() => [])) {
        if (/\.(exe|zip|part)$/i.test(f)) await fsp.rm(path.join(this.d.dir, f), { force: true }).catch(() => {});
      }
    })();
  }

  /** 정상 동작 중인 현재 버전의 파일 기록이 없으면 만든다 (수동 설치한 버전도 나중에 안전하게 복구할 수 있도록) */
  async ensureRecorded() {
    const inst = this.d.installer;
    if (!inst.loadManifest || inst.loadManifest(this.d.appVersion)) return false;
    if (!inst.supported().ok) return false;
    await inst.recordInstalled(this.d.appVersion);
    inst.refreshIntegrity?.(this.d.appVersion, this.state().prevCleaned ? null : this.state().prevVersion || null);
    return true;
  }

  /** 보존 기간이 지난 이전 버전 정리 */
  async maintenance() {
    const s = this.state();
    if (s.phase !== 'succeeded' && s.phase !== 'idle' && s.phase !== 'failed' && s.phase !== 'rolled_back') return;
    if (s.localOnly || !s.prevKeepUntil || s.prevCleaned || this.now() < s.prevKeepUntil) return;
    try {
      await this.d.installer.cleanupPrevious();
      this.d.installer.refreshIntegrity?.(this.d.appVersion, null);
      this.setState({ prevCleaned: true }, 'previous_cleaned');
    } catch (e) { this.log('이전 버전 정리 실패', e.message); }
  }

  extendVerify() { /* 1.2.2 호환용 — verifyTick 이 오프라인 연장을 처리한다 */ }

  /** 이전 버전으로 되돌리기. 이전 버전 무결성을 먼저 확인한다. 시작이 확인되면 true → 호출 측이 종료 */
  async startRollback(reason) {
    const s = this.state();
    const inst = this.d.installer;
    let chk;
    try { chk = await inst.canRollback(s.from); } catch (e) { chk = { ok: false, reason: `check_error:${e.message}` }; }
    if (!chk.ok) {
      this.failure(`rollback_unavailable:${chk.reason}:${reason}`, { blocked: this.block(s.target, this.o.blockAfterRollbackMs) });
      return false;
    }
    this.setState({ phase: 'rolling_back', error: String(reason).slice(0, 200), errorAt: new Date(this.now()).toISOString(), rollbackVerified: !!chk.verified }, 'rollback_start');
    try { await inst.launchRollback(); return true; }
    catch (e) {
      this.failure(`rollback_launch_failed:${e.message}`, { blocked: this.block(s.target, this.o.blockAfterRollbackMs) });
      return false;
    }
  }

  // ---- 확인 / 다운로드 -------------------------------------------------------
  async fetchText(url) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.o.fetchTimeoutMs);
    try {
      const r = await this.d.fetchImpl(url, { signal: ctrl.signal, cache: 'no-store', headers: { 'Cache-Control': 'no-cache' } });
      const text = await r.text();
      if (!r.ok) throw Object.assign(new Error(`manifest_http_${r.status}`), { status: r.status, network: false });
      return text;
    } catch (e) {
      if (e.status) throw e;
      throw Object.assign(new Error(`manifest_network:${e.code || e.name || e.message}`), { network: true });
    } finally { clearTimeout(t); }
  }

  /** 매니페스트를 받아 검증하고 이 PC에 적용할 업데이트가 있으면 반환 */
  async check() {
    const url = this.d.manifestUrl();
    if (!url) throw new Error('manifest_url_missing');
    const s = this.state();
    const text = await this.fetchText(url);
    const payload = verifyManifest(text, this.d.trustedKeys(), { now: this.now(), minSequence: s.maxSequence || 0, minKeyEpoch: s.minKeyEpoch || 1 });
    const payloadHash = crypto.createHash('sha256').update(Buffer.from(JSON.parse(text).payload, 'base64')).digest('hex');
    if (payload.release_sequence === s.maxSequence && s.maxSequenceHash && s.maxSequenceHash !== payloadHash) throw new Error('manifest_sequence_conflict');
    const minKeyEpoch = Math.max(s.minKeyEpoch || 1, payload.min_key_epoch || 1);
    if (Array.isArray(payload.trusted_keys)) {
      try {
        const keys = payload.trusted_keys.map(normalizeKey).filter(k => k.epoch >= minKeyEpoch);
        // 1.2.10: 새 키 목록에는 이 매니페스트를 서명한 키(같은 공개키·유효 세대)가 반드시 남아 있어야 한다.
        // 그렇지 않은 목록을 저장하면 이후 모든 매니페스트가 manifest_key_unknown 이 되어 현장 재설치 외에는 복구할 수 없다.
        const signerId = JSON.parse(text).key_id;
        const signer = (this.d.trustedKeys() || []).map(normalizeKey).find(k => k.id === signerId);
        const signerKept = !!signer && keys.some(k => k.id === signer.id && k.public_key_pem === signer.public_key_pem);
        if (!signerKept) this.log('키 목록 갱신 거부', 'signing_key_not_in_new_list');
        else if (keys.length) this.d.saveTrustedKeys?.(keys);
      } catch (e) { this.log('키 목록 갱신 실패', e.message); }
    }
    const revoked = Array.isArray(payload.revoked_versions) ? payload.revoked_versions : [];
    const policy = this.d.policy?.() || null;
    this.setState({ lastCheckAt: new Date(this.now()).toISOString(), latestVersion: payload.version, maxSequence: Math.max(s.maxSequence || 0, payload.release_sequence || 0),
      maxSequenceHash: payloadHash, minKeyEpoch, halted: !!payload.halt, currentRevoked: revoked.includes(this.d.appVersion), policy });
    const no = (reason) => ({ update: false, reason, payload });
    if (payload.halt) return no('halted');
    if (revoked.includes(payload.version)) return no('revoked');
    if (policy?.hold) return no('policy_hold');
    if (policy?.max_version && compareVersions(payload.version, policy.max_version) > 0) return no('policy_max_version');
    if (compareVersions(payload.version, this.d.appVersion) <= 0) return no('up_to_date');
    if (this.blocked(payload.version)) return no('blocked');
    if (Array.isArray(payload.site_allowlist)) {
      const site = this.d.siteId?.();
      if (!site || !payload.site_allowlist.map(x => String(x).toLowerCase()).includes(String(site).toLowerCase())) return no('site_not_in_rollout');
    }
    const file = payload.files[platformKey(this.d.platform, this.d.arch)];
    if (!file) return no('no_file_for_platform');
    const rollout = payload.rollout_percent === undefined ? 100 : Number(payload.rollout_percent);
    if (rolloutBucket(this.d.deviceId(), payload.version) >= rollout) return no('rollout');
    return { update: true, payload, file };
  }

  finalPath(version, file) {
    const ext = path.extname(new URL(file.url).pathname).toLowerCase() || '.bin';
    return path.join(this.d.dir, `clinic-signage-player-${version}-${platformKey(this.d.platform, this.d.arch)}${ext}`);
  }

  async download(version, file, { onProgress } = {}) {
    const final = this.finalPath(version, file);
    const part = `${final}.part`;
    if (fs.existsSync(final)) {
      const st = fs.statSync(final);
      if (st.size === file.size && await sha512File(final).catch(() => null) === file.sha512) return final;
      fs.rmSync(final, { force: true });
    }
    for (const f of await fsp.readdir(this.d.dir).catch(() => [])) {
      const p = path.join(this.d.dir, f);
      if (p !== part && p !== final && /\.(exe|zip|part)$/i.test(f)) await fsp.rm(p, { force: true }).catch(() => {});
    }
    const free = this.d.installer.freeBytes?.(this.d.dir);
    if (Number.isFinite(free) && free < Math.max(this.o.minFreeBytes, file.size * 4)) throw new Error('disk_space_low');

    let start = 0;
    try { start = fs.statSync(part).size; } catch (_) { start = 0; }
    if (start >= file.size) { fs.rmSync(part, { force: true }); start = 0; }

    const ctrl = new AbortController();
    let idle = setTimeout(() => ctrl.abort(), this.o.downloadIdleTimeoutMs);
    const kick = () => { clearTimeout(idle); idle = setTimeout(() => ctrl.abort(), this.o.downloadIdleTimeoutMs); };
    let r;
    try {
      r = await this.d.fetchImpl(file.url, { signal: ctrl.signal, headers: start > 0 ? { Range: `bytes=${start}-` } : {}, cache: 'no-store', redirect: 'follow' });
    } catch (e) { clearTimeout(idle); throw new Error(`download_network:${e.code || e.name || e.message}`); }
    try {
      if (r.status === 200 && start > 0) start = 0;
      else if (r.status === 206) {
        const cr = String(r.headers.get('content-range') || '');
        if (!cr.startsWith(`bytes ${start}-`)) throw new Error('download_range_mismatch');
      } else if (r.status !== 200) throw new Error(`download_http_${r.status}`);
      let out;
      try { out = fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' }); } catch (e) { throw fsError(e, 'part'); }
      let writeErr = null;
      out.on('error', (e) => { writeErr = e; });
      let got = start, windowStart = Date.now(), windowBytes = 0;
      try {
        for await (const chunk of Readable.fromWeb(r.body)) {
          if (writeErr) throw fsError(writeErr, 'write');
          kick();
          got += chunk.length;
          if (got > file.size) throw new Error('download_size_exceeded');
          if (!out.write(chunk)) await new Promise((res) => { out.once('drain', res); out.once('error', res); });
          windowBytes += chunk.length;
          const elapsed = Date.now() - windowStart;
          const budget = this.o.maxBytesPerSec * Math.max(elapsed, 1) / 1000;
          if (windowBytes > budget) await sleep(Math.min(2000, ((windowBytes - budget) / this.o.maxBytesPerSec) * 1000));
          if (elapsed > 5000) { windowStart = Date.now(); windowBytes = 0; }
          onProgress?.(got / file.size, got);
        }
      } catch (e) {
        if (e.message === 'disk_full' || String(e.message).startsWith('file_blocked') || e.message === 'download_size_exceeded') throw e;
        throw new Error(`download_interrupted:${e.code || e.name || e.message}`);
      } finally {
        await new Promise((res) => out.end(res));
      }
      if (writeErr) throw fsError(writeErr, 'write');
      if (got !== file.size) throw new Error('download_incomplete');
    } finally { clearTimeout(idle); }
    const digest = await sha512File(part).catch(e => { throw fsError(e, 'read_part'); });
    if (digest !== file.sha512) { fs.rmSync(part, { force: true }); throw new Error('download_hash_mismatch'); }
    try { fs.renameSync(part, final); } catch (e) { throw fsError(e, 'rename'); }
    // 백신이 내려받은 파일을 격리·삭제했는지 확인
    await sleep(50);
    let st; try { st = fs.statSync(final); } catch (_) { throw new Error('file_removed_after_download'); }
    if (st.size !== file.size) throw new Error('file_changed_after_download');
    return final;
  }

  // ---- 주기 실행 --------------------------------------------------------------
  /**
   * ctx: { online, forceCheck, applyWindow, roomIdle, atBoundary, emergency }
   * @returns {'apply_started'|null} apply_started 이면 호출 측이 즉시 종료해야 한다 (설치 프로그램이 이미 시작됨)
   */
  async tick(ctx = {}) {
    if (this.busy) return null;
    const sup = this.d.installer.supported();
    const s = this.state();
    if (!sup.ok) {
      if (s.phase !== 'unsupported' || s.error !== sup.reason) this.setState({ phase: 'unsupported', error: sup.reason });
      return null;
    }
    if (ACTIVE.includes(s.phase)) return null;
    this.busy = true;
    try {
      await this.maintenance();
      const t = this.now();
      const due = ctx.forceCheck || !s.nextCheckAt || t >= Number(s.nextCheckAt);
      if (s.phase === 'ready' && s.file && fs.existsSync(s.file)) return await this.maybeApply(ctx);
      if (!due || !ctx.online) return null;
      if (this.d.policy?.()?.hold) { if (s.phase !== 'held') this.setState({ phase: 'held', error: 'policy_hold', policy: this.d.policy() }); this.setState({ nextCheckAt: t + this.o.checkIntervalMs }); return null; }
      this.setState({ phase: 'checking', error: null });
      let res;
      try { res = await this.check(); }
      catch (e) { this.failure(e.message || String(e)); return null; }
      const next = t + this.o.checkIntervalMs + Math.floor((Math.random() * 2 - 1) * this.o.checkJitterMs);
      if (!res.update) {
        const phase = res.reason === 'halted' || res.reason === 'policy_hold' ? 'held' : 'idle';
        this.setState({ phase, error: ['blocked', 'revoked', 'halted', 'policy_hold', 'policy_max_version'].includes(res.reason) ? `${res.reason}:${res.payload.version}` : null, failures: 0, nextCheckAt: next, target: null, progress: null });
        return null;
      }
      this.setState({ phase: 'downloading', target: res.payload.version, progress: 0, error: null, nextCheckAt: next }, 'download_start');
      let lastSaved = 0, file;
      try {
        file = await this.download(res.payload.version, res.file, {
          onProgress: (p) => { if (Date.now() - lastSaved > 5000) { lastSaved = Date.now(); this.setState({ progress: p }); } }
        });
      } catch (e) {
        // 중단된 다운로드는 .part 를 남겨 다음 확인 때 이어받는다
        this.failure(e.message || String(e), { target: res.payload.version });
        return null;
      }
      let prepared;
      try { prepared = await this.d.installer.prepare(file, res.payload); }
      catch (e) { this.failure(`prepare_failed:${e.message}`, { target: res.payload.version }); return null; }
      this.setState({ phase: 'ready', target: res.payload.version, file, sha512: res.file.sha512, size: res.file.size, prepared, progress: 1, failures: 0, applyAttempts: 0, notes: String(res.payload.notes || '').slice(0, 300) }, 'ready');
      return await this.maybeApply(ctx);
    } finally { this.busy = false; }
  }

  requestApplyNow() { this.forceApply = true; }

  cancelReady(reason) {
    const s = this.state();
    if (s.file) fs.rmSync(s.file, { force: true });
    this.log('준비된 업데이트 취소', reason);
    this.setState({ phase: reason === 'policy_hold' || reason === 'halted' ? 'held' : 'idle', target: null, file: null, prepared: null, progress: null, error: `cancelled:${reason}`, nextCheckAt: this.now() + this.o.checkIntervalMs }, `cancelled:${reason}`);
  }

  async maybeApply(ctx) {
    const s = this.state();
    if (s.phase !== 'ready') return null;
    if (ctx.deferApply || ctx.emergency) { this.boundaryWaitStartedAt = 0; return null; }               // 긴급 영상 송출 중에는 설치하지 않는다
    if (s.nextApplyAt && this.now() < s.nextApplyAt && !this.forceApply) return null;
    const allowed = this.forceApply || ctx.roomIdle || ctx.applyWindow;
    if (!allowed) { this.boundaryWaitStartedAt = 0; return null; }
    if (!ctx.online) return null;                                                     // 설치 직전 재검증을 할 수 없음 → 다음 기회
    if (!this.boundaryWaitStartedAt) this.boundaryWaitStartedAt = this.now();
    const waitedEnough = this.now() - this.boundaryWaitStartedAt >= this.o.boundaryWaitMs;
    if (!ctx.atBoundary && !ctx.roomIdle && !waitedEnough) return null;

    // 1) 설치 직전 매니페스트 재검증 (만료·철회·중지·배포 비율·파일 변경)
    let res;
    try { res = await this.check(); }
    catch (e) {
      if (e.network) { this.setState({ nextApplyAt: this.now() + this.o.applyRetryMs }); this.log('설치 전 재검증 보류 (서버 연결 안 됨)'); return null; }
      this.cancelReady(`recheck_failed:${e.message}`);
      return null;
    }
    if (!res.update || res.payload.version !== s.target) { this.cancelReady(res.reason || `superseded:${res.payload.version}`); return null; }
    if (res.file.sha512 !== s.sha512 || res.file.size !== s.size) { this.cancelReady('file_changed_in_manifest'); return null; }
    // 2) 내려받은 파일 재검증
    try {
      const st = fs.statSync(s.file);
      if (st.size !== s.size || await sha512File(s.file) !== s.sha512) throw new Error('ready_file_corrupted');
    } catch (e) {
      await fsp.rm(s.file, { force: true }).catch(() => {});
      this.failure(e.code ? fsError(e, 'ready').message : e.message, { file: null, prepared: null });
      return null;
    }
    // 3) 설치 시작 — 설치 프로그램이 시작 신호를 보낸 뒤에만 종료
    try { this.d.installer.writeTxn?.({ state: 'prepared', target: s.target, from: this.d.appVersion, at: this.now() }); } catch (_) {}
    this.setState({ phase: 'applying', from: this.d.appVersion, appliedAt: new Date(this.now()).toISOString(), progress: null }, 'apply_start');
    try {
      await this.d.installer.launchApply(s.file, s.prepared, { target: s.target });
    } catch (e) {
      const attempts = (s.applyAttempts || 0) + 1;
      if ((e.message === 'installer_busy' || e.message === 'installer_start_timeout') && attempts < this.o.maxApplyAttempts) {
        this.setState({ phase: 'ready', applyAttempts: attempts, nextApplyAt: this.now() + this.o.applyRetryMs, error: e.message }, 'apply_retry');
      } else {
        this.failure(`apply_launch_failed:${e.message}`, { blocked: this.block(s.target, this.o.blockAfterInstallFailMs) });
      }
      this.boundaryWaitStartedAt = 0;
      return null;
    }
    this.forceApply = false;
    this.boundaryWaitStartedAt = 0;
    return 'apply_started';
  }
}

module.exports = { Updater, sha512File, DEFAULTS };
