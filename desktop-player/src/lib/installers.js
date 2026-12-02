'use strict';
// 운영체제별 업데이트 적용·복구 실행기.
// 실제 파일 교체·복구는 플레이어 밖의 프로그램이 한다 (플레이어가 실행 중인 파일은 바꿀 수 없으므로):
//  - Windows: 설치(NSIS 설치파일 /S /UPDATE), 이전 버전 복구(복구 에이전트 csp-agent.js rollback)
//  - macOS  : 설치·복구 모두 복구 에이전트 csp-agent.sh (apply / rollback)
// 공통 규칙
//  - 실행한 프로그램이 "시작됨" 신호(updates/installer.started 의 nonce)를 남긴 것을 확인한 뒤에만 플레이어가 종료한다
//  - 신호 전에 종료 코드로 끝나면(5 = 다른 설치 진행 중 등) 플레이어는 계속 송출하고 실패로 기록한다
//  - 이전 버전으로 되돌리기 전에 그 버전이 정상 송출을 확인했을 때 기록한 파일 목록(SHA-256)과 비교한다
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const kvfile = require('./kvfile');
const { computeManifest, verifyManifest } = require('./integrity');

const EXE_NAME = 'Clinic Signage Player.exe';
const MAC_EXE = 'Clinic Signage Player';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const EXIT_REASON = { 2: 'install_failed_restored', 3: 'agent_failed', 4: 'restore_verify_failed', 5: 'installer_busy', 6: 'installer_bad_args' };

function freeBytes(dir) {
  try { const s = fs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch (_) { return NaN; }
}
function writable(dir) { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch (_) { return false; } }
function fileSize(f) { try { return fs.statSync(f).size; } catch (_) { return 0; } }

/** 프로그램을 띄우고 "시작됨" 신호를 기다린다. 신호가 오면 resolve, 아니면 이유와 함께 reject */
async function spawnAndConfirm(cmd, args, { startedFile, nonce, timeoutMs = 30000, spawnImpl = spawn, log }) {
  try { fs.rmSync(startedFile, { force: true }); } catch (_) {}
  let exitInfo = null, spawnErr = null, child;
  try { child = spawnImpl(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }); }
  catch (e) { throw classifySpawnError(e); }
  child.on?.('error', (e) => { spawnErr = e; });
  child.on?.('exit', (code, signal) => { exitInfo = { code, signal }; });
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (kvfile.read(startedFile).nonce === nonce) { child.unref?.(); log?.('업데이트 실행기 시작 확인', path.basename(cmd)); return { pid: child.pid }; }
    if (spawnErr) throw classifySpawnError(spawnErr);
    if (exitInfo) throw Object.assign(new Error(EXIT_REASON[exitInfo.code] ? `${EXIT_REASON[exitInfo.code]}` : `installer_exit_${exitInfo.code ?? exitInfo.signal}`), { exitCode: exitInfo.code });
    await sleep(200);
  }
  try { process.kill(child.pid); } catch (_) {}
  throw new Error('installer_start_timeout');
}
function classifySpawnError(e) {
  const code = e && e.code;
  if (code === 'EACCES' || code === 'EPERM') return Object.assign(new Error('installer_blocked_by_security_software'), { code });
  if (code === 'ENOENT') return Object.assign(new Error('installer_missing'), { code });
  if (code === 'EBUSY') return Object.assign(new Error('installer_file_locked'), { code });
  return Object.assign(new Error(`installer_spawn_failed:${code || e?.message || e}`), { code });
}

