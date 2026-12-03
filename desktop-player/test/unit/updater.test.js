'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Updater } = require('../../src/lib/updater');
const { createJsonStore } = require('../../src/lib/store');
const M = require('../../src/lib/update-manifest');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' });
const KEYS = [{ id: 'test', epoch: 1, public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() }];
const other = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
const BIN = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(300 * 1024)]);
const SHA = crypto.createHash('sha512').update(BIN).digest('base64');
const FILE_URL = 'https://dl.example.com/ClinicSignageSetup-1.2.4.exe';
const H = 3600 * 1000;

function payload(over = {}) {
  return { product: 'clinic-signage-player', channel: 'stable', version: '1.2.4', rollout_percent: 100, release_sequence: 10, key_epoch: 1,
    expires_at: new Date(Date.now() + 30 * 86400000).toISOString(), files: { 'win32-x64': { url: FILE_URL, size: BIN.length, sha512: SHA } }, ...over };
}
const signed = (p = payload(), key = PRIV, id = 'test') => JSON.stringify(M.signManifest(p, key, id));

function server({ manifest = signed(), body = BIN, failAt = null } = {}) {
  const calls = []; let failed = false; let offline = false;
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, range: opts.headers?.Range });
    if (offline) throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    if (url.includes('manifest')) return new Response(typeof manifest === 'function' ? manifest() : manifest, { status: 200 });
    let start = 0, status = 200; const headers = {};
    if (opts.headers?.Range) { start = Number(/bytes=(\d+)-/.exec(opts.headers.Range)[1]); status = 206; headers['content-range'] = `bytes ${start}-${body.length - 1}/${body.length}`; }
    const slice = body.subarray(start); const cut = !failed && failAt !== null ? Math.max(0, failAt - start) : null; let pos = 0;
    return new Response(new ReadableStream({ pull(c) {
      if (cut !== null && pos >= cut) { failed = true; c.error(Object.assign(new Error('reset'), { code: 'ECONNRESET' })); return; }
      if (pos >= slice.length) { c.close(); return; }
      c.enqueue(slice.subarray(pos, pos + 65536)); pos += 65536; } }), { status, headers });
  };
  return { fetchImpl, calls, setOffline: (v) => { offline = v; } };
}

function disk() { return { txn: {}, rec: {}, manifests: {} }; }
function fakeInstaller(D, o = {}) {
  const calls = [];
  return {
    calls,
    supported: () => (o.unsupported ? { ok: false, reason: o.unsupported } : { ok: true }),
    freeBytes: () => o.free ?? 50e9,
    async prepare(file) { calls.push(['prepare']); return { kind: 'fake' }; },
    async launchApply() { calls.push(['apply']); const e = o.applyErrors?.shift(); if (e) throw new Error(e); },
    async canRollback(to) { calls.push(['canRollback', to]); return o.rollbackCheck || { ok: true, verified: true }; },
    async launchRollback() { calls.push(['rollback']); },
    async cleanupPrevious() { calls.push(['cleanup']); },
    async recordInstalled(v) { D.manifests[v] = true; calls.push(['record', v]); },
    loadManifest: (v) => D.manifests[v] || null,
    refreshIntegrity() { calls.push(['integrity']); },
    readTxn: () => D.txn, writeTxn: (t) => { D.txn = t; }, readRecovery: () => D.rec
  };
}
function make({ version = '1.2.3', srv = server(), D = disk(), inst, dir, now, options = {}, policy = null, site = null } = {}) {
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'upd-'));
  inst = inst || fakeInstaller(D);
  const store = createJsonStore(path.join(dir, 'update-state.json'), () => ({ phase: 'idle' }));
  const u = new Updater({
    dir: path.join(dir, 'updates'), store, appVersion: version, platform: 'win32', arch: 'x64', deviceId: () => 'device-aaaaaaaaaaaaaaaa',
    manifestUrl: () => 'https://s.example.com/desktop-update/manifest.json', trustedKeys: () => KEYS, fetchImpl: srv.fetchImpl,
    installer: inst, now, policy: () => policy, siteId: () => site, options: { maxBytesPerSec: 1e12, ...options }
  });
  return { u, dir, D, inst, srv };
}
const go = { online: true, forceCheck: true, roomIdle: true, atBoundary: true };
async function installed(opts = {}) {
  const a = make(opts);
  a.u.onStartup({});
  assert.equal(await a.u.tick(go), 'apply_started');
  return a;
}
function clock(start = Date.now()) { let t = start; const c = () => t; c.add = (ms) => { t += ms; }; return c; }

