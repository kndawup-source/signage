#!/usr/bin/env node
'use strict';
// 실제 Electron(Chromium) 실행 테스트. 화면이 있는 환경(리눅스는 xvfb-run)에서 실행:
//   xvfb-run -a npm run test:e2e        (특정 시나리오만: npm run test:e2e -- offline update)
// 웹 저장소의 실제 player.html/js, 서비스워커, Cache Storage, <video> 재생을 사용한다.
// 설치 프로그램(NSIS)·복구 에이전트의 실제 파일 교체는 여기서 흉내 낸다 — 해당 로직은 unit/agent-*.test.js 에서 검증.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { App, waitFor, sleep, tmpDir, writeConfig, makeMedia, WEB_ROOT, CURRENT_VERSION, cleanupApps } = require('./lib');
const M = require('../../src/lib/update-manifest');

const CUR = CURRENT_VERSION;
const [major, minor, patch] = CUR.split('.').map(Number);
const NEXT = `${major}.${minor}.${patch + 1}`; // test-only future version
const revisionMatch = /CLINIC_SIGNAGE_ASSET_REV\s*=\s*(\d+)/.exec(fs.readFileSync(path.join(WEB_ROOT, 'js/version.js'), 'utf8'));
assert.ok(revisionMatch, 'web asset revision must exist');
const ASSET_REV = Number(revisionMatch[1]);

const MEDIA = makeMedia(tmpDir('clinic-signage-e2e-media-'));
const results = [];
const only = process.argv.slice(2);
const scenarios = [];
const scenario = (name, fn) => scenarios.push({ name, fn });

