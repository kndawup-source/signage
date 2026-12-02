'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { execFileSync } = require('node:child_process');
const { createSupervisor, watchdogTaskXml, launchAgentPlist } = require('../../src/lib/supervisor');
const { windowsInstaller, macInstaller, spawnAndConfirm } = require('../../src/lib/installers');
const { StatusReporter } = require('../../src/lib/reporter');
const { createCommandStore, evaluateCommand } = require('../../src/lib/commands');
const { createJsonStore } = require('../../src/lib/store');
const { computeManifest, verifyManifest } = require('../../src/lib/integrity');
const kvfile = require('../../src/lib/kvfile');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'plat-'));
const AGENT_DIR = path.join(__dirname, '../../src/agent');

test('Windows 감시 장치: 에이전트 배치·UTF-16 설정·로그인 항목(에이전트)·작업 스케줄러(에이전트 watch)', async () => {
  const dir = path.join(tmp(), '홍길동 PC');
  const calls = [], login = [];
  const exe = 'C:\\Users\\홍길동\\AppData\\Local\\Programs\\ClinicSignagePlayer\\Clinic Signage Player.exe';
  const sup = createSupervisor({ platform: 'win32', dataDir: dir, execPath: exe, isPackaged: true, bundledAgentDir: AGENT_DIR,
    setLoginItem: (en, o) => login.push([en, o]), runImpl: async (c, a) => { calls.push([c, ...a]); return { ok: true, out: '' }; } });
  const r = await sup.ensure(true);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'agent', 'csp-agent.js'), 'utf8'), fs.readFileSync(path.join(AGENT_DIR, 'csp-agent.js'), 'utf8'));
  const ini = fs.readFileSync(path.join(dir, 'agent', 'agent.ini'));
  assert.deepEqual([...ini.subarray(0, 2)], [0xff, 0xfe], 'UTF-16 (한글 경로)');
  assert.equal(kvfile.read(path.join(dir, 'agent', 'agent.ini')).instdir, path.dirname(exe));
  assert.equal(kvfile.read(path.join(dir, 'agent', 'agent.ini')).autostart, '1');
  assert.deepEqual(login[0][1].args.slice(-1), ['logon']);
  assert.equal(login[0][1].path, 'wscript.exe');
  assert.deepEqual(calls[0].slice(0, 3), ['schtasks', '/Create', '/XML']);
  const xml = fs.readFileSync(path.join(dir, 'watchdog-task.xml')).subarray(2).toString('utf16le');
  assert.match(xml, /csp-agent\.js&quot; watch|csp-agent\.js" watch/);
  // 자동 실행 끄기: 설정 파일로 즉시 반영
  await sup.ensure(false);
  assert.equal(kvfile.read(path.join(dir, 'agent', 'agent.ini')).autostart, '0');
  assert.equal(login.at(-1)[0], false);
  sup.markUserStopped(); assert.ok(fs.existsSync(path.join(dir, 'stopped.flag')));
  sup.markRunning(); assert.ok(!fs.existsSync(path.join(dir, 'stopped.flag')));
  assert.match(watchdogTaskXml('C:\\a&b\\csp-agent.js'), /a&amp;b/);
});