test('manifest: 재전송(release_sequence)·키 세대(key_epoch)·중지·철회·병원 단계 배포', () => {
  assert.equal(M.verifyManifest(signed(), KEYS, { minSequence: 10 }).version, '1.2.4');
  assert.throws(() => M.verifyManifest(signed(), KEYS, { minSequence: 11 }), /manifest_replay/);
  assert.throws(() => M.verifyManifest(signed(), KEYS, { minKeyEpoch: 2 }), /manifest_key_retired/);
  assert.throws(() => M.verifyManifest(signed(payload({ key_epoch: 2 })), KEYS), /key_epoch_mismatch/);
  assert.throws(() => M.verifyManifest(signed(payload(), other), KEYS), /signature/);
  assert.throws(() => M.verifyManifest(signed(payload({ revoked_versions: ['x'] })), KEYS), /revoked_invalid/);
  assert.throws(() => M.verifyManifest(signed(payload({ halt: 'yes' })), KEYS), /halt_invalid/);
});

test('재전송 방지: 더 높은 순번을 본 뒤에는 예전 서명 매니페스트를 거부', async () => {
  let cur = signed(payload({ release_sequence: 20, rollout_percent: 0 }));
  const { u } = make({ srv: server({ manifest: () => cur }) });
  u.onStartup({});
  await u.tick(go);
  assert.equal(u.state().maxSequence, 20);
  cur = signed(payload({ release_sequence: 10 }));  // 예전(배포 비율 100%) 매니페스트 재전송
  await u.tick(go);
  assert.match(u.state().error, /manifest_replay/);
});

test('성공: 실제 영상 재생 2분 → 성공, 이전 버전 72시간 보존 후 정리', async () => {
  const { dir, D, inst } = await installed();
  const c = clock();
  const v = make({ version: '1.2.4', dir, D, inst, now: c }).u;
  assert.equal(v.onStartup({ 'post-update': true }), 'verifying');
  const sig = { online: true, expects: true, playing: true, selfTestOk: null };
  assert.equal(v.verifyTick(sig), null);
  c.add(60000); assert.equal(v.verifyTick(sig), null);
  c.add(65000); assert.equal(v.verifyTick(sig), 'succeeded');
  assert.equal(v.state().verifiedBy, 'playback');
  await new Promise(r => setTimeout(r, 30));
  assert.ok(inst.calls.some(x => x[0] === 'record' && x[1] === '1.2.4'), '정상 버전 파일 기록');
  c.add(71 * H); await v.maintenance();
  assert.ok(!inst.calls.some(x => x[0] === 'cleanup'), '72시간 전에는 보존');
  c.add(2 * H); await v.maintenance();
  assert.ok(inst.calls.some(x => x[0] === 'cleanup'), '72시간 후 정리');
  assert.equal(v.state().prevCleaned, true);
});

test('오류 화면(서버는 송출 중인데 재생 안 됨)은 성공으로 보지 않고 기한 후 복구', async () => {
  const { dir, D, inst } = await installed();
  const c = clock();
  const v = make({ version: '1.2.4', dir, D, inst, now: c }).u;
  v.onStartup({});
  const sig = { online: true, expects: true, playing: false, idleOk: true, selfTestOk: true };
  for (let i = 0; i < 14; i++) { c.add(60000); assert.equal(v.verifyTick(sig), null); }
  c.add(2 * 60000);
  assert.equal(v.verifyTick(sig), 'rollback');
  assert.equal(await v.startRollback('verify_no_playback'), true);
  assert.equal(v.state().phase, 'rolling_back');
  assert.ok(inst.calls.some(x => x[0] === 'canRollback' && x[1] === '1.2.3'), '되돌릴 버전 무결성 확인');
});