function common({ dataDir, platform, log }) {
  const upd = path.join(dataDir, 'updates');
  const installedDir = path.join(dataDir, 'installed');
  const enc = platform === 'win32' ? 'utf16le' : 'utf8';
  const txnFile = path.join(upd, platform === 'win32' ? 'txn.ini' : 'txn.conf');
  const recoveryFile = path.join(upd, platform === 'win32' ? 'recovery.ini' : 'recovery.conf');
  const integrityFile = path.join(upd, platform === 'win32' ? 'integrity.ini' : 'integrity.conf');
  const manifestPath = (v) => path.join(installedDir, `${v}-${platform}.json`);
  return {
    upd, txnFile, recoveryFile, integrityFile, startedFile: path.join(upd, 'installer.started'),
    readTxn: () => kvfile.read(txnFile),
    writeTxn: (obj) => kvfile.write(txnFile, obj, enc),
    readRecovery: () => kvfile.read(recoveryFile),
    clearRecovery: () => { try { fs.rmSync(recoveryFile, { force: true }); } catch (_) {} },
    loadManifest: (v) => { try { return JSON.parse(fs.readFileSync(manifestPath(v), 'utf8')); } catch (_) { return null; } },
    saveManifest: (v, m) => { fs.mkdirSync(installedDir, { recursive: true }); const tmp = `${manifestPath(v)}.tmp`; fs.writeFileSync(tmp, JSON.stringify(m)); fs.renameSync(tmp, manifestPath(v)); },
    pruneManifests: (keep) => { try { for (const f of fs.readdirSync(installedDir)) if (!keep.some(v => f.startsWith(`${v}-`))) fs.rmSync(path.join(installedDir, f), { force: true }); } catch (_) {} },
    writeIntegrity: (obj) => kvfile.write(integrityFile, obj, enc),
    readIntegrity: () => kvfile.read(integrityFile),
    enc, log
  };
}

function windowsInstaller({ execPath, isPackaged, dataDir, log, spawnImpl = spawn, agentFile }) {
  const c = common({ dataDir, platform: 'win32', log });
  const instDir = path.dirname(execPath);
  const prevDir = `${instDir}.prev`;
  const sizes = (d) => ({ exe: fileSize(path.join(d, EXE_NAME)), asar: fileSize(path.join(d, 'resources', 'app.asar')) });
  return {
    ...c, instDir, prevDir, kind: 'win32',
    supported() {
      if (!isPackaged) return { ok: false, reason: 'not_packaged' };
      if (!fs.existsSync(path.join(instDir, 'Uninstall.exe'))) return { ok: false, reason: 'not_installed_by_setup' };
      if (!writable(path.dirname(instDir))) return { ok: false, reason: 'install_dir_not_writable' };
      if (!fs.existsSync(agentFile)) return { ok: false, reason: 'recovery_agent_missing' };
      return { ok: true };
    },
    freeBytes,
    async prepare(file) {
      let fd;
      try { fd = fs.openSync(file, 'r'); } catch (e) { throw new Error(e.code === 'EPERM' || e.code === 'EACCES' || e.code === 'EBUSY' ? 'file_blocked_by_security_software' : `prepare_open_failed:${e.code}`); }
      const head = Buffer.alloc(2);
      try { fs.readSync(fd, head, 0, 2, 0); } finally { fs.closeSync(fd); }
      if (head.toString('latin1') !== 'MZ') throw new Error('not_windows_executable');
      return { kind: 'nsis' };
    },
    async launchApply(file) {
      const nonce = crypto.randomBytes(12).toString('hex');
      return spawnAndConfirm(file, ['/S', '/UPDATE', `/PID=${process.pid}`, `/NONCE=${nonce}`], { startedFile: c.startedFile, nonce, spawnImpl, log });
    },
    async launchRollback() {
      const nonce = crypto.randomBytes(12).toString('hex');
      return spawnAndConfirm('wscript.exe', ['//B', '//Nologo', agentFile, 'rollback', `/PID=${process.pid}`, `/NONCE=${nonce}`], { startedFile: c.startedFile, nonce, spawnImpl, log });
    },
    async canRollback(toVersion) {
      if (!fs.existsSync(path.join(prevDir, EXE_NAME)) || !fs.existsSync(path.join(prevDir, 'resources', 'app.asar'))) return { ok: false, reason: 'no_previous' };
      const m = toVersion ? c.loadManifest(toVersion) : null;
      if (!m) return { ok: true, verified: false, reason: 'previous_not_recorded' };
      const r = await verifyManifest(prevDir, m);
      return r.ok ? { ok: true, verified: true } : { ok: false, reason: 'previous_damaged', detail: r.mismatches };
    },
    async recordInstalled(version) {
      const m = await computeManifest(instDir, { version });
      c.saveManifest(version, m);
      return m;
    },
    /** 복구 에이전트용 크기 정보 (현재/이전 버전) */
    refreshIntegrity(currentVersion, prevVersion) {
      const cur = c.loadManifest(currentVersion), prev = prevVersion ? c.loadManifest(prevVersion) : null;
      const pick = (m, rel, fallback) => (m && m.files && m.files[rel] ? m.files[rel].size : fallback);
      const s = sizes(instDir), p = fs.existsSync(prevDir) ? sizes(prevDir) : { exe: 0, asar: 0 };
      c.writeIntegrity({
        inst_version: currentVersion, inst_exe_size: pick(cur, EXE_NAME, s.exe), inst_asar_size: pick(cur, 'resources/app.asar', s.asar),
        prev_version: prevVersion || '', prev_exe_size: prev ? pick(prev, EXE_NAME, p.exe) : (p.exe || ''), prev_asar_size: prev ? pick(prev, 'resources/app.asar', p.asar) : (p.asar || '')
      });
    },
    prevExists: () => fs.existsSync(prevDir),
    async cleanupPrevious() { for (const d of [prevDir, `${instDir}.prev.old`, `${instDir}.failed`, `${instDir}.new`]) fs.rmSync(d, { recursive: true, force: true }); }
  };
}