test('macOS LaunchAgent: /bin/bash 에이전트 run, 설정 변경 즉시 반영, 이전(1.2.2) plist 교체', async () => {
  const home = tmp(), data = tmp(), calls = [], spawned = [];
  const exec = '/Applications/Clinic Signage Player.app/Contents/MacOS/Clinic Signage Player';
  const mk = (env, loaded) => createSupervisor({ platform: 'darwin', dataDir: data, execPath: exec, isPackaged: true, homeDir: home, uid: 501, bundledAgentDir: AGENT_DIR, env,
    runImpl: async (c, a) => { calls.push([c, ...a]); return { ok: a[0] === 'print' ? loaded : true, out: '' }; },
    spawnImpl: (c, a) => { spawned.push([c, ...a]); return { unref() {} }; } });
  // 처음: 등록되지 않음 → bootstrap
  await mk({}, false).ensure(true);
  const plistFile = path.join(home, 'Library/LaunchAgents/com.dasaft.clinicsignage.player.plist');
  const plist = fs.readFileSync(plistFile, 'utf8');
  assert.match(plist, /<string>\/bin\/bash<\/string><string>[^<]*csp-agent\.sh<\/string><string>run<\/string>/);
  assert.match(plist, /<key>SuccessfulExit<\/key><false\/>/);
  execFileSync('python3', ['-c', 'import plistlib,sys;plistlib.loads(sys.stdin.buffer.read())'], { input: plist });
  assert.deepEqual(calls.map(c => c[1]), ['print', 'bootstrap']);
  assert.equal(kvfile.read(path.join(data, 'agent', 'agent.conf')).app_path, '/Applications/Clinic Signage Player.app');
  assert.ok(fs.statSync(path.join(data, 'agent', 'csp-agent.sh')).mode & 0o100, '실행 권한');
  // 끄기: launchctl 호출 없이 설정 파일만 (즉시 반영)
  calls.length = 0;
  await mk({}, true).ensure(false);
  assert.equal(kvfile.read(path.join(data, 'agent', 'agent.conf')).autostart, '0');
  assert.deepEqual(calls.map(c => c[1]), ['print']);
  // 예전 plist(앱 직접 실행)가 등록된 상태에서 launchd 가 띄운 앱이면 → 지연 교체 예약
  fs.writeFileSync(plistFile, '<plist>old</plist>');
  calls.length = 0;
  await mk({ XPC_SERVICE_NAME: 'com.dasaft.clinicsignage.player' }, true).ensure(true);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0][2], /bootout .*bootstrap/);
  // 수동 실행이면 바로 bootout/bootstrap
  fs.writeFileSync(plistFile, '<plist>old</plist>');
  calls.length = 0;
  await mk({}, true).ensure(true);
  assert.deepEqual(calls.map(c => c[1]), ['print', 'bootout', 'bootstrap']);
  assert.match(launchAgentPlist('/x/a&b.sh'), /a&amp;b/);
});

function fakeChild() { const c = new EventEmitter(); c.pid = 4321; c.unref = () => {}; return c; }
test('설치 실행기: 시작 신호를 확인한 뒤에만 성공 / 조기 종료 코드 / 시간 초과 / 백신 차단', async () => {
  const dir = tmp(); const started = path.join(dir, 'installer.started');
  // 1) 시작 신호
  let r = await spawnAndConfirm('setup.exe', ['/S'], { startedFile: started, nonce: 'n1', timeoutMs: 3000,
    spawnImpl: () => { const c = fakeChild(); setTimeout(() => kvfile.write(started, { nonce: 'n1' }, 'utf16le'), 300); return c; } });
  assert.equal(r.pid, 4321);
  // 다른 작업의 신호(nonce 불일치)는 무시
  await assert.rejects(spawnAndConfirm('setup.exe', [], { startedFile: started, nonce: 'n2', timeoutMs: 600,
    spawnImpl: () => { const c = fakeChild(); setTimeout(() => kvfile.write(started, { nonce: 'other' }), 50); return c; } }), /installer_start_timeout/);
  // 2) 종료 코드 5 = 다른 설치 진행 중
  await assert.rejects(spawnAndConfirm('setup.exe', [], { startedFile: started, nonce: 'n3', timeoutMs: 3000,
    spawnImpl: () => { const c = fakeChild(); setTimeout(() => c.emit('exit', 5, null), 100); return c; } }), /installer_busy/);
  await assert.rejects(spawnAndConfirm('setup.exe', [], { startedFile: started, nonce: 'n4', timeoutMs: 3000,
    spawnImpl: () => { const c = fakeChild(); setTimeout(() => c.emit('exit', 1, null), 100); return c; } }), /installer_exit_1/);
  // 3) 실행 자체가 막힘(백신)
  await assert.rejects(spawnAndConfirm('setup.exe', [], { startedFile: started, nonce: 'n5', timeoutMs: 3000,
    spawnImpl: () => { const c = fakeChild(); setTimeout(() => c.emit('error', Object.assign(new Error('x'), { code: 'EPERM' })), 50); return c; } }), /installer_blocked_by_security_software/);
  await assert.rejects(spawnAndConfirm('setup.exe', [], { startedFile: started, nonce: 'n6', timeoutMs: 3000,
    spawnImpl: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }), /installer_blocked_by_security_software/);
});