async function offlineCacheInfo(app) {
  return app.exec(`(async()=>{const cache=await caches.open('clinic-signage-playlist-media-v1');const entries=await Promise.all((await cache.keys()).map(async r=>{const h=await cache.match(r);return {url:r.url,status:h?.status,length:Number(h?.headers.get('content-length')||0),partial:!!h?.headers.has('content-range')};}));const key=new URL(location.href).searchParams.get('key');let meta=null;try{meta=JSON.parse(localStorage.getItem('clinic-signage:offline-cache-meta:'+key)||'null');}catch(_){}return {entries,meta};})()`);
}
async function waitForOfflineCache(app) {
  let last=null;
  try {
    return await waitFor(async()=>{last=await offlineCacheInfo(app);return last.meta?.ready===true&&['a','b'].every(n=>last.entries.some(e=>e.url.endsWith('/'+n+'.mp4')&&e.status===200&&!e.partial&&e.length===fs.statSync(path.join(MEDIA,n+'.mp4')).size));},60000,'영상 오프라인 캐시');
  } catch(e) {
    const requests=await app.ctl('/requests',{match:'pub-test.r2.dev'}).catch(()=>null);
    e.message+=`\nCache diagnostics: ${JSON.stringify(last)}\nMedia requests: ${JSON.stringify(requests)}`;
    throw e;
  }
}
const playerState = (app) => app.exec(`(() => { const s = window.__CLINIC_SIGNAGE_PLAYER_STATE__; return s ? { state: s.state, expects: s.expects_playback, asset_rev: s.asset_rev } : null; })()`);
function appLog(app) { return app.logs.split('\n').filter(l => /^\[20/.test(l)).slice(-40).join('\n'); }
async function withApp(opts, fn) {
  const userData = opts.userData || tmpDir('csp-ud-');
  const markerDir = opts.markerDir || tmpDir('csp-mk-');
  if (!opts.keepConfig) writeConfig(userData, opts.config || {});
  const app = new App({ userData, mediaDir: MEDIA, markerDir, env: opts.env, playlist: opts.playlist, updaterTiming: opts.updaterTiming, mode: opts.mode, startOffline: opts.startOffline, breakPlayer: opts.breakPlayer });
  try { await app.ready(); return await fn(app, { userData, markerDir }); }
  catch (e) { e.message += `\n--- app log ---\n${appLog(app)}`; throw e; }
  finally { await app.quit(); }
}

// ---------------------------------------------------------------------------
scenario('online: 서비스워커 제어·영상 재생·오프라인 캐시·상태 보고·명시적 재생 상태·04시 정기 새로고침 후에도 서비스워커 유지', async () => {
  await withApp({}, async (app) => {
    const p = await app.playing(40000);
    assert.equal(p.sw, true, '서비스워커가 페이지를 제어');
    const ps = await waitFor(async () => { const x = await playerState(app); return x && x.state === 'playing' ? x : null; }, 20000, '명시적 재생 상태 playing');
    assert.equal(ps.expects, true);
    assert.equal(ps.asset_rev, ASSET_REV, '리소스 리비전 전달');
    await waitForOfflineCache(app);
    const rep = await waitFor(async () => (await app.ctl('/reports', { n: 1 }))[0], 20000, '상태 보고');
    assert.equal(rep.p_report.app_version, CUR);
    assert.equal(rep.p_key, '33333333-3333-4333-8333-333333333333');
    const before = (await app.ctl('/info')).lastLoadAt;
    await app.ctl('/call', { fn: 'triggerDaily' });
    await waitFor(async () => { const i = await app.ctl('/info'); return i.lastDailyReloadAt && i.lastLoadAt > before; }, 40000, '정기 새로고침 실행');
    const after = await app.playing(30000);
    assert.equal(after.sw, true, '정기 새로고침 후에도 서비스워커 제어 유지 (reloadIgnoringCache 미사용)');
  });
});

scenario('offline: 인터넷 끊김 중 재생 지속·정기 새로고침 연기·강제 새로고침해도 캐시로 재생·복구 시 재생목록 동기화', async () => {
  await withApp({}, async (app) => {
    await app.playing(40000);
    await waitForOfflineCache(app);
    await sleep(3000);
    await app.ctl('/offline', { on: true });
    await sleep(4000);
    const p1 = await app.playing(20000);
    assert.ok(/\/(a|b)\.mp4$/.test(p1.src), '끊김 중에도 캐시 영상 재생');
    await app.ctl('/call', { fn: 'triggerDaily' });
    await app.ctl('/call', { fn: 'loopTick' });
    const info = await app.ctl('/info');
    assert.equal(info.pendingSoftReload, null, '오프라인 → 정기 새로고침 연기');
    assert.ok(info.dailyDueAt > Date.now() + 50 * 60000, '1시간 뒤로 연기');
    const before = info.lastLoadAt;
    await app.ctl('/call', { fn: 'softReload', args: ['e2e-offline'] });
    await waitFor(async () => (await app.ctl('/info')).lastLoadAt > before, 20000, '오프라인 새로고침');
    const p2 = await app.playing(30000);
    assert.equal(p2.sw, true);
    assert.equal((await app.ctl('/info')).mode, 'player', '오프라인 안내 화면으로 빠지지 않음');
    await app.ctl('/playlist', { names: ['c'] });
    await app.ctl('/offline', { on: false });
    const p3 = await waitFor(async () => { const p = await app.probe(); return p && /\/c\.mp4$/.test(p.src) && p.ct > 0.3 ? p : null; }, 90000, '복구 후 새 재생목록(c) 재생');
    assert.ok(p3);
  });
});

scenario('state: 관리자 일시정지 → 명시적 상태 paused·재생 기대 없음 → 감시 장치가 장애로 보지 않음 → 해제 후 재생', async () => {
  await withApp({}, async (app) => {
    await app.playing(40000);
    await app.ctl('/room', { paused: true });
    await waitFor(async () => { const x = await playerState(app); return x && x.state === 'paused' && x.expects === false; }, 30000, '명시적 상태 paused');
    const startAction = (await app.ctl('/info')).lastActionAt;
    await sleep(25000); // pausedMs(8초)·noVideoMs(10초)보다 충분히 길게
    const info = await app.ctl('/info');
    assert.equal(info.lastActionAt, startAction, `일시정지 중 감시 장치 조치 없음 (lastAction=${info.lastAction})`);
    assert.equal(info.lastWatch?.playerState, 'paused');
    assert.equal(info.lastWatch?.problem ?? null, null);
    await app.ctl('/room', { paused: false });
    await app.playing(40000);
  });
});

scenario('selftest: 숨은 창에서 동봉 영상 디코딩 자가 시험 성공', async () => {
  await withApp({}, async (app) => {
    const ok = await app.ctl('/call', { fn: 'runSelfTest' });
    assert.equal(ok, true, `자가 시험 결과 ${JSON.stringify(await app.ctl('/call', { fn: 'selfTest' }))}`);
    const st = await app.ctl('/call', { fn: 'selfTest' });
    assert.equal(st.ok, true);
    assert.equal(st.running, false);
  });
});

scenario('watchdog: 렌더러 멈춤(무한 루프) → 창 재생성 → 재생 복구', async () => {
  await withApp({}, async (app) => {
    await app.playing(40000);
    app.exec('setTimeout(() => { for (;;) {} }, 200); true').catch(() => {});
    const info = await waitFor(async () => { const i = await app.ctl('/info'); return /renderer_unresponsive|unresponsive/.test(String(i.lastAction)) ? i : null; }, 90000, '감시 장치 조치');
    assert.match(String(info.lastAction), /recreate:renderer_unresponsive|unresponsive/);
    const p = await app.playing(40000);
    assert.equal(p.sw, true);
  });
});

scenario('watchdog: 디코더 멈춤(playbackRate=0, 재생 상태인데 시간 정지) → 단계적 복구 → 재생 복구', async () => {
  await withApp({}, async (app) => {
    await app.playing(40000);
    await app.exec(`(() => { for (const v of document.querySelectorAll('video')) { v.playbackRate = 0; v.defaultPlaybackRate = 0; } return true; })()`);
    const recovered = await waitFor(async () => {
      const i = await app.ctl('/info');
      const p = await app.probe().catch(() => null);
      return i.lastAction && /frozen|ended_stuck/.test(i.lastAction) && p && p.ct !== null ? { i, p } : null;
    }, 90000, '멈춤 감지·조치');
    const p = await app.playing(40000);
    results.push({ note: `디코더 멈춤 조치: ${recovered.i.lastAction}` });
    assert.ok(p.ct > 0);
  });
});

scenario('remote: 원격 새로고침 명령 수신 → running → done 결과 보고 → 서버 확인 후 재전송 안 함', async () => {
  await withApp({}, async (app) => {
    await app.playing(40000);
    const before = (await app.ctl('/info')).lastLoadAt;
    await app.ctl('/command', { id: 'cmd-e2e-1', type: 'reload' });
    await waitFor(async () => (await app.ctl('/info')).lastLoadAt > before, 30000, '원격 새로고침 실행');
    await waitFor(async () => (await app.ctl('/reports', { n: 20 })).some(r => r.p_report.command_result?.id === 'cmd-e2e-1' && r.p_report.command_result.status === 'done'), 30000, '완료 결과 보고');
    await sleep(500);
    const ackedAt = Date.now();
    const cmds = await app.ctl('/call', { fn: 'commands' });
    const rec = (cmds.items || cmds)['cmd-e2e-1'] || (Array.isArray(cmds.items) ? cmds.items.find(x => x.id === 'cmd-e2e-1') : null);
    assert.ok(rec, `commands.json 에 명령 기록: ${JSON.stringify(cmds).slice(0, 300)}`);
    await sleep(10000);
    const after = (await app.ctl('/reports', { n: 30 })).filter(r => r.at > ackedAt);
    assert.ok(after.length >= 1, '확인 이후에도 상태 보고는 계속');
    assert.equal(after.filter(r => r.p_report.command_result?.id === 'cmd-e2e-1').length, 0, '서버가 확인한 결과는 다시 보내지 않음');
    await app.playing(30000);
  });
});

scenario('remote: 같은 명령 ID 재전달(서버가 결과를 못 받은 상황) → 한 번만 실행·결과만 다시 보고 → 재시작해도 재실행 안 함', async () => {
  const userData = tmpDir('csp-ud-'), markerDir = tmpDir('csp-mk-');
  writeConfig(userData, {});
  await withApp({ userData, markerDir, keepConfig: true }, async (app) => {
    await app.playing(40000);
    let loads = 0, last = (await app.ctl('/info')).lastLoadAt;
    await app.ctl('/command', { id: 'cmd-dup-1', type: 'reload', redeliver: true });
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      const i = await app.ctl('/info');
      if (i.lastLoadAt > last) { loads++; last = i.lastLoadAt; }
      await sleep(500);
    }
    const info = await app.ctl('/info');
    assert.ok(info.command.delivered >= 3, `같은 명령이 여러 번 전달됨 (${info.command.delivered})`);
    assert.equal(loads, 1, `새로고침은 한 번만 실행 (실행 ${loads}회 / 전달 ${info.command.delivered}회)`);
    const reps = (await app.ctl('/reports', { n: 30 })).filter(r => r.p_report.command_result?.id === 'cmd-dup-1');
    assert.ok(reps.length >= 2, '기록된 결과를 다시 보고');
  });
  // 재시작 후 같은 명령이 또 와도 실행하지 않음 (영속 저장)
  await withApp({ userData, markerDir, keepConfig: true }, async (app) => {
    await app.playing(40000);
    const before = (await app.ctl('/info')).lastLoadAt;
    await app.ctl('/command', { id: 'cmd-dup-1', type: 'reload', redeliver: true });
    await waitFor(async () => (await app.ctl('/info')).command.delivered >= 2, 30000, '재시작 후 재전달');
    await sleep(3000);
    assert.equal((await app.ctl('/info')).lastLoadAt, before, '재시작 후에도 같은 명령 재실행 안 함');
  });
});

