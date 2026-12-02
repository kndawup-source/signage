'use strict';
// 실제 영상 재생 감시.
// 렌더러가 살아 있어도 영상이 멈춰 있거나(디코더 정지), 끝났는데 다음 영상으로 넘어가지 않거나(ended 유실),
// 서버는 송출 중이어야 한다고 하는데 영상이 일시정지된 상태를 감지해 단계적으로 복구한다.
//   1단계 nudge   : 해당 <video>에 play()/ended 이벤트 재전송 (화면 깜빡임 없음)
//   2단계 reload  : 플레이어 페이지 다시 열기 (서비스워커 유지 → 오프라인 캐시로 재생)
//   3단계 recreate: 창(렌더러) 새로 만들기
//   4단계 relaunch: 프로그램 재시작 (1시간에 1번까지)

/** 렌더러에서 실행되는 진단 스크립트. 페이지 상태를 읽기만 한다. */
const PROBE_SCRIPT = `(() => {
  const vids = Array.from(document.querySelectorAll('video'));
  const active = vids.find(v => v.classList.contains('is-active')) || vids.find(v => !v.paused) || vids[0] || null;
  const msgEl = document.querySelector('.player-message');
  const msg = msgEl && msgEl.offsetParent !== null ? String(msgEl.textContent || '').trim().slice(0, 120) : '';
  return {
    href: location.href.slice(0, 300),
    vis: document.visibilityState,
    online: navigator.onLine,
    sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
    player: !!window.__CLINIC_SIGNAGE_PLAYER_ACTIVE__,
    msg,
    ps: (() => { try { const x = window.__CLINIC_SIGNAGE_PLAYER_STATE__; return x && typeof x === 'object' ? { state: String(x.state || ''), expects: !!x.expects_playback, mode: String(x.mode || '') } : null; } catch (_) { return null; } })(),
    count: vids.length,
    video: active ? {
      src: String(active.currentSrc || active.src || '').slice(0, 300),
      ct: Number(active.currentTime) || 0,
      dur: Number.isFinite(active.duration) ? active.duration : null,
      paused: !!active.paused, ended: !!active.ended,
      rs: active.readyState, ns: active.networkState,
      err: active.error ? active.error.code : 0,
      w: active.videoWidth || 0
    } : null
  };
})()`;

/** 복구 1단계 스크립트 */
function nudgeScript(problem) {
  if (problem === 'ended_stuck') {
    return `(() => { const v = document.querySelector('video.is-active') || document.querySelector('video'); if (v) v.dispatchEvent(new Event('ended')); return !!v; })()`;
  }
  return `(() => { const v = document.querySelector('video.is-active') || document.querySelector('video'); if (!v) return false;
    try { if (!v.paused && v.readyState < 3 && Number.isFinite(v.currentTime)) v.currentTime = v.currentTime + 0.05; } catch (_) {}
    const p = v.play(); if (p && p.catch) p.catch(() => {}); return true; })()`;
}

const DEFAULTS = {
  progressEpsilon: 0.2,     // 이 이상 currentTime 이 움직이면 재생 중
  frozenMs: 45000,          // 재생 상태인데 화면이 멈춘 시간
  endedMs: 25000,           // ended 이후 다음 영상으로 넘어가지 않은 시간
  pausedMs: 90000,          // 서버는 송출 중인데 일시정지된 시간
  noVideoMs: 120000,        // 서버는 송출 중인데 영상 요소가 없는 시간
  probeFailLimit: 3,        // 진단 스크립트 연속 실패 → 렌더러 이상
  healthyResetMs: 60000,    // 이만큼 정상 재생하면 복구 단계 초기화
  stepWaitMs: [30000, 90000, 120000],
  relaunchMinIntervalMs: 60 * 60 * 1000
};

class PlaybackWatchdog {
  constructor(opts = {}) {
    this.o = { ...DEFAULTS, ...opts };
    this.now = opts.now || (() => Date.now());
    this.reset();
    this.lastRelaunchAt = Number(opts.lastRelaunchAt) || 0;
  }
  reset() {
    const t = this.now();
    this.prev = null;
    this.lastProgressAt = t;
    this.stateSince = t;
    this.state = 'starting';
    this.level = 0;
    this.lastActionAt = 0;
    this.healthySince = null;
    this.probeFails = 0;
    this.lastProblem = null;
  }
  /** 페이지를 새로 열면(정상 복구 포함) 기준 시점을 다시 잡는다 — 단계는 유지 */
  pageReloaded() {
    const t = this.now();
    this.prev = null; this.lastProgressAt = t; this.stateSince = t; this.state = 'starting'; this.probeFails = 0;
  }

  classify(sample) {
    if (!sample) return 'probe_failed';
    if (!sample.player) return sample.href && sample.href.startsWith('file:') ? 'local_page' : 'not_player';
    const ps = sample.ps && sample.ps.state;
    // 웹 플레이어(asset revision 2+)가 알려 주는 명시적 상태를 우선한다
    if (ps === 'idle_closed' || ps === 'paused' || ps === 'no_content' || ps === 'revoked') return 'idle';
    if (ps === 'error') return 'error';
    if (ps === 'transition' || ps === 'loading') return 'transition';
    const v = sample.video;
    if (!v) return sample.msg ? 'message' : 'no_video';
    if (v.err) return 'error';
    if (v.ended) return 'ended';
    if (v.paused) return 'paused';
    return 'active';
  }

