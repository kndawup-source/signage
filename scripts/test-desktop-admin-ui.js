'use strict';
// 병원 관리자 화면(js/hospital.js)의 설치형 플레이어 상태 표시 블록을 실제 소스에서 잘라 실행해 검증한다.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const src = fs.readFileSync('js/hospital.js', 'utf8');
const start = src.indexOf('  // ---- 설치형 플레이어(데스크톱 앱 1.2.2+)');
const end = src.indexOf('  function playerDiagnosticsHtml(r){');
assert(start > 0 && end > start, 'desktop block not found');
const block = src.slice(start, end);
assert.match(src, /\$\{desktopDiagHtml\(r\)\}/, 'diagnostics card includes desktop block');
assert.match(src, /attachDesktop\(rooms,await fetchDesktopRows\(\)/, 'load() attaches desktop status');
assert.match(src, /window_focused===false&&!desktopIsFresh\(r\)/, 'focus warning suppressed for desktop players');

const NOW = Date.parse('2026-12-02T03:00:00Z');
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const listeners = [];
const ctx = {
  esc, monitor: { serverNow: () => NOW }, dbInfo: { features: ['desktop_status_v1'] }, state: { rooms: [] },
  db: { rpc: async () => ({ data: [], error: null }) }, toast: () => {}, repaintPlayerDiagnostics: () => {}, targetSiteId: 's',
  document: { hidden: false, addEventListener: (...a) => listeners.push(a) }, setInterval: () => 0, fetch: async () => ({ ok: false }),
  atob: (s) => Buffer.from(s, 'base64').toString('binary'), TextDecoder, Uint8Array, JSON, Date, Math, Number, String, Array, Map, Object, console
};
vm.createContext(ctx);
vm.runInContext(`${block}\nthis.desktopDiagHtml=desktopDiagHtml;this.desktopIsFresh=desktopIsFresh;this.setLatest=(v)=>{desktopLatestVersion=v;};`, ctx);

const room = (desktop) => ({ id: 'r1', name: 'TV', desktop });
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();

assert.equal(ctx.desktopDiagHtml(room(undefined)), '', '브라우저 송출 TV는 표시 없음');

ctx.setLatest('1.2.3');
let html = ctx.desktopDiagHtml(room({ app_version: '1.2.2', platform: 'win32 10.0', reported_at: iso(60000), report: { playback: { state: 'active', playing: true }, update: { phase: 'idle' }, display: { found: true } } }));
assert.match(html, /v1\.2\.2 · Windows/);
assert.match(html, /마지막 연결 1분 전/);
assert.match(html, /영상 재생 확인/);
assert.match(html, /업데이트 필요 \(최신 v1\.2\.3\)/);
assert.match(html, /data-desktop-cmd="update_now"/);
assert.match(html, /data-desktop-cmd="restart_app"/);

html = ctx.desktopDiagHtml(room({ app_version: '1.2.3', reported_at: iso(20 * 60000), report: { playback: { playing: true }, update: { phase: 'idle' } } }));
assert.match(html, /응답 없음/);
assert.match(html, /확인 불가/);
assert.doesNotMatch(html, /update_now/);

html = ctx.desktopDiagHtml(room({ app_version: '1.2.2', reported_at: iso(1000), report: { playback: { state: 'active', problem: 'frozen' }, update: { phase: 'downloading', target: '1.2.3', progress: 0.42 }, recovery: { count_24h: 3, last: 'nudge:frozen' } } }));
assert.match(html, /영상 멈춤 · 자동 복구 중/);
assert.match(html, /v1\.2\.3 내려받는 중 42%/);
assert.match(html, /자동 복구 3회/);

html = ctx.desktopDiagHtml(room({ app_version: '1.2.2', reported_at: iso(1000), other_device_at: iso(60000), pending_command: 'restart_app', report: { update: { phase: 'rolled_back', error: 'verify_timeout' }, display: { found: false } } }));
assert.match(html, /이전 버전으로 복구됨 · verify_timeout/);
assert.match(html, /송출 모니터 연결 안 됨/);
assert.match(html, /다른 PC가 함께 보고/);
assert.match(html, /명령 대기: 프로그램 재시작/);

html = ctx.desktopDiagHtml(room({ app_version: '1.2.2', platform: '<img src=x onerror=alert(1)>', reported_at: iso(1000), report: { update: { phase: 'failed', error: '<script>x</script>' }, playback: { state: '<b>' } } }));
assert.doesNotMatch(html, /<script>|<img|<strong><b>/, '서버 보고 값은 항상 이스케이프');
assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
assert.equal(listeners.length, 1, '명령 버튼 클릭 처리기 1개');
console.log('Desktop admin UI: status, update, recovery, conflict, command buttons, escaping checks passed');
// 1.2.3: 명령 단계, 승인되지 않은 기기, 자동 복원, 로컬 확인만 된 설치, 정책 중지, 정상 대기 상태
html = ctx.desktopDiagHtml(room({ app_version: '1.2.3', reported_at: iso(1000), device_managed: false, last_command: 'restart_app', command_status: 'failed', command_error: 'updater_not_ready', command_completed_at: iso(60000), update_policy: { hold: true },
  report: { playback: { state: 'idle', player_state: 'idle_closed' }, update: { phase: 'succeeded', local_only: true, previous_kept_until: new Date(NOW + 3600000).toISOString(), agent_recovery: { result: 'restored_previous', at: iso(3600000) } }, self_test: { ok: false, detail: 'timeout' } } }));
assert.match(html, /승인되지 않은 PC/);
assert.match(html, /명령 프로그램 재시작: 실패 · updater_not_ready/);
assert.match(html, /이전 정상 버전으로 자동 복원/);
assert.match(html, /로컬 재생 시험만 확인/);
assert.match(html, /이전 버전 보존/);
assert.match(html, /자가 시험 실패/);
assert.match(html, /관리 정책으로 중지/);
assert.match(html, /운영시간 외 \(정상 대기\)/);
html = ctx.desktopDiagHtml(room({ app_version: '1.2.3', reported_at: iso(1000), last_command: 'reload', command_status: 'delivered', command_delivered_at: iso(30000), report: { playback: { player_state: 'emergency', playing: true }, update: { phase: 'verifying', target: '1.2.4', verify: { boot: 2 } } } }));
assert.match(html, /명령 새로고침: PC에 전달됨/);
assert.match(html, /긴급 영상 재생 중/);
assert.match(html, /실제 재생 확인 중 \(재시작 2회\)/);
console.log('Desktop admin UI 1.2.3: command lifecycle, unmanaged device, agent recovery, local-only install, policy hold, explicit states passed');