// ---- 프로그램 자동 업데이트 ----------------------------------------------------------
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const TEST_KEY_EPOCH = require('../../src/update-keys.json').min_key_epoch || 1;
const TEST_KEYS = { root_epoch: TEST_KEY_EPOCH, keys: [{ id: 'e2e', epoch: TEST_KEY_EPOCH, public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }] };
let seq = 100;
function updateFixture(version = NEXT, size = 2 * 1024 * 1024, extra = {}) {
  const dir = tmpDir('csp-dl-');
  const file = path.join(dir, `ClinicSignageSetup-${version}.exe`);
  fs.writeFileSync(file, Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(size - 2)]));
  const buf = fs.readFileSync(file);
  const payload = { product: 'clinic-signage-player', channel: 'stable', version, release_sequence: ++seq, key_epoch: TEST_KEY_EPOCH, min_key_epoch: TEST_KEY_EPOCH, rollout_percent: 100, expires_at: new Date(Date.now() + 86400000).toISOString(),
    files: { 'win32-x64': { url: `https://dl.test/${path.basename(file)}`, size: buf.length, sha512: crypto.createHash('sha512').update(buf).digest('base64') } }, ...extra };
  const sign = (p) => JSON.stringify(M.signManifest(p, privateKey.export({ type: 'pkcs8', format: 'pem' }), 'e2e'));
  const manifest = sign(payload);
  const bundled = require('../../src/update-keys.json');
  const trusted = M.selectTrustedKeys(bundled.keys, TEST_KEYS.keys, bundled.min_key_epoch || 1, 1, TEST_KEYS.root_epoch);
  M.verifyManifest(manifest, trusted, { minKeyEpoch: TEST_KEY_EPOCH });
  return { file, sha: payload.files['win32-x64'].sha512, payload, sign, manifest };
}
function prepUserData() {
  const userData = tmpDir('csp-ud-');
  writeConfig(userData, {});
  fs.writeFileSync(path.join(userData, 'trusted-keys.json'), JSON.stringify(TEST_KEYS));
  return userData;
}
const readMarker = (dir, n) => { try { return JSON.parse(fs.readFileSync(path.join(dir, `${n}.json`), 'utf8')); } catch (_) { return null; } };
const updState = (ud) => JSON.parse(fs.readFileSync(path.join(ud, 'update-state.json'), 'utf8'));
const setInstallerMode = (markerDir, mode) => fs.writeFileSync(path.join(markerDir, 'installer-mode'), mode);