test('송출하지 않는 시간(운영시간 외): 화면 정상 + 로컬 디코딩 자가 시험 성공일 때만 성공', async () => {
  const { dir, D, inst } = await installed();
  let c = clock();
  let v = make({ version: '1.2.4', dir, D, inst, now: c }).u;
  v.onStartup({});
  c.add(3 * 60000);
  assert.equal(v.verifyTick({ online: true, expects: false, idleOk: true, selfTestOk: false }), null, '자가 시험 실패 → 성공 아님');
  c.add(13 * 60000);
  assert.equal(v.verifyTick({ online: true, expects: false, idleOk: true, selfTestOk: false }), 'rollback');
  // 같은 상황에서 자가 시험 성공
  const b = await installed();
  c = clock();
  v = make({ version: '1.2.4', dir: b.dir, D: b.D, inst: b.inst, now: c }).u;
  v.onStartup({});
  c.add(3 * 60000);
  assert.equal(v.verifyTick({ online: true, expects: false, idleOk: true, selfTestOk: true }), 'succeeded');
  assert.equal(v.state().verifiedBy, 'idle_screen_and_local_decode');
});

test('연결 코드 화면(미연결 PC): 화면 정상 + 자가 시험 성공', async () => {
  const { dir, D, inst } = await installed();
  const c = clock();
  const v = make({ version: '1.2.4', dir, D, inst, now: c }).u;
  v.onStartup({});
  c.add(3 * 60000);
  assert.equal(v.verifyTick({ online: true, expects: false, pairingOk: true, selfTestOk: true }), 'succeeded');
});

test('오프라인: 검증 기한 연장은 최대 24시간 — 이후 자가 시험 성공이면 "로컬 확인"으로만 성공, 실패면 복구', async () => {
  for (const [selfTestOk, expect] of [[true, 'local_only'], [false, 'rollback']]) {
    const { dir, D, inst } = await installed();
    const c = clock();
    const v = make({ version: '1.2.4', dir, D, inst, now: c }).u;
    v.onStartup({});
    const sig = { online: false, expects: null, playing: false, selfTestOk };
    let r = null;
    for (let i = 0; i < 23 * 6; i++) { c.add(10 * 60000); r = v.verifyTick(sig); assert.equal(r, null, `오프라인 ${i}`); }
    c.add(2 * H);
    r = v.verifyTick(sig);
    assert.equal(r, expect);
    if (expect === 'local_only') { assert.equal(v.state().phase, 'verifying'); assert.equal(v.state().localOnly, true); assert.equal(v.publicState().local_only, true); await v.maintenance(); assert.ok(!inst.calls.some(x=>x[0]==='cleanup')); c.add(1000); assert.equal(v.verifyTick({online:true,expects:true,playing:true}),null); c.add(130000); assert.equal(v.verifyTick({online:true,expects:true,playing:true}),'succeeded'); assert.equal(v.state().localOnly,false); }
  }
});

test('오프라인이어도 캐시 영상이 실제 재생되면 정상 성공', async () => {
  const { dir, D, inst } = await installed();
  const c = clock();
  const v = make({ version: '1.2.4', dir, D, inst, now: c }).u;
  v.onStartup({});
  v.verifyTick({ online: false, expects: null, playing: true });
  c.add(2.5 * 60000);
  assert.equal(v.verifyTick({ online: false, expects: null, playing: true }), 'succeeded');
});

