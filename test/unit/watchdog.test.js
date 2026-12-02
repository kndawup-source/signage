'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PlaybackWatchdog, expectsPlayback, atVideoBoundary } = require('../../src/lib/watchdog');

function clock() { let t = 1_700_000_000_000; return { now: () => t, add: (ms) => { t += ms; } }; }
const S = (video, extra = {}) => ({ player: true, href: 'https://x/player.html', msg: '', video, ...extra });
const V = (src, ct, o = {}) => ({ src, ct, dur: 30, paused: false, ended: false, rs: 4, err: 0, ...o });

function run(w, c, sample, ctx, ms, step = 15000) {
  const out = [];
  for (let e = 0; e < ms; e += step) { c.add(step); const r = w.observe(typeof sample === 'function' ? sample() : sample, ctx); if (r.action) out.push(r.action); }
  return out;
}

test('정상 재생은 조치하지 않는다 (같은 영상 반복·다음 영상 전환 포함)', () => {
  const c = clock(), w = new PlaybackWatchdog({ now: c.now });
  let ct = 0, i = 0;
  const acts = run(w, c, () => { ct += 15; if (ct > 30) { ct = 1; i++; } return S(V(`v${i % 2}.mp4`, ct)); }, { serverExpectsPlayback: true }, 10 * 60000);
  assert.deepEqual(acts, []);
});

test('영상 멈춤: nudge → reload → recreate → relaunch(1시간 1회) 단계적 복구', () => {
  const c = clock(), w = new PlaybackWatchdog({ now: c.now });
  w.observe(S(V('a.mp4', 5)), {});
  const acts = run(w, c, S(V('a.mp4', 5)), { serverExpectsPlayback: true }, 12 * 60000);
  const types = acts.map(a => a.type);
  assert.deepEqual(types.slice(0, 4), ['nudge', 'reload', 'recreate', 'relaunch']);
  assert.ok(!types.slice(4).includes('relaunch'), `relaunch 반복 금지: ${types}`);
  assert.equal(acts[0].problem, 'frozen');
});

test('정상으로 돌아오면 복구 단계를 초기화한다', () => {
  const c = clock(), w = new PlaybackWatchdog({ now: c.now });
  w.observe(S(V('a.mp4', 5)), {});
  const first = run(w, c, S(V('a.mp4', 5)), {}, 60000);
  assert.equal(first[0].type, 'nudge');
  let ct = 5;
  run(w, c, () => S(V('a.mp4', (ct += 15) % 30)), {}, 3 * 60000);
  const again = run(w, c, S(V('a.mp4', 7)), {}, 60000);
  assert.equal(again[0].type, 'nudge', '다시 1단계부터');
});

test('ended 이벤트 유실 감지 → ended 재전송부터 시작', () => {
  const c = clock(), w = new PlaybackWatchdog({ now: c.now });
  const acts = run(w, c, S(V('a.mp4', 30, { ended: true, paused: true })), {}, 45000);
  assert.equal(acts[0].type, 'nudge');
  assert.equal(acts[0].problem, 'ended_stuck');
});

test('서버가 일시정지/운영시간 외라고 하면 멈춰 있어도 조치하지 않는다', () => {
  const c = clock(), w = new PlaybackWatchdog({ now: c.now });
  assert.deepEqual(run(w, c, S(V('a.mp4', 3, { paused: true })), { serverExpectsPlayback: false }, 20 * 60000), []);
  assert.deepEqual(run(w, c, S(null, { msg: '운영시간이 아닙니다' }), { serverExpectsPlayback: true }, 20 * 60000), []);
  const acts = run(w, c, S(V('a.mp4', 3, { paused: true })), { serverExpectsPlayback: true }, 5 * 60000);
  assert.equal(acts[0]?.problem, 'paused_unexpected');
});