async function startUpdate(app, fx) {
  await app.ctl('/manifest', { text: fx.manifest });
  await app.ctl('/dl', { file: fx.file, delayMs: 5 });
  await app.ctl('/command', { id: `upd-${Date.now()}`, type: 'update_now' });
}
async function runUntilApplied(app, fx, markerDir) {
  await startUpdate(app, fx);
  await waitFor(() => readMarker(markerDir, 'applied'), 90000, '업데이트 설치 시작');
  await Promise.race([app.exited, sleep(15000)]);
  assert.notEqual(app.exitCode, undefined, '설치 시작이 확인된 뒤 앱이 스스로 종료');
}
/** 설치가 끝났다고 가정한 상태를 직접 만든다 (설치 프로그램 실행 직후) */
function seedApplied(userData, markerDir, fx, from = CUR) {
  fs.writeFileSync(path.join(userData, 'update-state.json'), JSON.stringify({ phase: 'applying', target: NEXT, from, file: fx.file, sha512: fx.sha, size: fs.statSync(fx.file).size, firstCheckAt: true, nextCheckAt: Date.now() + 3600000 }));
  fs.writeFileSync(path.join(markerDir, 'disk.json'), JSON.stringify({ txn: { state: 'installed', target: NEXT }, rec: {}, manifests: {} }));
}