function macInstaller({ execPath, isPackaged, dataDir, log, spawnImpl = spawn, exec = execFileSync, agentFile }) {
  const c = common({ dataDir, platform: 'darwin', log });
  const appBundle = path.resolve(execPath, '..', '..', '..');
  const parent = path.dirname(appBundle);
  const base = path.basename(appBundle, '.app');
  const staged = path.join(parent, `.${base}.update.app`);
  const stagedMark = path.join(parent, `.${base}.update.complete`);
  const prev = path.join(parent, `.${base}.prev.app`);
  const stagedManifest = path.join(c.upd, 'staged-manifest.json');
  const sizes = (d) => ({ exe: fileSize(path.join(d, 'Contents', 'MacOS', MAC_EXE)), asar: fileSize(path.join(d, 'Contents', 'Resources', 'app.asar')) });
  return {
    ...c, appBundle, staged, stagedMark, prev, kind: 'darwin',
    supported() {
      if (!isPackaged) return { ok: false, reason: 'not_packaged' };
      if (!appBundle.endsWith('.app')) return { ok: false, reason: 'not_app_bundle' };
      if (appBundle.includes('/AppTranslocation/')) return { ok: false, reason: 'app_translocated_move_to_applications' };
      if (!writable(parent)) return { ok: false, reason: 'app_folder_not_writable' };
      if (!fs.existsSync(agentFile)) return { ok: false, reason: 'recovery_agent_missing' };
      return { ok: true };
    },
    freeBytes,
    async prepare(file, payload) {
      const tmp = path.join(c.upd, 'extract');
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      exec('/usr/bin/ditto', ['-x', '-k', file, tmp], { timeout: 300000 });
      const found = fs.readdirSync(tmp).find(n => n.endsWith('.app'));
      if (!found) throw new Error('zip_has_no_app');
      const src = path.join(tmp, found);
      const ver = String(exec('/usr/bin/defaults', ['read', path.join(src, 'Contents', 'Info'), 'CFBundleShortVersionString'])).trim();
      if (ver !== payload.version) throw new Error(`bundle_version_mismatch:${ver}`);
      try { exec('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', src]); } catch (_) {}
      try { exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', src], { stdio: 'ignore' }); }
      catch (_) {
        exec('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', src], { stdio: 'ignore', timeout: 300000 });
        exec('/usr/bin/codesign', ['--verify', '--deep', '--strict', src], { stdio: 'ignore' });
      }
      fs.rmSync(stagedMark, { force: true });
      fs.rmSync(staged, { recursive: true, force: true });
      fs.renameSync(src, staged);
      fs.rmSync(tmp, { recursive: true, force: true });
      const m = await computeManifest(staged, { version: payload.version });
      fs.writeFileSync(stagedManifest, JSON.stringify(m));
      fs.writeFileSync(stagedMark, `version=${payload.version}\n`);
      return { kind: 'mac-app', staged, version: payload.version };
    },
    async launchApply(_file, prepared) {
      // 준비 후 교체 직전까지 바뀌지 않았는지 다시 확인 (P1-10)
      let m = null; try { m = JSON.parse(fs.readFileSync(stagedManifest, 'utf8')); } catch (_) {}
      const r = await verifyManifest(staged, m);
      if (!r.ok || !fs.existsSync(stagedMark)) throw new Error(`staged_app_changed:${(r.mismatches || [r.reason]).slice(0, 3).join(',')}`);
      if (prepared?.version && m.version !== prepared.version) throw new Error('staged_version_changed');
      const nonce = crypto.randomBytes(12).toString('hex');
      return spawnAndConfirm('/bin/bash', [agentFile, 'apply', String(process.pid), nonce], { startedFile: c.startedFile, nonce, spawnImpl, log });
    },
    async launchRollback() {
      const nonce = crypto.randomBytes(12).toString('hex');
      return spawnAndConfirm('/bin/bash', [agentFile, 'rollback', String(process.pid), nonce], { startedFile: c.startedFile, nonce, spawnImpl, log });
    },
    async canRollback(toVersion) {
      if (!fs.existsSync(path.join(prev, 'Contents', 'MacOS', MAC_EXE))) return { ok: false, reason: 'no_previous' };
      const m = toVersion ? c.loadManifest(toVersion) : null;
      if (!m) return { ok: true, verified: false, reason: 'previous_not_recorded' };
      const r = await verifyManifest(prev, m);
      return r.ok ? { ok: true, verified: true } : { ok: false, reason: 'previous_damaged', detail: r.mismatches };
    },
    async recordInstalled(version) { const m = await computeManifest(appBundle, { version }); c.saveManifest(version, m); return m; },
    refreshIntegrity(currentVersion, prevVersion) {
      const s = sizes(appBundle), p = fs.existsSync(prev) ? sizes(prev) : { exe: 0, asar: 0 };
      c.writeIntegrity({ inst_version: currentVersion, inst_exe_size: s.exe, inst_asar_size: s.asar, prev_version: prevVersion || '', prev_exe_size: p.exe || '', prev_asar_size: p.asar || '' });
    },
    prevExists: () => fs.existsSync(prev),
    async cleanupPrevious() { for (const d of [prev, path.join(parent, `.${base}.prev-old.app`), path.join(parent, `.${base}.failed.app`)]) fs.rmSync(d, { recursive: true, force: true }); }
  };
}

function unsupportedInstaller(reason, dataDir) {
  const c = common({ dataDir, platform: process.platform, log: null });
  return {
    ...c, kind: 'unsupported', supported: () => ({ ok: false, reason }), freeBytes,
    async prepare() { throw new Error(reason); }, async launchApply() { throw new Error(reason); },
    async canRollback() { return { ok: false, reason }; }, async launchRollback() { throw new Error(reason); },
    async recordInstalled() { return null; }, refreshIntegrity() {}, prevExists: () => false, async cleanupPrevious() {}
  };
}

function createInstaller(opts) {
  if (opts.platform === 'win32') return windowsInstaller(opts);
  if (opts.platform === 'darwin') return macInstaller(opts);
  return unsupportedInstaller('platform_not_supported', opts.dataDir);
}

module.exports = { createInstaller, windowsInstaller, macInstaller, unsupportedInstaller, spawnAndConfirm, EXE_NAME };