test('Windows 설치기: 지원 조건, MZ 검사, 업데이트 인자, 에이전트 복구 인자, 이전 버전 무결성 확인', async () => {
  const root = tmp();
  const inst = path.join(root, 'Programs', 'ClinicSignagePlayer');
  fs.mkdirSync(path.join(inst, 'resources'), { recursive: true });
  const data = path.join(root, 'data'); fs.mkdirSync(path.join(data, 'agent'), { recursive: true });
  const agent = path.join(data, 'agent', 'csp-agent.js');
  const spawned = [];
  const w = windowsInstaller({ execPath: path.join(inst, 'Clinic Signage Player.exe'), isPackaged: true, dataDir: data, agentFile: agent,
    spawnImpl: (f, a) => { spawned.push({ f, a }); const c = fakeChild(); const nonce = a.find(x => x.startsWith('/NONCE=')).slice(7); setTimeout(() => kvfile.write(path.join(data, 'updates', 'installer.started'), { nonce }, 'utf16le'), 50); return c; } });
  assert.equal(w.supported().reason, 'not_installed_by_setup');
  fs.writeFileSync(path.join(inst, 'Uninstall.exe'), 'MZ');
  assert.equal(w.supported().reason, 'recovery_agent_missing');
  fs.writeFileSync(agent, '//');
  assert.equal(w.supported().ok, true);
  const setup = path.join(data, 'setup.exe');
  fs.writeFileSync(setup, 'XX'); await assert.rejects(w.prepare(setup), /not_windows_executable/);
  fs.writeFileSync(setup, 'MZ....'); assert.deepEqual(await w.prepare(setup), { kind: 'nsis' });
  await w.launchApply(setup);
  assert.deepEqual(spawned[0].a.slice(0, 2), ['/S', '/UPDATE']);
  assert.match(spawned[0].a[2], /^\/PID=\d+$/);
  // 이전 버전 무결성
  assert.deepEqual(await w.canRollback('1.2.3'), { ok: false, reason: 'no_previous' });
  const prev = `${inst}.prev`;
  fs.mkdirSync(path.join(prev, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(prev, 'Clinic Signage Player.exe'), 'exe-1.2.3');
  fs.writeFileSync(path.join(prev, 'resources', 'app.asar'), 'asar-1.2.3');
  assert.equal((await w.canRollback('1.2.3')).verified, false, '기록 없음 → 구조만 확인');
  w.saveManifest('1.2.3', await computeManifest(prev, { version: '1.2.3' }));
  assert.deepEqual(await w.canRollback('1.2.3'), { ok: true, verified: true });
  fs.writeFileSync(path.join(prev, 'resources', 'app.asar'), 'asar-1.2.X');
  const bad = await w.canRollback('1.2.3');
  assert.equal(bad.ok, false); assert.equal(bad.reason, 'previous_damaged');
  await w.launchRollback();
  assert.equal(spawned[1].f, 'wscript.exe');
  assert.deepEqual(spawned[1].a.slice(2, 4), [agent, 'rollback']);
  // 복구 에이전트용 크기 정보
  fs.writeFileSync(path.join(inst, 'Clinic Signage Player.exe'), 'exe-1.2.4'); fs.writeFileSync(path.join(inst, 'resources', 'app.asar'), 'asar-1.2.4!');
  w.refreshIntegrity('1.2.4', '1.2.3');
  const ig = kvfile.read(path.join(data, 'updates', 'integrity.ini'));
  assert.equal(ig.inst_asar_size, String('asar-1.2.4!'.length));
  assert.equal(ig.prev_asar_size, String('asar-1.2.3'.length), '기록된 정상 크기 사용');
});

test('macOS 설치기: 번역된(임시) 위치 거부, 준비한 새 앱이 바뀌면 교체 거부', async () => {
  const m = macInstaller({ execPath: '/private/var/folders/x/AppTranslocation/ABC/d/Clinic Signage Player.app/Contents/MacOS/Clinic Signage Player', isPackaged: true, dataDir: tmp(), agentFile: '/x' });
  assert.equal(m.supported().reason, 'app_translocated_move_to_applications');
  const root = tmp(), data = tmp();
  fs.mkdirSync(path.join(data, 'updates'), { recursive: true });
  const ok = macInstaller({ execPath: path.join(root, 'Clinic Signage Player.app', 'Contents', 'MacOS', 'Clinic Signage Player'), isPackaged: true, dataDir: data, agentFile: path.join(data, 'agent.sh'),
    spawnImpl: () => { throw new Error('should not spawn'); } });
  fs.mkdirSync(path.join(ok.staged, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(ok.staged, 'Contents', 'Resources', 'app.asar'), 'new');
  fs.writeFileSync(path.join(data, 'updates', 'staged-manifest.json'), JSON.stringify(await computeManifest(ok.staged, { version: '1.2.4' })));
  fs.writeFileSync(ok.stagedMark, 'version=1.2.4\n');
  fs.writeFileSync(path.join(ok.staged, 'Contents', 'Resources', 'app.asar'), 'tampered');
  await assert.rejects(ok.launchApply(null, { version: '1.2.4' }), /staged_app_changed/);
});

test('무결성 기록: 파일 추가·삭제·변경·링크 변경 감지', async () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'a/b'), { recursive: true });
  fs.writeFileSync(path.join(d, 'a/b/x.bin'), 'x'); fs.writeFileSync(path.join(d, 'y'), 'y'); fs.symlinkSync('y', path.join(d, 'link'));
  const m = await computeManifest(d);
  assert.equal((await verifyManifest(d, m)).ok, true);
  fs.writeFileSync(path.join(d, 'extra'), '1'); assert.equal((await verifyManifest(d, m)).ok, false); fs.rmSync(path.join(d, 'extra'));
  fs.writeFileSync(path.join(d, 'y'), 'Y'); assert.match((await verifyManifest(d, m)).mismatches[0], /hash:y/); fs.writeFileSync(path.join(d, 'y'), 'y');
  fs.rmSync(path.join(d, 'link')); fs.symlinkSync('a', path.join(d, 'link')); assert.match((await verifyManifest(d, m)).mismatches[0], /link/);
});