scenario('update: 서명 확인 → 다운로드 → sha512 일치 → 설치 직전 재검증 → 설치 시작 확인 후 종료 → 새 버전 실제 재생 확인 → 성공(이전 버전 72시간 보존)', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  const app = new App({ userData, mediaDir: MEDIA, markerDir });
  await app.ready();
  await app.playing(40000);
  await runUntilApplied(app, fx, markerDir);
  assert.equal(readMarker(markerDir, 'applied').sha, fx.sha, '설치에 넘긴 파일 = 서명된 매니페스트의 파일');
  assert.equal(updState(userData).phase, 'applying');
  assert.ok(updState(userData).maxSequence >= fx.payload.release_sequence, 'release_sequence 기억');
  await withApp({ userData, markerDir, keepConfig: true, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT } }, async (v2) => {
    await v2.playing(40000);
    await waitFor(async () => (await v2.ctl('/info')).update?.phase === 'succeeded', 40000, '새 버전 검증 성공');
    const s = updState(userData);
    assert.equal(s.verifiedBy, 'playback', '실제 재생으로 검증');
    assert.equal(s.localOnly, false);
    assert.ok(s.prevKeepUntil - Date.now() > 71 * 3600000, '이전 버전 72시간 보존');
    assert.equal(readMarker(markerDir, 'cleaned'), null, '성공 직후 이전 버전을 지우지 않음');
    await waitFor(() => readMarker(markerDir, 'recorded'), 10000, '새 버전 설치 기록');
    const rep = await waitFor(async () => (await v2.ctl('/reports', { n: 20 })).find(r => r.p_report.update?.phase === 'succeeded'), 30000, '성공 보고');
    assert.equal(rep.p_report.app_version, NEXT);
  });
});

scenario('update: 오류 화면(재생 안 됨) 상태로는 성공 처리하지 않음 → 제한 시간 뒤 이전 버전 복구', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  seedApplied(userData, markerDir, fx);
  const v = new App({ userData, mediaDir: MEDIA, markerDir, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT }, breakPlayer: true });
  try {
    await v.ready();
    assert.equal((await v.ctl('/info')).update.phase, 'verifying');
    await waitFor(() => readMarker(markerDir, 'rolled'), 90000, '검증 실패 → 복구');
    const s = updState(userData);
    assert.equal(s.phase, 'rolling_back');
    assert.match(String(s.error), /verify_no_playback/);
    assert.notEqual(s.phase, 'succeeded');
  } catch (e) { e.message += `\n--- app log ---\n${appLog(v)}`; throw e; }
  finally { await v.quit(); }
});

scenario('update: 진료 종료(재생 기대 없음) 화면 + 로컬 디코딩 자가 시험 성공 → 검증 성공', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  seedApplied(userData, markerDir, fx);
  await withApp({ userData, markerDir, keepConfig: true, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT }, mode: 'closed' }, async (v) => {
    await waitFor(async () => { const x = await playerState(v); return x && x.state === 'idle_closed' && x.expects === false; }, 40000, '명시적 상태 idle_closed');
    await waitFor(async () => (await v.ctl('/info')).update?.phase === 'succeeded', 60000, '검증 성공');
    const s = updState(userData);
    assert.equal(s.verifiedBy, 'idle_screen_and_local_decode');
    assert.equal(readMarker(markerDir, 'rolled'), null);
  });
});

scenario('update: 다운로드 중 강제 종료 → 재시작 후 이어받기(Range) → 무결성 확인 후 설치', async () => {
  const fx = updateFixture(NEXT, 3 * 1024 * 1024);
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  let app = new App({ userData, mediaDir: MEDIA, markerDir });
  await app.ready();
  await app.ctl('/manifest', { text: fx.manifest });
  await app.ctl('/dl', { file: fx.file, delayMs: 40 });
  const updDir = path.join(userData, 'updates');
  await waitFor(() => { try { const f = fs.readdirSync(updDir).find(n => n.endsWith('.part')); return f && fs.statSync(path.join(updDir, f)).size > 512 * 1024; } catch (_) { return false; } }, 60000, '다운로드 진행');
  await app.kill();
  const partSize = fs.statSync(path.join(updDir, fs.readdirSync(updDir).find(n => n.endsWith('.part')))).size;
  app = new App({ userData, mediaDir: MEDIA, markerDir });
  try {
    await app.ready();
    await app.ctl('/manifest', { text: fx.manifest });
    await app.ctl('/dl', { file: fx.file, delayMs: 0 });
    await waitFor(async () => (await app.ctl('/info')).update?.phase === 'ready' || readMarker(markerDir, 'applied'), 60000, '이어받기 완료');
    const reqs = await app.ctl('/requests', { match: 'dl.test' });
    const ranged = reqs.find(r => r.range);
    assert.ok(ranged, '이어받기 요청에 Range 헤더');
    assert.ok(Number(/bytes=(\d+)-/.exec(ranged.range)[1]) >= partSize - 64 * 1024, `이어받기 시작 위치 ${ranged.range} / 받은 크기 ${partSize}`);
    await app.ctl('/command', { id: 'u2', type: 'update_now' });
    await waitFor(() => readMarker(markerDir, 'applied'), 60000, '설치 시작');
    assert.equal(readMarker(markerDir, 'applied').sha, fx.sha);
  } finally { await app.quit(); }
});