test('설치 직전 재검증: 철회·중지·파일 변경이면 취소, 서버 연결 안 되면 보류(실패 아님)', async () => {
  for (const [change, expectPhase, expectErr] of [
    [payload({ release_sequence: 11, revoked_versions: ['1.2.4'] }), 'idle', /revoked/],
    [payload({ release_sequence: 11, halt: true }), 'held', /halted/],
    [payload({ release_sequence: 11, files: { 'win32-x64': { url: FILE_URL, size: BIN.length, sha512: crypto.createHash('sha512').update('x').digest('base64') } } }), 'idle', /file_changed_in_manifest/],
    [payload({ release_sequence: 11, rollout_percent: 0 }), 'idle', /rollout/]
  ]) {
    let cur = signed();
    const { u, inst } = make({ srv: server({ manifest: () => cur }) });
    u.onStartup({});
    await u.tick({ online: true, forceCheck: true, roomIdle: false });
    assert.equal(u.state().phase, 'ready');
    const file = u.state().file;
    cur = signed(change);
    assert.equal(await u.tick({ online: true, roomIdle: true, atBoundary: true }), null);
    assert.equal(u.state().phase, expectPhase);
    assert.match(u.state().error, expectErr);
    assert.ok(!inst.calls.some(x => x[0] === 'apply'));
    assert.equal(fs.existsSync(file), false, '받은 파일 삭제');
  }
  const srv = server();
  const { u, inst } = make({ srv });
  u.onStartup({});
  await u.tick({ online: true, forceCheck: true, roomIdle: false });
  srv.setOffline(true);
  assert.equal(await u.tick({ online: true, roomIdle: true, atBoundary: true }), null);
  assert.equal(u.state().phase, 'ready', '보류');
  assert.equal(u.state().error, null);
  srv.setOffline(false);
  u.d.store.update(s => ({ ...s, nextApplyAt: 0 }));
  assert.equal(await u.tick({ online: true, roomIdle: true, atBoundary: true }), 'apply_started');
  assert.ok(inst.calls.some(x => x[0] === 'apply'));
});

test('병원 정책: 업데이트 중지(hold)·최고 허용 버전, 매니페스트의 병원 단계 배포 목록', async () => {
  let r = make({ policy: { hold: true } });
  r.u.onStartup({}); await r.u.tick(go);
  assert.equal(r.u.state().phase, 'held');
  assert.ok(!r.srv.calls.some(c => c.url === FILE_URL));
  r = make({ policy: { hold: false, max_version: '1.2.3' } });
  r.u.onStartup({}); await r.u.tick(go);
  assert.match(r.u.state().error, /policy_max_version/);
  r = make({ srv: server({ manifest: signed(payload({ site_allowlist: ['11111111-1111-4111-8111-111111111111'] })) }), site: '22222222-2222-4222-8222-222222222222' });
  r.u.onStartup({}); await r.u.tick(go);
  assert.equal(r.u.state().phase, 'idle');
  r = make({ srv: server({ manifest: signed(payload({ site_allowlist: ['11111111-1111-4111-8111-111111111111'] })) }), site: '11111111-1111-4111-8111-111111111111' });
  r.u.onStartup({}); assert.equal(await r.u.tick(go), 'apply_started');
});

test('설치 프로그램 실행 실패: 다른 설치 진행 중이면 나중에 재시도, 반복 실패·백신 차단은 실패 기록', async () => {
  const D = disk();
  const inst = fakeInstaller(D, { applyErrors: ['installer_busy', 'installer_busy', 'installer_busy'] });
  const c = clock();
  const { u } = make({ D, inst, now: c });
  u.onStartup({});
  assert.equal(await u.tick(go), null);
  assert.equal(u.state().phase, 'ready');
  assert.equal(u.state().applyAttempts, 1);
  c.add(11 * 60000); await u.tick(go);
  assert.equal(u.state().applyAttempts, 2);
  c.add(11 * 60000); await u.tick(go);
  assert.equal(u.state().phase, 'failed');
  assert.match(u.state().error, /apply_launch_failed:installer_busy/);
  const b = make({ inst: fakeInstaller(disk(), { applyErrors: ['installer_blocked_by_security_software'] }) });
  b.u.onStartup({}); await b.u.tick(go);
  assert.match(b.u.state().error, /installer_blocked_by_security_software/);
  assert.ok(b.u.blocked('1.2.4'));
});