test('원격 명령: 같은 ID 재전달 시 재실행 안 함(재시작 반복 방지), 결과는 서버 확인까지 재전송', async () => {
  let t = 1_700_000_000_000;
  const dir = tmp();
  const mkStore = () => createCommandStore(createJsonStore(path.join(dir, 'commands.json'), () => ({ items: {}, order: [] })), { now: () => t });
  const sent = [], ran = [];
  let reply = { ok: true, command: { id: 'c1', type: 'restart_app' } };
  const mk = (commands) => new StatusReporter({ now: () => t, log: () => {}, getKey: () => 'k', deviceId: () => 'd', buildReport: () => ({ a: 1 }), commands,
    rpc: async (fn, body) => { sent.push(body); return typeof reply === 'function' ? reply(body) : reply; },
    onCommand: async (type) => { ran.push(type); return { status: 'done', detail: 'restarting' }; } });
  let r = mk(mkStore());
  t += 70000; await r.tick();
  assert.deepEqual(ran, ['restart_app']);
  assert.equal(mkStore().get('c1').status, 'done', '재시작 전에 완료 기록 (디스크)');
  // 재시작 후 새 프로세스: 서버가 같은 명령을 다시 보내도 실행하지 않음
  r = mk(mkStore());
  // (1.2.2 서버처럼) 결과를 못 받은 서버가 같은 명령을 다시 보냄 → 실행하지 않고 결과만 다시 보고
  reply = { ok: true, command: { id: 'c1', type: 'restart_app' } };
  t += 70000; await r.tick();
  assert.deepEqual(ran, ['restart_app'], '재실행 안 함');
  assert.deepEqual(sent.at(-1).p_report.command_result, { id: 'c1', status: 'done' });
  // 서버가 결과를 확인하면 더 이상 보내지 않음
  reply = (body) => (body.p_report.command_result ? { ok: true, command_result_ack: body.p_report.command_result.id } : { ok: true });
  t += 70000; await r.tick();
  assert.equal(mkStore().get('c1').acked, true);
  t += 6 * 60000; await r.tick();
  assert.equal(sent.at(-1).p_report.command_result, undefined);
  assert.deepEqual(ran, ['restart_app']);
  // 실패 결과
  ran.length = 0;
  r = new StatusReporter({ now: () => t, log: () => {}, getKey: () => 'k', deviceId: () => 'd', buildReport: () => ({}), commands: mkStore(),
    rpc: async () => ({ ok: true, command: { id: 'c2', type: 'check_update' } }), onCommand: async () => { throw new Error('boom'); } });
  t += 70000; await r.tick();
  assert.equal(mkStore().get('c2').status, 'failed');
  assert.equal(mkStore().get('c2').error, 'boom');
  // 정책 수신 / DB 미적용
  const pol = [];
  r = new StatusReporter({ now: () => t, log: () => {}, getKey: () => 'k', deviceId: () => 'd', buildReport: () => ({}), commands: mkStore(), onPolicy: (p) => pol.push(p),
    rpc: async () => ({ ok: true, update_policy: { hold: true, max_version: '1.3.0', site_id: 's' } }), onCommand: async () => {} });
  t += 70000; await r.tick();
  assert.deepEqual(pol[0], { hold: true, max_version: '1.3.0', site_id: 's' });
  r = new StatusReporter({ now: () => t, log: () => {}, getKey: () => 'k', deviceId: () => 'd', buildReport: () => ({}), rpc: async () => { throw new Error('server_not_ready'); }, onCommand: async () => {} });
  t += 70000; await r.tick();
  assert.ok(r.disabledUntil > t);
});

 test('1.2.4 command completion requires post-request evidence and respects deadlines',()=>{
  const t=1700000000000; const cmd={status:'running',requestedAt:t,bootStartedAt:t-5000,received_at:new Date(t).toISOString()};
  const ctx={now:t+1000,bootStartedAt:t-5000,lastLoadAt:t-500,pageHealthy:true,appVersion:'1.2.3'};
  assert.equal(evaluateCommand({...cmd,type:'restart_app'},ctx),null);
  assert.equal(evaluateCommand({...cmd,type:'restart_app'},{...ctx,bootStartedAt:t+500,pageHealthy:false}),null);
  assert.equal(evaluateCommand({...cmd,type:'restart_app'},{...ctx,bootStartedAt:t+500}).status,'done');
  assert.equal(evaluateCommand({...cmd,type:'reload'},ctx),null);
  assert.equal(evaluateCommand({...cmd,type:'reload'},{...ctx,lastLoadAt:t+500}).status,'done');
  assert.equal(evaluateCommand({...cmd,type:'reload'},{...ctx,now:t+6*60000}).error,'command_timeout');
  const up={...cmd,type:'update_now',fromVersion:'1.2.3'};
  assert.equal(evaluateCommand(up,{...ctx,appVersion:'1.2.4',update:{phase:'verifying',localOnly:true}}),null);
  assert.equal(evaluateCommand(up,{...ctx,appVersion:'1.2.4',update:{phase:'succeeded',localOnly:true}}),null);
  assert.equal(evaluateCommand(up,{...ctx,appVersion:'1.2.4',update:{phase:'succeeded',localOnly:false}}).status,'done');
  assert.equal(evaluateCommand({...cmd,status:'received'},ctx).error,'interrupted_before_execution');
});
 test('1.2.4 reporter keeps asynchronous command running, persists it and retires superseded results',async()=>{
  const dir=tmp(); const commands=createCommandStore(createJsonStore(path.join(dir,'cmd.json'),()=>({items:{},order:[]})));
  const reporter=new StatusReporter({rpc:async()=>({ok:true}),getKey:()=>null,deviceId:()=>null,buildReport:()=>({}),commands,log:()=>{},onCommand:async()=>({status:'running'})});
  await reporter.handleCommand('first','restart_app'); assert.equal(commands.get('first').status,'running');
  await reporter.handleCommand('first','restart_app'); assert.equal(commands.get('first').status,'running');
  await reporter.handleCommand('second','update_now'); assert.equal(commands.get('first').status,'failed'); assert.equal(commands.get('first').acked,true); assert.equal(commands.pendingResult().id,'second');
});