scenario('update: 다운로드 중 네트워크 오류(스트림 끊김) → 실패 기록·계속 재생 → 연결 후 이어받아 완료', async () => {
  const fx = updateFixture(NEXT, 3 * 1024 * 1024);
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  setInstallerMode(markerDir, 'never_start'); // 설치는 여기서 보지 않는다
  await withApp({ userData, markerDir, keepConfig: true, updaterTiming: { maxApplyAttempts: 100, applyRetryMs: 600000 } }, async (app) => {
    await app.playing(40000);
    await app.ctl('/manifest', { text: fx.manifest });
    await app.ctl('/dl', { file: fx.file, delayMs: 40 });
    void app.ctl('/call', { fn: 'updaterTick', args: [true] }).catch(() => {}); // 다운로드가 끝날 때까지 기다리지 않는다
    const updDir = path.join(userData, 'updates'); const dbg = [];
    await waitFor(async () => { try { const f = fs.readdirSync(updDir).find(n => n.endsWith('.part')); if (f && fs.statSync(path.join(updDir, f)).size > 256 * 1024) return true; } catch (_) {} dbg.push(JSON.stringify((await app.ctl('/info')).update).slice(0, 200)); return false; }, 60000, '다운로드 진행').catch(e => { e.message += '\n' + dbg.slice(-3).join('\n'); throw e; });
    await app.ctl('/offline', { on: true });
    const f = await waitFor(async () => { const u = (await app.ctl('/info')).update; return u?.phase === 'failed' ? u : null; }, 60000, '다운로드 실패 기록');
    assert.match(String(f.error), /download_(interrupted|network)/);
    const p = await app.playing(30000);
    assert.ok(p.src, '업데이트 실패와 무관하게 재생 지속');
    await app.ctl('/offline', { on: false });
    await app.ctl('/dl', { file: fx.file, delayMs: 0 });
    await waitFor(async () => ['ready', 'applying'].includes((await app.ctl('/info')).update?.phase), 90000, '재시도 후 다운로드 완료');
    assert.ok((await app.ctl('/requests', { match: 'dl.test' })).some(r => r.range), '이어받기');
  });
});

scenario('update: 설치 프로그램이 시작되지 않음/이미 실행 중 → 기존 플레이어 종료하지 않고 재시도 → 정상 시작되면 그때 종료', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  setInstallerMode(markerDir, 'never_start');
  const app = new App({ userData, mediaDir: MEDIA, markerDir, updaterTiming: { applyRetryMs: 4000, maxApplyAttempts: 5 } });
  try {
    await app.ready();
    await app.playing(40000);
    await startUpdate(app, fx);
    const r1 = await waitFor(async () => { const u = (await app.ctl('/info')).update; return u?.phase === 'ready' && u.error === 'installer_start_timeout' ? u : null; }, 90000, '시작 실패 → ready 로 복귀');
    assert.ok(r1);
    assert.equal(app.exitCode, undefined, '설치 시작 실패 시 플레이어 종료 안 함');
    await app.playing(20000);
    setInstallerMode(markerDir, 'busy');
    await waitFor(async () => (await app.ctl('/info')).update?.error === 'installer_busy', 30000, '설치 프로그램 동시 실행 감지');
    assert.equal(app.exitCode, undefined, '동시 실행 시 플레이어 종료 안 함');
    assert.equal(readMarker(markerDir, 'applied'), null);
    setInstallerMode(markerDir, 'ok');
    await waitFor(() => readMarker(markerDir, 'applied'), 60000, '정상 시작');
    await Promise.race([app.exited, sleep(15000)]);
    assert.notEqual(app.exitCode, undefined, '시작 확인 후 종료');
  } catch (e) { e.message += `\n--- app log ---\n${appLog(app)}`; throw e; }
  finally { await app.quit(); }
});

