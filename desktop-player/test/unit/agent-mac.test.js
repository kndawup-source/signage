'use strict';
// macOS 복구 에이전트(src/agent/csp-agent.sh)를 실제 bash 로 실행한다 (launchctl/open/앱 실행 파일은 가짜).
// 각 단계 강제 종료(kill -9 = 전원 차단 모사) → 다음 실행 때 recover 결과, 폴더 잠금(mv 실패), 동시 실행, 복구 경로를 검증한다.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const kvfile = require('../../src/lib/kvfile');

const AGENT = path.join(__dirname, '../../src/agent/csp-agent.sh');
const EXE = 'Clinic Signage Player';

function setup({ autostart = 1 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentm-'));
  const apps = path.join(root, 'Applications'); fs.mkdirSync(apps);
  const data = path.join(root, 'data'); fs.mkdirSync(path.join(data, 'agent'), { recursive: true });
  const bin = path.join(root, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'launchctl'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'open'), `#!/bin/bash\necho "open $*" >> "${root}/launched"\n`, { mode: 0o755 });
  const APP = path.join(apps, `${EXE}.app`);
  fs.writeFileSync(path.join(data, 'agent', 'agent.conf'), `APP_PATH=${APP}\nAUTOSTART=${autostart}\n`);
  const P = { root, data, bin, APP, PREV: path.join(apps, `.${EXE}.prev.app`), NEXT: path.join(apps, `.${EXE}.update.app`), MARK: path.join(apps, `.${EXE}.update.complete`), FAILED: path.join(apps, `.${EXE}.failed.app`), PREV_OLD: path.join(apps, `.${EXE}.prev-old.app`) };
  return P;
}
function bundle(dir, version, root) {
  fs.mkdirSync(path.join(dir, 'Contents', 'MacOS'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'Contents', 'Resources'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Contents', 'MacOS', EXE), `#!/bin/bash\necho "exec ${version} $*" >> "${root}/launched"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'Contents', 'Resources', 'app.asar'), `asar-${version}`);
}
const ver = (dir) => { try { return fs.readFileSync(path.join(dir, 'Contents', 'Resources', 'app.asar'), 'utf8').replace('asar-', ''); } catch (_) { return null; } };
function run(P, args, env = {}) {
  const r = spawnSync('bash', [AGENT, ...args], { env: { ...process.env, PATH: `${P.bin}:${process.env.PATH}`, CSP_DATA_DIR: P.data, ...env }, encoding: 'utf8', timeout: 60000 });
  return r;
}
const txn = (P) => kvfile.read(path.join(P.data, 'updates', 'txn.conf'));
const launched = (P) => { try { return fs.readFileSync(path.join(P.root, 'launched'), 'utf8'); } catch (_) { return ''; } };
function staged(P, v) { bundle(P.NEXT, v, P.root); fs.writeFileSync(P.MARK, `version=${v}\n`); }

test('apply 정상: 시작 신호 → 교체 → 검증 → 새 버전 실행, 이전 버전 .prev 보존', () => {
  const P = setup(); bundle(P.APP, '1.2.3', P.root); bundle(P.PREV, '1.2.2', P.root); staged(P, '1.2.4');
  const r = run(P, ['apply', '0', 'n1']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(kvfile.read(path.join(P.data, 'updates', 'installer.started')).nonce, 'n1');
  assert.equal(ver(P.APP), '1.2.4');
  assert.equal(ver(P.PREV), '1.2.3');
  assert.equal(fs.existsSync(P.PREV_OLD), false);
  assert.equal(fs.existsSync(P.MARK), false);
  assert.equal(txn(P).state, 'installed');
  assert.match(launched(P), /--post-update/);
  assert.equal(fs.existsSync(path.join(P.data, 'updates', 'installer.lock.d')), false);
});

for (const [point, expectApp, expectPrev] of [
  ['before_swap', '1.2.3', '1.2.2'],
  ['after_swap_old', '1.2.3', '1.2.2'],
  ['after_swap_new', '1.2.4', '1.2.3']
]) {
  test(`apply 중 강제 종료(${point}) → 다음 실행 때 복구 → 정상 버전 실행`, () => {
    const P = setup(); bundle(P.APP, '1.2.3', P.root); bundle(P.PREV, '1.2.2', P.root); staged(P, '1.2.4');
    const r = run(P, ['apply', '0', 'n'], { CSP_CRASH_AT: point });
    assert.equal(r.signal, 'SIGKILL', '강제 종료 모사');
    const res = run(P, ['run']);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(ver(P.APP), expectApp);
    assert.equal(ver(P.PREV), expectPrev);
    for (const d of [P.FAILED, P.PREV_OLD]) assert.equal(fs.existsSync(d), false);
    assert.match(launched(P), new RegExp(`exec ${expectApp.replace(/\./g, '\\.')} --launchd`));
    assert.ok(['interrupted', 'recovered'].includes(txn(P).state), txn(P).state);
  });
}

test('apply: 현재 앱을 옮길 수 없음(잠김) → 기존 유지·이전 버전 원위치(종료 2)', () => {
  const P = setup(); bundle(P.APP, '1.2.3', P.root); bundle(P.PREV, '1.2.2', P.root); staged(P, '1.2.4');
  fs.writeFileSync(path.join(P.bin, 'mv'), `#!/bin/bash\nfor a in "$@"; do [ "$a" = "${P.APP}" ] && { echo locked >&2; exit 1; }; done\nexec /bin/mv "$@"\n`, { mode: 0o755 });
  const r = run(P, ['apply', '0', 'n']);
  assert.equal(r.status, 2);
  assert.equal(ver(P.APP), '1.2.3');
  assert.equal(ver(P.PREV), '1.2.2');
  assert.equal(txn(P).result, 'swap_current');
  assert.match(launched(P), /update-failed=swap_current/);
});

test('apply: 새 앱 교체 실패 → 이전(현재) 버전 원복 후 검증(종료 2)', () => {
  const P = setup(); bundle(P.APP, '1.2.3', P.root); staged(P, '1.2.4');
  fs.writeFileSync(path.join(P.bin, 'mv'), `#!/bin/bash\n[ "$1" = "${P.NEXT}" ] && exit 1\nexec /bin/mv "$@"\n`, { mode: 0o755 });
  const r = run(P, ['apply', '0', 'n']);
  assert.equal(r.status, 2);
  assert.equal(ver(P.APP), '1.2.3');
  assert.equal(txn(P).result, 'swap_new_restored');
});

test('apply: 준비 표시 없는 새 앱은 설치하지 않음(종료 2)', () => {
  const P = setup(); bundle(P.APP, '1.2.3', P.root); bundle(P.NEXT, '1.2.4', P.root);
  assert.equal(run(P, ['apply', '0', 'n']).status, 2);
  assert.equal(ver(P.APP), '1.2.3');
});

test('동시 실행 방지: 살아 있는 작업이 잠금 보유 → 거부(5), 죽은 잠금은 정리', () => {
  const P = setup(); bundle(P.APP, '1.2.3', P.root); staged(P, '1.2.4');
  const lock = path.join(P.data, 'updates', 'installer.lock.d'); fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'pid'), String(process.pid));
  assert.equal(run(P, ['apply', '0', 'n']).status, 5);
  fs.writeFileSync(path.join(lock, 'pid'), '999999');
  assert.equal(run(P, ['apply', '0', 'n']).status, 0);
});

test('rollback: 이전 버전으로 교체·검증 / 이전 버전 손상 시 거부', () => {
  let P = setup(); bundle(P.APP, '1.2.4', P.root); bundle(P.PREV, '1.2.3', P.root);
  fs.mkdirSync(path.join(P.data, 'updates'), { recursive: true });
  fs.writeFileSync(path.join(P.data, 'updates', 'integrity.conf'), `prev_asar_size=${'asar-1.2.3'.length}\n`);
  assert.equal(run(P, ['rollback', '0', 'r1']).status, 0);
  assert.equal(ver(P.APP), '1.2.3');
  assert.equal(txn(P).state, 'rolled_back');
  assert.match(launched(P), /--post-rollback/);
  P = setup(); bundle(P.APP, '1.2.4', P.root); bundle(P.PREV, '1.2.3', P.root);
  fs.mkdirSync(path.join(P.data, 'updates'), { recursive: true });
  fs.writeFileSync(path.join(P.data, 'updates', 'integrity.conf'), 'prev_asar_size=3\n');
  assert.equal(run(P, ['rollback', '0', 'r2']).status, 3);
  assert.equal(ver(P.APP), '1.2.4');
});

test('rollback 중 강제 종료(현재 앱을 옮긴 직후) → 다음 실행 때 이전 버전으로 완료', () => {
  const P = setup(); bundle(P.APP, '1.2.4', P.root); bundle(P.PREV, '1.2.3', P.root);
  run(P, ['rollback', '0', 'r'], { CSP_CRASH_AT: 'rollback_after_move_current' });
  assert.equal(fs.existsSync(P.APP), false);
  assert.equal(run(P, ['run']).status, 0);
  assert.equal(ver(P.APP), '1.2.3');
  assert.equal(fs.existsSync(P.FAILED), false);
});

test('run: 자동 실행 꺼짐이면 즉시 종료(0), 켜지면 실행 — 설정 파일 변경이 바로 반영', () => {
  const P = setup({ autostart: 0 }); bundle(P.APP, '1.2.3', P.root);
  assert.equal(run(P, ['run']).status, 0);
  assert.equal(launched(P), '');
  fs.writeFileSync(path.join(P.data, 'agent', 'agent.conf'), `APP_PATH=${P.APP}\nAUTOSTART=1\n`);
  run(P, ['run']);
  assert.match(launched(P), /exec 1\.2\.3 --launchd/);
});

test('run: 앱 위치가 바뀌면(설정 파일의 APP_PATH) 새 위치를 실행', () => {
  const P = setup(); const other = path.join(P.root, 'User Apps', `${EXE}.app`);
  bundle(other, '1.2.3', P.root);
  fs.writeFileSync(path.join(P.data, 'agent', 'agent.conf'), `APP_PATH=${other}\nAUTOSTART=1\n`);
  assert.equal(run(P, ['run']).status, 0);
  assert.match(launched(P), /exec 1\.2\.3/);
});

test('복구할 정상 버전이 없으면 실행하지 않고 결과 기록', () => {
  const P = setup(); fs.mkdirSync(P.NEXT, { recursive: true });
  fs.mkdirSync(path.join(P.data, 'updates'), { recursive: true });
  fs.writeFileSync(path.join(P.data, 'updates', 'txn.conf'), 'state=swap_new\n');
  assert.equal(run(P, ['run']).status, 0);
  assert.equal(launched(P), '');
  assert.equal(kvfile.read(path.join(P.data, 'updates', 'recovery.conf')).result, 'unrecoverable');
});
