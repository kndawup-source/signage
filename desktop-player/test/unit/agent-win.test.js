'use strict';
// Windows 복구 에이전트(src/agent/csp-agent.js, JScript ES3) 를 Node 에서 가짜 Windows 호스트로 실행한다.
// 검증 범위: 설치 상태 판단·복원 순서·결과 검증·잠금·동시 실행·프로세스 판별 로직.
// (FileSystemObject·WMI 자체의 동작은 실제 Windows 에서만 확인 가능 — 미검증)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const kvfile = require('../../src/lib/kvfile');

const SRC = fs.readFileSync(path.join(__dirname, '../../src/agent/csp-agent.js'), 'utf8');
const EXE = 'Clinic Signage Player.exe';
const INST = 'C:\\Users\\홍길동\\AppData\\Local\\Programs\\ClinicSignagePlayer';
const DATA = 'C:\\Users\\홍길동\\AppData\\Roaming\\Clinic Signage Player';

class PowerLoss extends Error {}

function makeHost(root) {
  const fsPath = (p) => path.join(root, String(p).replace(/^([A-Za-z]):/, '$1').split('\\').join('/'));
  const h = {
    locked: new Set(), alive: new Set(), procs: [], launched: [], killed: [], clock: 1_700_000_000_000,
    powerAfterMoves: Infinity, moves: 0, dead: false,
    guard() { if (h.dead) throw new PowerLoss('power'); },
    fileExists: (p) => { h.guard(); try { return fs.statSync(fsPath(p)).isFile(); } catch (_) { return false; } },
    dirExists: (p) => { h.guard(); try { return fs.statSync(fsPath(p)).isDirectory(); } catch (_) { return false; } },
    fileSize: (p) => { h.guard(); try { return fs.statSync(fsPath(p)).size; } catch (_) { return -1; } },
    moveDir: (a, b) => {
      h.guard();
      if (h.locked.has(a) || h.locked.has(b)) throw new Error('Permission denied');
      if (!fs.existsSync(fsPath(a))) throw new Error('Path not found');
      if (fs.existsSync(fsPath(b))) throw new Error('File already exists');
      fs.renameSync(fsPath(a), fsPath(b));
      if (++h.moves >= h.powerAfterMoves) { h.dead = true; throw new PowerLoss('power'); }
    },
    deleteDir: (p) => { h.guard(); if (h.locked.has(p)) throw new Error('Permission denied'); fs.rmSync(fsPath(p), { recursive: true, force: true }); },
    deleteFile: (p) => { h.guard(); fs.rmSync(fsPath(p), { force: true }); },
    moveFile: (a, b) => { h.guard(); if (fs.existsSync(fsPath(b))) throw new Error("File already exists"); fs.renameSync(fsPath(a), fsPath(b)); },
    ensureDir: (p) => { h.guard(); fs.mkdirSync(fsPath(p), { recursive: true }); },
    readText: (p) => { h.guard(); try { return kvfile.decode(fs.readFileSync(fsPath(p))); } catch (_) { return ''; } },
    writeText: (p, t) => { h.guard(); fs.mkdirSync(path.dirname(fsPath(p)), { recursive: true }); fs.writeFileSync(fsPath(p), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(t, 'utf16le')])); },
    mtime: (p) => { h.guard(); try { return fs.statSync(fsPath(p)).mtimeMs; } catch (_) { return 0; } },
    createExclusive: (p, t) => { h.guard(); try { fs.writeFileSync(fsPath(p), Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(t,'utf16le')]), { flag:'wx' }); return true; } catch (_) { return false; } },
    appendText: (p, t) => { if (h.dead) return; fs.mkdirSync(path.dirname(fsPath(p)), { recursive: true }); fs.appendFileSync(fsPath(p), t); },
    now: () => h.clock,
    sleep: (ms) => { h.clock += ms; },
    pidAlive: (pid) => h.alive.has(Number(pid)),
    identity: () => ({ sid: 'S-1-5-21-100', session: 1, pid: 4242 }),
    listProcesses: () => h.procs.slice(),
    kill: (pid) => { h.killed.push(pid); h.procs = h.procs.filter(p => p.pid !== pid); h.alive.delete(pid); },
    launch: (exe, args) => { h.guard(); h.launched.push({ exe, args }); },
    fsPath
  };
  return h;
}
function runAgent(h, args) {
  const ctx = { __CSP_TEST_HOST__: h, Enumerator: function () {}, result: null };
  vm.createContext(ctx);
  vm.runInContext(`${SRC}\nresult = (function(){ try { return main(__CSP_TEST_HOST__, ${JSON.stringify(args)}, ${JSON.stringify(`${DATA}\\agent\\csp-agent.js`)}); } catch (e) { if (e && e.message === 'power') return 'POWER'; throw e; } })();`, ctx);
  return ctx.result;
}
function install(h, dir, version, { complete = false, asar = 'asar-' + version } = {}) {
  const d = h.fsPath(dir);
  fs.mkdirSync(path.join(d, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(d, EXE), `exe-${version}`);
  fs.writeFileSync(path.join(d, 'resources', 'app.asar'), asar);
  const required = ['ffmpeg.dll','icudtl.dat','resources.pak','chrome_100_percent.pak','libEGL.dll','libGLESv2.dll','v8_context_snapshot.bin'];
  for (const f of required) fs.writeFileSync(path.join(d,f),'fixture-'+f);
  if (complete) {
    fs.writeFileSync(path.join(d, '.csp-complete'), `version=${version}`);
    if (version === '1.2.4') {
      const files=[EXE,'resources/app.asar',...required];
      fs.writeFileSync(path.join(d,'csp-install-files.ini'), ['format=2',`version=${version}`,`count=${files.length}`,...files.flatMap((f,i)=>[`file_${i}_path=${f}`,`file_${i}_size=${fs.statSync(path.join(d,f)).size}`])].join('\r\n'));
    }
  }
}
const ver = (h, dir) => { try { return fs.readFileSync(path.join(h.fsPath(dir), EXE), 'utf8').replace('exe-', ''); } catch (_) { return null; } };
const exists = (h, dir) => fs.existsSync(h.fsPath(dir));
function setup({ autostart = 1 } = {}) {
  const h = makeHost(fs.mkdtempSync(path.join(os.tmpdir(), 'agentw-')));
  h.writeText(`${DATA}\\agent\\agent.ini`, `instdir=${INST}\r\nautostart=${autostart}\r\n`);
  return h;
}
const txn = (h) => kvfile.read(h.fsPath(`${DATA}\\updates\\txn.ini`));
const setTxn = (h, state) => h.writeText(`${DATA}\\updates\\txn.ini`, `state=${state}\r\ntarget=1.2.4\r\n`);

test('ES3 문법 (Windows Script Host JScript 호환)', () => {
  require('acorn').parse(SRC, { ecmaVersion: 3 });
});

// NSIS 설치 각 단계에서 전원이 꺼졌을 때 남는 폴더 상태 → 다음 로그인 때 에이전트 복구 결과
const STAGES = [
  { name: 'extracting(압축 해제 중)', make: (h) => { install(h, INST, '1.2.3'); install(h, `${INST}.prev`, '1.2.2'); fs.mkdirSync(h.fsPath(`${INST}.new`), { recursive: true }); setTxn(h, 'extracting'); }, inst: '1.2.3', prev: '1.2.2', result: 'interrupted' },
  { name: 'extracting(압축 해제 완료, 교체 전)', make: (h) => { install(h, INST, '1.2.3'); install(h, `${INST}.new`, '1.2.4', { complete: true }); setTxn(h, 'extracting'); }, inst: '1.2.3', prev: null, result: 'interrupted' },
  { name: 'swap_old(이전 .prev 를 .prev.old 로 옮긴 직후)', make: (h) => { install(h, INST, '1.2.3'); install(h, `${INST}.prev.old`, '1.2.2'); install(h, `${INST}.new`, '1.2.4', { complete: true }); setTxn(h, 'swap_old'); }, inst: '1.2.3', prev: '1.2.2', result: 'interrupted' },
  { name: 'swap_old(현재 폴더를 .prev 로 옮긴 직후)', make: (h) => { install(h, `${INST}.prev`, '1.2.3'); install(h, `${INST}.prev.old`, '1.2.2'); install(h, `${INST}.new`, '1.2.4', { complete: true }); setTxn(h, 'swap_old'); }, inst: '1.2.3', prev: '1.2.2', result: 'recovered' },
  { name: 'swap_new(새 폴더 교체 직후)', make: (h) => { install(h, INST, '1.2.4', { complete: true }); install(h, `${INST}.prev`, '1.2.3'); install(h, `${INST}.prev.old`, '1.2.2'); setTxn(h, 'swap_new'); }, inst: '1.2.4', prev: '1.2.3', result: 'interrupted' },
  { name: 'restoring(원복 중 새 폴더를 치운 직후)', make: (h) => { install(h, `${INST}.failed`, '1.2.4', { complete: true }); install(h, `${INST}.prev`, '1.2.3'); setTxn(h, 'restoring'); }, inst: '1.2.3', prev: null, result: 'recovered' },
  { name: '설치 폴더가 반쯤 지워진 상태(실행 파일만 남음)', make: (h) => { fs.mkdirSync(h.fsPath(INST), { recursive: true }); fs.writeFileSync(path.join(h.fsPath(INST), EXE), 'exe-broken'); install(h, `${INST}.prev`, '1.2.3'); }, inst: '1.2.3', prev: null, result: null }
];
for (const st of STAGES) {
  test(`전원 차단 복구: ${st.name}`, () => {
    const h = setup();
    st.make(h);
    const code = runAgent(h, ['logon']);
    assert.equal(code, 0);
    assert.equal(ver(h, INST), st.inst, '설치 폴더 버전');
    if (st.prev) assert.equal(ver(h, `${INST}.prev`), st.prev, '이전 버전 보존');
    // 1.2.4 intentionally retains recovery candidates until verified playback.
    if (st.name.includes('압축 해제 완료')) assert.equal(ver(h, `${INST}.new`), '1.2.4', '완성된 복구 후보 보존');
    if (st.result) assert.equal(txn(h).state, st.result);
    assert.equal(h.launched.length, 1, '복구 후 플레이어 실행');
    assert.equal(h.launched[0].exe, `${INST}\\${EXE}`);
  });
}

test('복구할 정상 버전이 없으면 플레이어를 실행하지 않고 결과를 남긴다', () => {
  const h = setup();
  fs.mkdirSync(h.fsPath(`${INST}.new`), { recursive: true }); // 미완성
  setTxn(h, 'swap_new');
  assert.equal(runAgent(h, ['watch']), 3);
  assert.equal(h.launched.length, 0);
  assert.equal(kvfile.read(h.fsPath(`${DATA}\\updates\\recovery.ini`)).result, 'unrecoverable');
});

test('이전 버전 크기 기록과 다르면(손상) 복원에 쓰지 않고 완성된 새 버전을 쓴다', () => {
  const h = setup();
  install(h, `${INST}.prev`, '1.2.3', { asar: 'corrupted!' });
  install(h, `${INST}.new`, '1.2.4', { complete: true });
  h.writeText(`${DATA}\\updates\\integrity.ini`, 'prev_asar_size=9\r\n');
  setTxn(h, 'swap_old');
  runAgent(h, ['recover']);
  assert.equal(ver(h, INST), '1.2.4');
  assert.equal(kvfile.read(h.fsPath(`${DATA}\\updates\\recovery.ini`)).result, 'restored_new');
});

test('설치 프로그램이 실행 중(잠금 PID 생존)이면 건드리지 않음 / 죽은 PID 잠금은 무시', () => {
  const h = setup();
  install(h, `${INST}.prev`, '1.2.3');
  setTxn(h, 'swap_old');
  h.writeText(`${DATA}\\updates\\installer.lock`, 'owner=installer\r\npid=777\r\n');
  h.alive.add(777);
  assert.equal(runAgent(h, ['watch']), 0);
  assert.equal(exists(h, INST), false, '설치 중에는 복원하지 않음');
  assert.equal(h.launched.length, 0);
  h.alive.delete(777);
  runAgent(h, ['watch']);
  assert.equal(ver(h, INST), '1.2.3');
});

test('복원 중 폴더 잠금(백신 검사 등): 재시도 후 실패하면 다음 감시 때 다시 시도', () => {
  const h = setup();
  install(h, `${INST}.prev`, '1.2.3');
  setTxn(h, 'swap_old');
  h.locked.add(`${INST}.prev`);
  runAgent(h, ['watch']);
  assert.equal(exists(h, INST), false);
  assert.equal(kvfile.read(h.fsPath(`${DATA}\\updates\\recovery.ini`)).result, 'restore_verify_failed');
  h.locked.clear();
  runAgent(h, ['watch']);
  assert.equal(ver(h, INST), '1.2.3');
  assert.equal(h.launched.length, 1);
});

test('실행 중 판별: 같은 사용자 SID·세션·설치 경로만 인정', () => {
  const base = () => { const h = setup(); install(h, INST, '1.2.3'); return h; };
  let h = base(); h.procs = [{ pid: 1, path: `${INST}\\${EXE}`, session: 1, sid: 'S-1-5-21-100' }];
  runAgent(h, ['watch']); assert.equal(h.launched.length, 0, '이미 실행 중');
  h = base(); h.procs = [{ pid: 1, path: `${INST}\\${EXE}`, session: 2, sid: 'S-1-5-21-100' }];
  runAgent(h, ['watch']); assert.equal(h.launched.length, 1, '다른 세션(원격 접속 등)의 프로세스는 무시');
  h = base(); h.procs = [{ pid: 1, path: `${INST}\\${EXE}`, session: 1, sid: 'S-1-5-21-999' }];
  runAgent(h, ['watch']); assert.equal(h.launched.length, 1, '다른 사용자의 프로세스는 무시');
  h = base(); h.procs = [{ pid: 1, path: `${INST}.prev\\${EXE}`, session: 1, sid: 'S-1-5-21-100' }];
  runAgent(h, ['watch']); assert.equal(h.launched.length, 1, '다른 경로의 같은 이름 실행 파일은 무시');
  h = base(); h.procs = [{ pid: 1, path: `${INST.toUpperCase()}\\${EXE.toUpperCase()}`, session: 1, sid: 'S-1-5-21-100' }];
  runAgent(h, ['watch']); assert.equal(h.launched.length, 0, '경로 대소문자 무시');
});

test('자동 실행 꺼짐·사용자 종료 표시: watch 는 실행 안 함, logon 은 종료 표시 해제 후 실행', () => {
  let h = setup({ autostart: 0 }); install(h, INST, '1.2.3');
  runAgent(h, ['logon']); assert.equal(h.launched.length, 0, 'autostart=0');
  h = setup(); install(h, INST, '1.2.3'); fs.writeFileSync(h.fsPath(`${DATA}\\stopped.flag`), 'x');
  runAgent(h, ['watch']); assert.equal(h.launched.length, 0, '사용자가 종료함');
  runAgent(h, ['logon']); assert.equal(h.launched.length, 1, '다음 로그인에는 실행');
  assert.equal(fs.existsSync(h.fsPath(`${DATA}\\stopped.flag`)), false);
});

function rollbackSetup() {
  const h = setup();
  install(h, INST, '1.2.4', { complete: true });
  install(h, `${INST}.prev`, '1.2.3');
  h.writeText(`${DATA}\\updates\\integrity.ini`, `prev_asar_size=${'asar-1.2.3'.length}\r\nprev_exe_size=${'exe-1.2.3'.length}\r\n`);
  h.procs = [{ pid: 50, path: `${INST}\\${EXE}`, session: 1, sid: 'S-1-5-21-100' }];
  h.alive.add(50);
  return h;
}
test('복구(rollback): 시작 신호 → 플레이어 종료 대기 → 교체 → 검증 → 이전 버전 실행', () => {
  const h = rollbackSetup();
  const code = runAgent(h, ['rollback', '/PID=50', '/NONCE=abc']);
  assert.equal(code, 0);
  assert.equal(kvfile.read(h.fsPath(`${DATA}\\updates\\installer.started`)).nonce, 'abc');
  assert.equal(ver(h, INST), '1.2.3');
  assert.equal(exists(h, `${INST}.failed`), true, 'candidate retained until playback verification');
  assert.equal(txn(h).state, 'rolled_back');
  assert.deepEqual(h.launched.map(l => l.args), ['--post-rollback']);
  assert.equal(exists(h, `${DATA}\\updates\\installer.lock`.replace(/\\/g, '\\')), false);
  assert.equal(fs.existsSync(h.fsPath(`${DATA}\\updates\\installer.lock`)), false, '잠금 해제');
});
test('복구: 이전 버전 손상 → 아무것도 바꾸지 않고 현재 버전 재실행(종료 코드 3)', () => {
  const h = rollbackSetup();
  fs.writeFileSync(path.join(h.fsPath(`${INST}.prev`), 'resources', 'app.asar'), 'damaged-asar-content');
  assert.equal(runAgent(h, ['rollback', '/PID=50', '/NONCE=x']), 3);
  assert.equal(ver(h, INST), '1.2.4');
  assert.equal(txn(h).result, 'no_valid_previous');
  assert.match(h.launched[0].args, /rollback_unavailable/);
});
test('복구: 현재 폴더 잠김 → 그대로 두고 재실행(3)', () => {
  const h = rollbackSetup();
  h.locked.add(INST);
  assert.equal(runAgent(h, ['rollback', '/PID=50', '/NONCE=x']), 3);
  assert.equal(ver(h, `${INST}.prev`), '1.2.3');
  assert.match(h.launched[0].args, /rollback_locked/);
});
test('복구: 이전 버전 옮기기 실패 → 현재 버전 원복 후 검증(3)', () => {
  const h = rollbackSetup();
  h.locked.add(`${INST}.prev`);
  assert.equal(runAgent(h, ['rollback', '/PID=50', '/NONCE=x']), 3);
  assert.equal(ver(h, INST), '1.2.4', '현재 버전 원복');
  assert.equal(txn(h).result, 'swap_failed_restored');
});
test('복구 중 전원 차단(현재 폴더를 옮긴 직후) → 다음 로그인 때 이전 버전으로 완료', () => {
  const h = rollbackSetup();
  h.powerAfterMoves = 1;
  assert.equal(runAgent(h, ['rollback', '/PID=50', '/NONCE=x']), 'POWER');
  assert.equal(exists(h, INST), false);
  h.dead = false; h.powerAfterMoves = Infinity; h.procs = []; h.alive.clear();
  runAgent(h, ['logon']);
  assert.equal(ver(h, INST), '1.2.3');
  assert.equal(exists(h, `${INST}.failed`), true, 'interrupted recovery preserves candidate');
  assert.equal(txn(h).state, 'recovered');
});
test('복구: 다른 설치·복구가 진행 중이면 거부(5)', () => {
  const h = rollbackSetup();
  h.writeText(`${DATA}\\updates\\installer.lock`, 'owner=installer\r\npid=777\r\n');
  h.alive.add(777);
  assert.equal(runAgent(h, ['rollback', '/PID=50', '/NONCE=x']), 5);
  assert.equal(ver(h, INST), '1.2.4');
});
test('에이전트 로그 크기 제한(256KB 회전)', () => {
  const h = setup();
  install(h, INST, '1.2.3');
  fs.mkdirSync(h.fsPath(`${DATA}\\updates`), { recursive: true });
  fs.writeFileSync(h.fsPath(`${DATA}\\updates\\agent.log`), 'x'.repeat(300 * 1024));
  runAgent(h, ['watch']);
  assert.ok(fs.statSync(h.fsPath(`${DATA}\\updates\\agent.log`)).size < 1024);
  assert.ok(fs.existsSync(h.fsPath(`${DATA}\\updates\\agent.log.1`)));
});

 test('1.2.4: missing Electron runtime file prevents launch and restores healthy previous version', () => {
  const h=setup(); install(h,INST,'1.2.4',{complete:true}); install(h,INST+'.prev','1.2.3');
  fs.unlinkSync(path.join(h.fsPath(INST),'ffmpeg.dll'));
  assert.equal(runAgent(h,['watch']),0); assert.equal(ver(h,INST),'1.2.3'); assert.equal(exists(h,INST+'.failed'),true);
});
 test('1.2.4: changed size in package record triggers recovery instead of existence-only fallback', () => {
  const h=setup(); install(h,INST,'1.2.4',{complete:true}); install(h,INST+'.prev','1.2.3');
  fs.appendFileSync(path.join(h.fsPath(INST),'resources','app.asar'),'corrupt');
  assert.equal(runAgent(h,['watch']),0); assert.equal(ver(h,INST),'1.2.3');
});
 test('1.2.4: exclusive lock loss causes no mutation', () => {
  const h=setup(); install(h,INST+'.prev','1.2.3'); h.createExclusive=()=>false;
  assert.equal(runAgent(h,['watch']),0); assert.equal(exists(h,INST),false); assert.equal(h.launched.length,0);
});
 test('1.2.4: stale reclaimer cannot replace lock after another contender has reclaimed it', () => {
  const h=setup(); install(h,INST+'.prev','1.2.3'); const f=DATA+'\\updates\\installer.lock';
  h.writeText(f,'owner=agent\r\npid=777\r\nnonce=stale-owner\r\n');
  const move=h.moveFile; h.moveFile=(a,b)=>{ move(a,b); h.writeText(a,'owner=agent\r\npid=888\r\nnonce=new-owner\r\n'); h.alive.add(888); throw new Error('contender reclaimed'); };
  assert.equal(runAgent(h,['watch']),0); assert.equal(exists(h,INST),false); assert.equal(kvfile.read(h.fsPath(f)).nonce,'new-owner');
});