scenario('update: 보안 프로그램이 설치 파일 차단 → 실패 기록·재생 지속', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  setInstallerMode(markerDir, 'blocked');
  await withApp({ userData, markerDir, keepConfig: true }, async (app) => {
    await app.playing(40000);
    await startUpdate(app, fx);
    const u = await waitFor(async () => { const x = (await app.ctl('/info')).update; return x?.phase === 'failed' ? x : null; }, 90000, '차단 실패 기록');
    assert.match(String(u.error), /blocked/);
    await app.playing(20000);
  });
});

scenario('update: 설치 직전 재검증 — 다운로드 후 철회된 버전은 설치하지 않음', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  setInstallerMode(markerDir, 'ok');
  await withApp({ userData, markerDir, keepConfig: true, updaterTiming: { boundaryWaitMs: 600000 } }, async (app) => {
    await app.ctl('/manifest', { text: fx.manifest });
    await app.ctl('/dl', { file: fx.file, delayMs: 0 });
    await app.ctl('/call', { fn: 'updaterTick', args: [true] }).catch(() => {});
    await waitFor(async () => (await app.ctl('/info')).update?.phase === 'ready', 60000, '다운로드 완료(설치 대기)');
    // 같은 버전을 철회한 새 매니페스트 (더 높은 release_sequence)
    const revoked = { ...fx.payload, release_sequence: ++seq, revoked_versions: [NEXT] };
    await app.ctl('/manifest', { text: fx.sign(revoked) });
    await app.ctl('/command', { id: 'u-revoke', type: 'update_now' });
    await waitFor(async () => { const u = (await app.ctl('/info')).update; return u?.phase !== 'ready' && /cancelled:revoked/.test(String(u?.error)); }, 30000, '재검증으로 설치 취소');
    await sleep(3000);
    assert.equal(readMarker(markerDir, 'applied'), null, '철회된 버전은 설치하지 않음');
  });
});

scenario('update: 예전 서명 매니페스트 재전송(release_sequence 역행) 거부', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  await withApp({ userData, markerDir, keepConfig: true }, async (app) => {
    const newer = updateFixture(CUR, 1024 * 1024); // 현재 버전과 같은 = 업데이트 없음, 그러나 sequence 는 더 높음
    await app.ctl('/manifest', { text: newer.manifest });
    await app.ctl('/call', { fn: 'updaterTick', args: [true] }).catch(() => {});
    await waitFor(() => (updState(userData).maxSequence || 0) >= newer.payload.release_sequence, 30000, '최신 sequence 기억');
    const old = { ...fx.payload, release_sequence: 1 };
    await app.ctl('/manifest', { text: fx.sign(old) });
    await app.ctl('/dl', { file: fx.file, delayMs: 0 });
    await app.ctl('/call', { fn: 'updaterTick', args: [true] }).catch(() => {});
    const u = await waitFor(async () => { const x = (await app.ctl('/info')).update; return x?.phase === 'failed' ? x : null; }, 30000, '리플레이 거부');
    assert.match(String(u.error), /replay|sequence/);
    assert.equal((await app.ctl('/requests', { match: 'dl.test' })).length, 0, '다운로드하지 않음');
  });
});

scenario('update: 새 버전이 반복해서 비정상 종료 → 이전 버전 무결성 확인 → 복구 → 같은 버전 차단', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  const app = new App({ userData, mediaDir: MEDIA, markerDir });
  await app.ready();
  await runUntilApplied(app, fx, markerDir);
  for (let i = 0; i < 3; i++) {
    const v = new App({ userData, mediaDir: MEDIA, markerDir, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT } });
    await v.ready();
    await v.kill();
  }
  const last = new App({ userData, mediaDir: MEDIA, markerDir, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT } });
  await Promise.race([last.exited, sleep(20000)]);
  if (last.exitCode === undefined) await last.kill();
  assert.ok(readMarker(markerDir, 'rolled'), '복구 실행');
  assert.equal(updState(userData).phase, 'rolling_back');
  assert.equal(updState(userData).rollbackVerified, true, '복구 전 이전 버전 무결성 확인');
  await withApp({ userData, markerDir, keepConfig: true, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: CUR } }, async (old) => {
    const info = await old.ctl('/info');
    assert.equal(info.update.phase, 'rolled_back');
    await old.ctl('/manifest', { text: fx.manifest });
    await old.ctl('/call', { fn: 'updaterTick', args: [true] });
    const s = updState(userData);
    assert.ok(Number(s.blocked[NEXT]) > Date.now() + 6 * 86400000, '7일 차단');
    await old.playing(40000);
  });
});