test('시작 시 설치 결과: 설치 프로그램 실패·전원 차단 후 에이전트 복원을 구분해 기록', async () => {
  let a = await installed();
  a.D.txn = { state: 'failed', result: 'swap_current_locked' };
  let v = make({ version: '1.2.3', dir: a.dir, D: a.D, inst: a.inst }).u;
  v.onStartup({ 'update-failed': 'swap_current_locked' });
  assert.match(v.state().error, /install_failed:swap_current_locked/);
  a = await installed();
  a.D.txn = { state: 'recovered', recovered_from: 'swap_old', recovered_result: 'restored_previous' };
  a.D.rec = { result: 'restored_previous', at: String(Date.now()), txn_before: 'swap_old' };
  v = make({ version: '1.2.3', dir: a.dir, D: a.D, inst: a.inst }).u;
  v.onStartup({});
  assert.match(v.state().error, /install_interrupted:swap_old:restored_previous/);
  assert.equal(v.publicState().agent_recovery.result, 'restored_previous');
  assert.ok(v.blocked('1.2.4'));
});

test('복구 전 이전 버전 무결성 확인 실패 → 되돌리지 않고 실패 기록', async () => {
  const D = disk();
  const inst = fakeInstaller(D, { rollbackCheck: { ok: false, reason: 'previous_damaged' } });
  const a = await installed({ D, inst });
  const v = make({ version: '1.2.4', dir: a.dir, D, inst }).u;
  v.onStartup({});
  assert.equal(await v.startRollback('verify_no_playback'), false);
  assert.match(v.state().error, /rollback_unavailable:previous_damaged/);
  assert.ok(!inst.calls.some(x => x[0] === 'rollback'));
});

test('새 버전 부팅 반복 → 복구, 복구 결과 반영 → 7일 차단', async () => {
  const a = await installed();
  const boot = () => make({ version: '1.2.4', dir: a.dir, D: a.D, inst: a.inst }).u;
  assert.equal(boot().onStartup({}), 'verifying');
  assert.equal(boot().onStartup({}), 'verifying');
  assert.equal(boot().onStartup({}), 'verifying');
  const last = boot();
  assert.equal(last.onStartup({}), 'rollback');
  assert.equal(await last.startRollback('boot_loop'), true);
  const old = make({ version: '1.2.3', dir: a.dir, D: a.D, inst: a.inst }).u;
  old.onStartup({ 'post-rollback': true });
  assert.equal(old.state().phase, 'rolled_back');
  assert.ok(Number(old.state().blocked['1.2.4']) > Date.now() + 6 * 86400000);
});

test('다운로드: 끊김 → 이어받기, 해시 불일치 폐기, 디스크 부족, 긴급 영상 중 설치 금지', async () => {
  let r = make({ srv: server({ failAt: 200 * 1024 }) });
  r.u.onStartup({});
  assert.equal(await r.u.tick(go), null);
  assert.match(r.u.state().error, /download_interrupted/);
  assert.equal(await r.u.tick(go), 'apply_started');
  assert.ok(r.srv.calls.some(c => c.range));
  const bad = Buffer.from(BIN); bad[100] ^= 1;
  r = make({ srv: server({ body: bad }) }); r.u.onStartup({}); await r.u.tick(go);
  assert.match(r.u.state().error, /download_hash_mismatch/);
  r = make({ inst: fakeInstaller(disk(), { free: 1e8 }) }); r.u.onStartup({}); await r.u.tick(go);
  assert.match(r.u.state().error, /disk_space_low/);
  r = make(); r.u.onStartup({});
  assert.equal(await r.u.tick({ ...go, emergency: true }), null);
  assert.equal(r.u.state().phase, 'ready');
  assert.equal(await r.u.tick({ ...go, emergency: false }), 'apply_started');
});