  /**
   * @param sample PROBE_SCRIPT 결과 (실패 시 null)
   * @param ctx { serverExpectsPlayback: true|false|null, hidden: boolean }
   * @returns {{ state, playing, problem, action }}
   */
  observe(sample, ctx = {}) {
    const t = this.now();
    const kind = this.classify(sample);
    if (kind === 'probe_failed') this.probeFails++; else this.probeFails = 0;

    let progressed = false;
    const v = sample && sample.video;
    if (v && this.prev && this.prev.video) {
      const p = this.prev.video;
      if (v.src !== p.src) progressed = !v.paused || v.ended;           // 다음 영상으로 넘어감
      else if (Math.abs(v.ct - p.ct) >= this.o.progressEpsilon) progressed = true;
    }
    if (progressed) this.lastProgressAt = t;
    if (kind !== this.state) { this.state = kind; this.stateSince = t; }
    if (sample) this.prev = sample;

    const playing = (kind === 'active' || kind === 'transition') && t - this.lastProgressAt < 20000 && !!(sample && sample.video && !sample.video.paused);
    const since = t - this.stateSince;
    const stalledFor = t - this.lastProgressAt;
    const ps = sample && sample.ps;
    // 명시적 상태가 있으면 서버 기대값보다 우선 (긴급 영상은 송출 대상)
    const expects = ps ? (ps.state === 'emergency' ? true : ps.expects) : ctx.serverExpectsPlayback;

    let problem = null;
    if (ctx.hidden) problem = null;                                  // 모니터가 없을 때는 판정하지 않음
    else if (this.probeFails >= this.o.probeFailLimit) problem = 'renderer_unresponsive';
    else if (kind === 'active' && stalledFor >= this.o.frozenMs) problem = 'frozen';
    else if (kind === 'ended' && since >= this.o.endedMs) problem = 'ended_stuck';
    else if (kind === 'paused' && expects === true && since >= this.o.pausedMs && stalledFor >= this.o.pausedMs) problem = 'paused_unexpected';
    else if (kind === 'no_video' && expects === true && since >= this.o.noVideoMs) problem = 'no_video';
    else if (kind === 'error' && since >= this.o.endedMs) problem = 'media_error';
    else if (kind === 'transition' && expects === true && stalledFor >= this.o.frozenMs * 2) problem = 'frozen';

    // 정상 상태 유지 시 단계 초기화
    const healthy = playing || kind === 'idle' || ((kind === 'message' || kind === 'paused' || kind === 'no_video') && expects === false) || kind === 'local_page';
    if (healthy) {
      if (this.healthySince === null) this.healthySince = t;
      if (t - this.healthySince >= this.o.healthyResetMs) { this.level = 0; this.lastProblem = null; }
    } else this.healthySince = null;

    let action = null;
    if (problem) {
      const wait = this.level === 0 ? 0 : this.o.stepWaitMs[Math.min(this.level - 1, this.o.stepWaitMs.length - 1)];
      if (t - this.lastActionAt >= wait) {
        // 렌더러 무응답은 nudge 가 불가능하므로 바로 창 재생성부터
        let step = problem === 'renderer_unresponsive' ? Math.max(this.level, 2) : this.level;
        const types = ['nudge', 'reload', 'recreate', 'relaunch'];
        let type = types[Math.min(step, 3)];
        if (type === 'relaunch' && t - this.lastRelaunchAt < this.o.relaunchMinIntervalMs) type = 'recreate';
        if (type === 'relaunch') this.lastRelaunchAt = t;
        action = { type, problem, level: step };
        this.level = Math.min(step + 1, 3);
        this.lastActionAt = t;
        this.lastProblem = problem;
        if (type !== 'nudge') this.pageReloaded();
      }
    }
    return { state: kind, playerState: ps ? ps.state : null, expects, playing, problem, action, stalledMs: stalledFor, level: this.level };
  }
}

/** native-playlist 응답으로 "지금 영상이 나와야 하는지" 판단 */
function expectsPlayback(native) {
  if (!native || typeof native !== 'object') return null;
  if (native.room && native.room.paused) return false;
  const mode = String(native.mode || '');
  if (mode === 'closed') return false;
  if (mode === 'emergency') return true;
  return Array.isArray(native.playlist) && native.playlist.length > 0;
}

/** 영상 경계(곧 끝나거나 끝난 시점)인지 — 업데이트·정기 새로고침을 이때 실행해 끊김을 줄인다 */
function atVideoBoundary(sample, marginSec = 1.5) {
  const v = sample && sample.video;
  if (sample && sample.ps && sample.ps.state === 'emergency') return false;   // 긴급 영상 중에는 경계로 보지 않는다
  if (!sample || !sample.player || !v) return true;
  if (v.ended || v.paused || v.err) return true;
  if (v.dur && v.dur - v.ct <= marginSec) return true;
  return false;
}

/** 긴급 영상 송출 중인지 (명시적 상태 또는 서버 모드) */
function isEmergency(sample, native) {
  if (sample && sample.ps && sample.ps.state === 'emergency') return true;
  return !!(native && native.room && native.room.mode === 'emergency');
}

module.exports = { PROBE_SCRIPT, nudgeScript, PlaybackWatchdog, expectsPlayback, atVideoBoundary, isEmergency, DEFAULTS };