test('서버 판단을 모르면(null) 일시정지는 조치하지 않는다', () => {
  const c = clock(), w = new PlaybackWatchdog({ now: c.now });
  assert.deepEqual(run(w, c, S(V('a.mp4', 3, { paused: true })), { serverExpectsPlayback: null }, 20 * 60000), []);
});

test('렌더러 응답 없음(진단 실패 3회) → 바로 창 재생성', () => {
  const c = clock(), w = new PlaybackWatchdog({ now: c.now });
  const acts = run(w, c, null, {}, 60000);
  assert.equal(acts[0].type, 'recreate');
  assert.equal(acts[0].problem, 'renderer_unresponsive');
});

test('모니터가 빠진 동안(hidden)은 판정하지 않는다', () => {
  const c = clock(), w = new PlaybackWatchdog({ now: c.now });
  assert.deepEqual(run(w, c, S(V('a.mp4', 5)), { hidden: true }, 10 * 60000), []);
});

test('expectsPlayback / atVideoBoundary', () => {
  assert.equal(expectsPlayback({ room: { paused: true }, mode: 'default', playlist: [1] }), false);
  assert.equal(expectsPlayback({ room: {}, mode: 'closed', playlist: [1] }), false);
  assert.equal(expectsPlayback({ room: {}, mode: 'default', playlist: [1] }), true);
  assert.equal(expectsPlayback({ room: {}, mode: 'default', playlist: [] }), false);
  assert.equal(expectsPlayback(null), null);
  assert.equal(atVideoBoundary(S(V('a', 29.2))), true);
  assert.equal(atVideoBoundary(S(V('a', 10))), false);
  assert.equal(atVideoBoundary(null), true);
});

test('명시적 재생 상태(웹 플레이어): 운영시간 외·일시정지·콘텐츠 없음은 정상 대기, 긴급 영상 멈춤은 장애', () => {
  const { isEmergency } = require('../../src/lib/watchdog');
  const ps = (state, expects) => ({ state, expects, mode: '' });
  let c = clock(), w = new PlaybackWatchdog({ now: c.now });
  for (const st of ['idle_closed', 'paused', 'no_content']) {
    const acts = run(w, c, S(V('a.mp4', 3, { paused: true }), { ps: ps(st, false) }), { serverExpectsPlayback: true }, 10 * 60000);
    assert.deepEqual(acts, [], st);
  }
  c = clock(); w = new PlaybackWatchdog({ now: c.now });
  w.observe(S(V('e.mp4', 2), { ps: ps('emergency', true) }), { serverExpectsPlayback: false });
  const acts = run(w, c, S(V('e.mp4', 2), { ps: ps('emergency', true) }), { serverExpectsPlayback: false }, 60000);
  assert.equal(acts[0]?.problem, 'frozen', '긴급 영상은 서버 판단과 무관하게 송출 대상');
  assert.equal(isEmergency(S(V('e', 1), { ps: ps('emergency', true) }), null), true);
  assert.equal(atVideoBoundary(S(V('e', 29.9), { ps: ps('emergency', true) })), false, '긴급 영상 중에는 경계로 보지 않음');
});

test('명시적 상태: 전환 중(transition)은 잠깐이면 정상, 오래 지속되면 멈춤 / error 는 장애', () => {
  let c = clock(), w = new PlaybackWatchdog({ now: c.now });
  let acts = run(w, c, S(V('a.mp4', 1), { ps: { state: 'transition', expects: true } }), {}, 60000);
  assert.deepEqual(acts, []);
  acts = run(w, c, S(V('a.mp4', 1), { ps: { state: 'transition', expects: true } }), {}, 60000);
  assert.equal(acts[0]?.problem, 'frozen');
  c = clock(); w = new PlaybackWatchdog({ now: c.now });
  acts = run(w, c, S(V('a.mp4', 1), { ps: { state: 'error', expects: true } }), {}, 45000);
  assert.equal(acts[0]?.problem, 'media_error');
});