test('지원 안 되는 설치(복구 에이전트 없음 등)는 확인도 하지 않음', async () => {
  const r = make({ inst: fakeInstaller(disk(), { unsupported: 'recovery_agent_missing' }) });
  r.u.onStartup({}); await r.u.tick(go);
  assert.equal(r.u.state().phase, 'unsupported');
  assert.equal(r.srv.calls.length, 0);
});

 test('1.2.4: expiry, sequence, key epoch required', () => {
  for(const k of ['expires_at','release_sequence','key_epoch']) { const p=payload(); delete p[k]; assert.throws(()=>M.verifyManifest(signed(p),KEYS), /manifest_/); }
});
 test('1.2.4: same release sequence cannot authorize a different payload', async () => {
  const p=payload({release_sequence:30,rollout_percent:0}); let cur=signed(p); const {u}=make({srv:server({manifest:()=>cur})});
  await u.check(); assert.equal(u.state().maxSequence,30); await u.check();
  cur=signed({...p,rollout_percent:100}); await assert.rejects(()=>u.check(),/manifest_sequence_conflict/);
});

test('키 목록 교체(1.2.10): 서명 키가 빠진 목록은 저장하지 않고, 서명 키를 포함한 교체 목록은 저장', async () => {
  const fresh = crypto.generateKeyPairSync('ed25519');
  const NEW = { id: 'next', epoch: 2, public_key_pem: fresh.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  const saved = [];
  const run = async (trusted) => {
    const srv = server({ manifest: signed(payload({ rollout_percent: 0, trusted_keys: trusted })) });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upd-keys-'));
    const store = createJsonStore(path.join(dir, 'update-state.json'), () => ({ phase: 'idle' }));
    const u = new Updater({
      dir: path.join(dir, 'updates'), store, appVersion: '1.2.3', platform: 'win32', arch: 'x64', deviceId: () => 'device-aaaaaaaaaaaaaaaa',
      manifestUrl: () => 'https://s.example.com/desktop-update/manifest.json', trustedKeys: () => KEYS, fetchImpl: srv.fetchImpl,
      installer: fakeInstaller(disk()), saveTrustedKeys: (k) => saved.push(k), options: { maxBytesPerSec: 1e12 }
    });
    u.onStartup({});
    await u.tick(go);
    return u;
  };
  // 서명 키(test)가 없는 목록 → 저장 거부 (저장되면 이후 매니페스트를 영구히 검증 못 함)
  await run([NEW]);
  assert.equal(saved.length, 0);
  // 같은 id 이지만 다른 공개키로 바꿔치기한 목록도 거부
  await run([{ ...NEW, id: 'test', epoch: 1 }]);
  assert.equal(saved.length, 0);
  // 정상 교체 1단계: 기존 서명 키 + 새 키 → 저장
  await run([KEYS[0], NEW]);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].map(k => k.id).sort(), ['next', 'test']);
});

test('매니페스트 생성기: --trusted-keys 목록에 서명 키가 없으면 서명 거부', () => {
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-'));
  const bundled = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'update-keys.json'), 'utf8')).keys[0];
  const fresh = crypto.generateKeyPairSync('ed25519');
  const exe = path.join(dir, 'ClinicSignageSetup-9.9.9.exe'); fs.writeFileSync(exe, BIN);
  const listFile = path.join(dir, 'keys.json');
  fs.writeFileSync(listFile, JSON.stringify({ keys: [{ id: 'next', epoch: 2, public_key_pem: fresh.publicKey.export({ type: 'spki', format: 'pem' }).toString() }] }));
  const script = path.join(__dirname, '..', '..', 'build', 'make-update-manifest.js');
  // 저장소 공개키에 맞는 비밀키가 없으므로 임의 키로 서명 단계 이전 검사만 확인한다: 목록 검사 실패 메시지가 먼저 나와야 한다.
  let err = '';
  try {
    execFileSync(process.execPath, [script, '--version', '9.9.9', '--base-url', 'https://dl.example.com/x', '--win', exe, '--key-id', bundled.id, '--trusted-keys', listFile, '--out', path.join(dir, 'm.json')],
      { env: { ...process.env, CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY: PRIV }, stdio: 'pipe' });
  } catch (e) { err = String(e.stderr || ''); }
  assert.match(err, /서명 키 dasaft-2026-12/);
  assert.equal(fs.existsSync(path.join(dir, 'm.json')), false);
});