scenario('update: 이전 버전이 손상된 경우 복구를 시도하지 않음(현재 버전 유지·실패 보고)', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  seedApplied(userData, markerDir, fx);
  setInstallerMode(markerDir, 'prev_damaged');
  for (let i = 0; i < 3; i++) {
    const v = new App({ userData, mediaDir: MEDIA, markerDir, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT } });
    await v.ready();
    await v.kill();
  }
  await withApp({ userData, markerDir, keepConfig: true, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT } }, async (v) => {
    const u = await waitFor(async () => { const x = (await v.ctl('/info')).update; return x?.phase === 'failed' ? x : null; }, 30000, '복구 불가 기록');
    assert.match(String(u.error), /rollback_unavailable:previous_damaged/);
    assert.equal(readMarker(markerDir, 'rolled'), null, '손상된 이전 버전으로 되돌리지 않음');
    await v.playing(40000);
  });
});

scenario('update: 인터넷 끊김 동안에는 복구하지 않음 → 연결 후에도 새 버전이 송출 못 하면 제한 시간 뒤 이전 버전 복구', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  seedApplied(userData, markerDir, fx);
  const v = new App({ userData, mediaDir: MEDIA, markerDir, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT }, startOffline: true, breakPlayer: true });
  try {
    await v.ready();
    assert.equal((await v.ctl('/info')).update.phase, 'verifying');
    await sleep(45000); // 검증 제한 시간(30초)보다 길게 오프라인
    assert.equal(readMarker(markerDir, 'rolled'), null, '오프라인 중에는 복구하지 않음');
    assert.equal((await v.ctl('/info')).update.phase, 'verifying');
    await v.ctl('/offline', { on: false });
    await waitFor(() => readMarker(markerDir, 'rolled'), 90000, '검증 실패 → 복구');
    assert.equal(updState(userData).phase, 'rolling_back');
  } catch (e) { e.message += `\n--- app log ---\n${appLog(v)}`; throw e; }
  finally { await v.quit(); }
});

scenario('update: 오프라인 연장 최대 기한 도달 → 로컬 디코딩 자가 시험 성공 시 local_only 성공(서버 검증과 구분)', async () => {
  const fx = updateFixture();
  const userData = prepUserData(), markerDir = tmpDir('csp-mk-');
  seedApplied(userData, markerDir, fx);
  await withApp({ userData, markerDir, keepConfig: true, env: { CLINIC_SIGNAGE_E2E_APP_VERSION: NEXT }, startOffline: true, updaterTiming: { verifyOfflineMaxMs: 25000 } }, async (v) => {
    await waitFor(async () => (await v.ctl('/info')).update?.local_only === true, 70000, '최대 기한 후 제한적 검증');
    const s = updState(userData);
    assert.equal(s.localOnly, true, 'local_only 로 표시');
    assert.equal(s.verifiedBy, 'offline_limit_local_decode');
    assert.equal(s.phase,'verifying');
    assert.equal(readMarker(markerDir, 'rolled'), null);
  });
});

// ---------------------------------------------------------------------------
(async () => {
  let failed = 0;
  for (const s of scenarios) {
    if (only.length && !only.some(o => s.name.startsWith(o))) continue;
    const t = Date.now();
    try { await s.fn(); console.log(`PASS  ${s.name}  (${Math.round((Date.now() - t) / 1000)}s)`); }
    catch (e) { failed++; console.log(`FAIL  ${s.name}\n      ${String(e.stack || e).split('\n').join('\n      ')}`); }
    finally { await cleanupApps(); }
  }
  for (const r of results) if (r.note) console.log(`NOTE  ${r.note}`);
  console.log(failed ? `\n${failed}개 실패` : '\n전체 통과');
  fs.rmSync(MEDIA,{recursive:true,force:true});
  process.exit(failed ? 1 : 0);
})();
