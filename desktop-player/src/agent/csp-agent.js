// Clinic Signage Player 복구 에이전트 (Windows Script Host · JScript, ES3)
//
// 플레이어 프로그램 폴더 밖(%APPDATA%\Clinic Signage Player\agent)에 있어 프로그램이 깨져도 동작한다.
//   logon   : 로그인 시 (HKCU Run) — 설치 상태 복구 후 플레이어 실행, 사용자 종료 표시 해제
//   watch   : 작업 스케줄러 5분마다 — 설치 상태 복구 후 플레이어가 꺼져 있으면 실행
//   recover : 설치 상태 복구만
//   rollback /PID=n /NONCE=x : 플레이어가 요청한 이전 버전 복구 (교체 → 검증 → 실패 시 원복)
//
// 설치 상태 = 프로그램 폴더(INST), INST.prev(이전 정상 버전), INST.new(설치 중 압축 해제), INST.failed(교체 중 밀어낸 폴더)
// 와 트랜잭션 파일 updates\txn.ini. 설치 도중 전원이 꺼져도 다음 로그인/5분 감시 때 정상 폴더를 되살린다.
// 종료 코드: 0 정상 · 3 복구 불가/실패(기존 유지) · 4 복원 검증 실패 · 5 다른 설치·복구 진행 중 · 6 인자 오류

var EXE = 'Clinic Signage Player.exe';
var REQUIRED = ['ffmpeg.dll','icudtl.dat','resources.pak','chrome_100_percent.pak','libEGL.dll','libGLESv2.dll','v8_context_snapshot.bin'];
var ACTIVE = { 'extracting': 1, 'swap_old': 1, 'swap_new': 1, 'verifying_files': 1, 'restoring': 1, 'rollback_swap': 1, 'rollback_restore': 1 };
var LOCK_STALE_MS = 10 * 60 * 1000;

function has(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
function trim(s) { return String(s).replace(/^\s+|\s+$/g, ''); }

function parseKv(text) {
  var out = {}, lines = String(text || '').split(/\r?\n/), i, m;
  for (i = 0; i < lines.length; i++) {
    m = /^\s*([A-Za-z0-9_.\-]+)\s*=(.*)$/.exec(lines[i]);
    if (m) out[m[1].toLowerCase()] = trim(m[2]);
  }
  return out;
}
function serializeKv(o) {
  var s = '', k;
  for (k in o) if (has(o, k) && o[k] !== undefined && o[k] !== null) s += k + '=' + String(o[k]).replace(/[\r\n]+/g, ' ') + '\r\n';
  return s;
}

// ---------------------------------------------------------------- Windows 호스트 (실제 실행)
function WinHost() {
  var fso = new ActiveXObject('Scripting.FileSystemObject');
  var sh = new ActiveXObject('WScript.Shell');
  var wmi = null, me = null;
  function W() { if (!wmi) wmi = GetObject('winmgmts:{impersonationLevel=impersonate}!\\\\.\\root\\cimv2'); return wmi; }
  function each(col, fn) { var e = new Enumerator(col); for (; !e.atEnd(); e.moveNext()) fn(e.item()); }
  function ownerSid(p) { try { var out = p.ExecMethod_('GetOwnerSid'); return String(out.Sid || ''); } catch (e) { return ''; } }
  this.fileExists = function (p) { return fso.FileExists(p); };
  this.dirExists = function (p) { return fso.FolderExists(p); };
  this.fileSize = function (p) { try { return fso.GetFile(p).Size; } catch (e) { return -1; } };
  this.mtime = function (p) { try { return new Date(fso.GetFile(p).DateLastModified).getTime(); } catch (e) { return 0; } };
  this.moveDir = function (a, b) { fso.MoveFolder(a, b); };
  this.deleteDir = function (p) { if (fso.FolderExists(p)) fso.DeleteFolder(p, true); };
  this.deleteFile = function (p) { if (fso.FileExists(p)) fso.DeleteFile(p, true); };
  this.moveFile = function (a, b) { fso.MoveFile(a, b); };
  this.ensureDir = function (p) { if (!fso.FolderExists(p)) { var parent = fso.GetParentFolderName(p); if (parent && !fso.FolderExists(parent)) this.ensureDir(parent); fso.CreateFolder(p); } };
  this.readText = function (p) {
    if (!fso.FileExists(p) || fso.GetFile(p).Size === 0) return '';
    var ts = fso.OpenTextFile(p, 1, false, -2); var t = ts.ReadAll(); ts.Close(); return t; // -2: BOM 으로 유니코드 판별
  };
  this.writeText = function (p, text) {
    var tmp = p + '.agent.tmp';
    var ts = fso.CreateTextFile(tmp, true, true); ts.Write(text); ts.Close();
    if (fso.FileExists(p)) fso.DeleteFile(p, true);
    fso.MoveFile(tmp, p);
  };
  this.createExclusive = function (p, text) {
    try { var ts = fso.CreateTextFile(p, false, true); ts.Write(text); ts.Close(); return true; } catch (e) { return false; }
  };
  this.appendText = function (p, text) { var ts = fso.OpenTextFile(p, 8, true, -1); ts.Write(text); ts.Close(); };
  this.now = function () { return new Date().getTime(); };
  this.sleep = function (ms) { WScript.Sleep(ms); };
  this.pidAlive = function (pid) {
    if (!(pid > 0)) return false;
    var n = 0; each(W().ExecQuery('SELECT ProcessId FROM Win32_Process WHERE ProcessId=' + Number(pid)), function () { n++; }); return n > 0;
  };
  // 이 에이전트를 실행한 사용자 SID·세션 (자기 wscript/cscript 프로세스를 명령줄 토큰으로 찾는다)
  this.identity = function (token) {
    if (me) return me;
    me = { sid: '', session: -1, pid: 0 };
    each(W().ExecQuery("SELECT ProcessId,SessionId,CommandLine FROM Win32_Process WHERE Name='wscript.exe' OR Name='cscript.exe'"), function (p) {
      if (me.pid) return;
      var cl = String(p.CommandLine || '');
      if (cl.indexOf(token) >= 0) { me.pid = p.ProcessId; me.session = p.SessionId; me.sid = ownerSid(p); }
    });
    return me;
  };
  // 플레이어 프로세스 목록 (실행 경로·세션·소유자 SID 포함). 판별은 Agent.matchApp 에서 한다.
  this.listProcesses = function () {
    var list = [];
    each(W().ExecQuery("SELECT ProcessId,SessionId,ExecutablePath FROM Win32_Process WHERE Name='" + EXE + "'"), function (p) {
      list.push({ pid: p.ProcessId, session: p.SessionId, path: String(p.ExecutablePath || ''), sid: ownerSid(p) });
    });
    return list;
  };
  this.kill = function (pid) { each(W().ExecQuery('SELECT * FROM Win32_Process WHERE ProcessId=' + Number(pid)), function (p) { try { p.Terminate(); } catch (e) {} }); };
  this.launch = function (exe, args) { sh.Run('"' + exe + '"' + (args ? ' ' + args : ''), 1, false); };
}

// ---------------------------------------------------------------- 에이전트
function Agent(H, dataDir, token) {
  this.H = H; this.data = dataDir; this.token = token;
  this.upd = dataDir + '\\updates';
  this.conf = parseKv(H.readText(dataDir + '\\agent\\agent.ini'));
  var inst = this.conf.instdir || '';
  this.P = { inst: inst, prev: inst + '.prev', next: inst + '.new', failed: inst + '.failed', prevOld: inst + '.prev.old' };
}
Agent.prototype.log = function (msg) {
  var H = this.H, f = this.upd + '\\agent.log';
  try {
    H.ensureDir(this.upd);
    if (H.fileSize(f) > 256 * 1024) { H.deleteFile(f + '.1'); try { H.moveFile(f, f + '.1'); } catch (e) { H.deleteFile(f); } }
    H.appendText(f, '[' + new Date(H.now()).toUTCString() + '] ' + msg + '\r\n');
  } catch (e) {}
};
Agent.prototype.readKv = function (name) { return parseKv(this.H.readText(this.upd + '\\' + name)); };
Agent.prototype.writeKv = function (name, o) { try { this.H.ensureDir(this.upd); this.H.writeText(this.upd + '\\' + name, serializeKv(o)); } catch (e) { this.log('write ' + name + ' failed: ' + e.message); } };
Agent.prototype.integrity = function () { return this.readKv('integrity.ini'); };
// 폴더가 실행 가능한 완전한 설치인지: 실행 파일 + app.asar (+ 설치 완료 표시, + 기록된 크기)
Agent.prototype.dirOk = function (d, needMarker, expectAsar, expectExe) {
  var H = this.H;
  if (!d || !H.dirExists(d)) return false;
  if (!H.fileExists(d + '\\' + EXE) || !H.fileExists(d + '\\resources\\app.asar')) return false;
  if (needMarker && !H.fileExists(d + '\\.csp-complete')) return false;
  var i, k, rec, rel, expected, marker = parseKv(H.readText(d + '\\.csp-complete'));
  for (i = 0; i < REQUIRED.length; i++) if (H.fileSize(d + '\\' + REQUIRED[i]) <= 0) return false;
  if (H.fileExists(d + '\\csp-install-files.ini')) {
    rec = parseKv(H.readText(d + '\\csp-install-files.ini'));
    if (rec.format !== '2' || rec.version !== marker.version || !(Number(rec.count) > REQUIRED.length) || Number(rec.count) > 10000) return false;
    for (i = 0; i < Number(rec.count); i++) {
      rel = rec['file_' + i + '_path']; expected = Number(rec['file_' + i + '_size']);
      if (!rel || /(^|[\\/])\.\.([\\/]|$)|[:*?]|^[\\/]/.test(rel) || !(expected >= 0) || H.fileSize(d + '\\' + rel.replace(/\//g,'\\')) !== expected) return false;
    }
    return true; // independent per-package record, not stale size data from an earlier transaction
  }
  if (marker.version) { var v = marker.version.split('.'); if (Number(v[0]) > 1 || (Number(v[0]) === 1 && (Number(v[1]) > 2 || (Number(v[1]) === 2 && Number(v[2]) >= 4)))) return false; }
  if (expectAsar > 0 && H.fileSize(d + '\\resources\\app.asar') !== expectAsar) return false;
  if (expectExe > 0 && H.fileSize(d + '\\' + EXE) !== expectExe) return false;
  return true;
};
Agent.prototype.instOk = function () { var g = this.integrity(); return this.dirOk(this.P.inst, false, Number(g.inst_asar_size) || 0, Number(g.inst_exe_size) || 0); };
Agent.prototype.prevOk = function () { var g = this.integrity(); return this.dirOk(this.P.prev, false, Number(g.prev_asar_size) || 0, Number(g.prev_exe_size) || 0); };
Agent.prototype.lockHeld = function () {
  var H = this.H, file = this.upd + '\\installer.lock';
  if (!H.fileExists(file)) return false;
  var l = this.readKv('installer.lock'), pid = Number(l.pid) || 0, at = Number(l.at) || H.mtime(file);
  if (pid > 0) return H.pidAlive(pid);
  return !at || H.now() - at < LOCK_STALE_MS;
};
Agent.prototype.acquire = function () {
  var H = this.H, file = this.upd + '\\installer.lock', me = H.identity(this.token), l, suffix;
  if (!(me.pid > 0)) return false;
  H.ensureDir(this.upd);
  if (H.fileExists(file)) {
    try { l = this.readKv('installer.lock'); } catch (e) { return false; }
    var mtime = H.mtime(file);
    var pid = Number(l.pid) || 0, ageAt = Number(l.at) || mtime;
    if (pid > 0 ? H.pidAlive(pid) : (!ageAt || H.now() - ageAt < LOCK_STALE_MS)) return false;
    // Rename to a unique tombstone without replacement. A competing stale-lock reclaimer
    // cannot rename a newly acquired lock to the same already-existing tombstone.
    suffix = l.nonce || (l.pid || '0') + '-' + (l.at || (pid ? 'legacy' : mtime));
    if (!/^[A-Za-z0-9_-]+$/.test(suffix)) return false;
    try { H.moveFile(file, file + '.stale.' + suffix); } catch (e) { return false; }
  }
  var nonce = String(me.pid) + '-' + H.now() + '-' + Math.floor(Math.random() * 1000000000);
  if (!H.createExclusive(file, serializeKv({ owner: 'agent', pid: me.pid, at: H.now(), nonce: nonce }))) return false;
  l = this.readKv('installer.lock');
  if (l.owner !== 'agent' || Number(l.pid) !== me.pid || l.nonce !== nonce) return false;
  this.lockNonce = nonce;
  return true;
};
Agent.prototype.release = function () {
  try { if (this.lockNonce && this.readKv('installer.lock').nonce === this.lockNonce) this.H.deleteFile(this.upd + '\\installer.lock'); } catch (e) {}
  this.lockNonce = null;
};
Agent.prototype.move = function (a, b, tries) {
  var H = this.H, i;
  for (i = 0; i < (tries || 1); i++) {
    try { H.moveDir(a, b); return true; } catch (e) { this.log('move failed ' + a + ' -> ' + b + ' (' + (e.message || e) + ')'); }
    if (i + 1 < (tries || 1)) H.sleep(1500);
  }
  return false;
};
Agent.prototype.rm = function (d) { try { this.H.deleteDir(d); return !this.H.dirExists(d); } catch (e) { this.log('delete failed ' + d + ' (' + (e.message || e) + ')'); return false; } };

// 설치 상태 복구. 반환: ok | restored_previous | restored_new | unrecoverable | restore_verify_failed | skipped_busy | not_configured
Agent.prototype.recover = function () {
  var H = this.H, P = this.P, txn, result = 'ok', before;
  if (!P.inst) return 'not_configured';
  if (!this.acquire()) return 'skipped_busy';
  try { return this.recoverLocked(); } finally { this.release(); }
};
Agent.prototype.recoverLocked = function () {
  var H = this.H, P = this.P, txn, result = 'ok', before;
  txn = this.readKv('txn.ini'); before = txn.state || '';
  // Never touch a running player. A committed install can be inspected on its next launch.
  if (this.appRunning()) return 'ok';
  if (!this.instOk()) {
    this.log('install folder not usable (txn=' + before + ')');
    var candidate = this.prevOk() ? P.prev : this.dirOk(P.next, true, 0, 0) ? P.next : this.dirOk(P.failed, false, 0, 0) ? P.failed : this.dirOk(P.prevOld, false, 0, 0) ? P.prevOld : null;
    var from = candidate === P.next ? 'restored_new' : 'restored_previous';
    if (!candidate) result = 'unrecoverable';
    else {
      if (H.dirExists(P.inst)) {
        var quarantine = H.dirExists(P.failed) ? P.failed + '.' + H.now() + '.' + this.lockNonce : P.failed;
        if (!this.move(P.inst, quarantine, 5)) result = 'restore_verify_failed';
      }
      if (result === 'ok') {
        var moved = this.move(candidate, P.inst, 5);
        var valid = moved && (candidate === P.prev ? this.prevOkAt(P.inst) : this.dirOk(P.inst, candidate === P.next, 0, 0));
        result = valid ? from : 'restore_verify_failed';
        if (valid) {
          var g = this.integrity();
          g.inst_exe_size = H.fileSize(P.inst + '\\' + EXE);
          g.inst_asar_size = H.fileSize(P.inst + '\\resources\\app.asar');
          g.inst_version = parseKv(H.readText(P.inst + '\\.csp-complete')).version || '';
          this.writeKv('integrity.ini', g);
        }
      }
    }
    this.log('recover result: ' + result);
  }
  if (this.instOk()) {
    // Recover the older backup if needed, but never discard other candidates here.
    if (!H.dirExists(P.prev) && this.dirOk(P.prevOld, false, 0, 0)) this.move(P.prevOld, P.prev, 3);
  }
  if (has(ACTIVE, before)) {
    txn.state = result === 'ok' ? 'interrupted' : 'recovered';
    txn.recovered_result = result; txn.recovered_at = H.now(); txn.recovered_from = before;
    this.writeKv('txn.ini', txn);
  }
  if (result !== 'ok' || has(ACTIVE, before)) this.writeKv('recovery.ini', { result: result, at: H.now(), txn_before: before });
  return result;
};

Agent.prototype.launchApp = function (args) {
  var exe = this.P.inst + '\\' + EXE;
  if (!this.H.fileExists(exe)) { this.log('launch skipped: exe missing'); return false; }
  this.H.launch(exe, args || '');
  return true;
};
// 같은 사용자(SID)·같은 로그인 세션·같은 설치 경로의 플레이어만 "실행 중"으로 본다
Agent.prototype.matchApp = function () {
  var ident = this.H.identity(this.token), target = String(this.P.inst + '\\' + EXE).toLowerCase();
  var all = this.H.listProcesses(), out = [], i, p;
  for (i = 0; i < all.length; i++) {
    p = all[i];
    if (String(p.path || '').toLowerCase() !== target) continue;
    if (ident.session >= 0 && p.session !== ident.session) continue;
    if (ident.sid && p.sid !== ident.sid) continue;
    out.push(p.pid);
  }
  return out;
};
Agent.prototype.appRunning = function () { return this.matchApp().length > 0; };

Agent.prototype.ensureRunning = function (mode) {
  if (!this.P.inst) return 6;
  if (!this.acquire()) return 0;
  try {
    var r = this.recoverLocked();
    if (r === 'unrecoverable' || r === 'restore_verify_failed') return 3;
    if (this.conf.autostart === '0') return 0;
    if (mode === 'logon') this.H.deleteFile(this.data + '\\stopped.flag');
    else if (this.H.fileExists(this.data + '\\stopped.flag')) return 0;
    if (this.appRunning()) return 0;
    if (!this.instOk()) { this.log('player not started: no usable installation'); return 3; }
    this.log('starting player (' + mode + ', recover=' + r + ')');
    this.launchApp(mode === 'logon' ? '' : '--watchdog-start');
    return 0;
  } finally { this.release(); }
};

// 플레이어가 요청한 이전 버전 복구
Agent.prototype.rollback = function (pid, nonce) {
  var H = this.H, P = this.P, i, txn;
  if (!P.inst) return 6;
  if (!this.acquire()) { this.log('rollback refused: busy'); return 5; }
  this.writeKv('installer.started', { nonce: nonce, at: H.now(), mode: 'rollback' });
  try {
    for (i = 0; i < 60 && pid > 0 && H.pidAlive(pid); i++) H.sleep(1000);
    var procs = this.matchApp();
    for (i = 0; i < procs.length; i++) H.kill(procs[i]);
    if (procs.length) H.sleep(1500);
    txn = this.readKv('txn.ini');
    txn.state = 'rollback_swap'; txn.at = H.now(); this.writeKv('txn.ini', txn);
    if (!this.prevOk()) {
      txn.state = 'rollback_failed'; txn.result = 'no_valid_previous'; this.writeKv('txn.ini', txn);
      this.log('rollback: previous version missing or damaged');
      this.release(); this.launchApp('--update-failed=rollback_unavailable'); return 3;
    }
    // Keep an earlier candidate rather than deleting it before a successful rollback.
    if (H.dirExists(P.failed) && !this.move(P.failed, P.failed + '.' + H.now() + '.' + this.lockNonce, 3)) { this.release(); this.launchApp('--update-failed=rollback_locked'); return 3; }
    if (!this.move(P.inst, P.failed, 10)) {
      txn.state = 'rollback_failed'; txn.result = 'current_locked'; this.writeKv('txn.ini', txn);
      this.release(); this.launchApp('--update-failed=rollback_locked'); return 3;
    }
    if (!this.move(P.prev, P.inst, 10) || !this.prevOkAt(P.inst)) {
      // 원복: 밀어낸 현재 버전을 되돌리고 검증
      txn.state = 'rollback_restore'; this.writeKv('txn.ini', txn);
      if (H.dirExists(P.inst) && !this.dirOk(P.inst, false, 0, 0)) { this.rm(P.inst); }
      if (H.dirExists(P.inst)) this.move(P.inst, P.prev, 3);
      var restored = this.move(P.failed, P.inst, 10) && this.dirOk(P.inst, false, 0, 0);
      txn.state = 'rollback_failed'; txn.result = restored ? 'swap_failed_restored' : 'restore_verify_failed'; this.writeKv('txn.ini', txn);
      this.log('rollback failed: ' + txn.result);
      this.release(); this.launchApp('--update-failed=rollback_' + txn.result); return restored ? 3 : 4;
    }
    var g = this.integrity();
    g.inst_exe_size = H.fileSize(P.inst + '\\' + EXE); g.inst_asar_size = H.fileSize(P.inst + '\\resources\\app.asar');
    g.inst_version = parseKv(H.readText(P.inst + '\\.csp-complete')).version || g.prev_version || '';
    this.writeKv('integrity.ini', g);
    // Keep the displaced folder until successful playback has been confirmed.
    txn.state = 'rolled_back'; txn.result = 'ok'; txn.at = H.now(); this.writeKv('txn.ini', txn);
    this.log('rollback done');
    this.release(); this.launchApp('--post-rollback'); return 0;
  } catch (e) {
    this.log('rollback exception: ' + (e.message || e));
    this.release();
    this.recover();
    this.launchApp('--update-failed=rollback_exception');
    return 3;
  }
};
// 복구 후 설치 폴더가 이전 버전의 기록된 크기와 같은지
Agent.prototype.prevOkAt = function (d) { var g = this.integrity(); return this.dirOk(d, false, Number(g.prev_asar_size) || 0, Number(g.prev_exe_size) || 0); };

function argValue(args, name) {
  var i, p = '/' + name.toUpperCase() + '=';
  for (i = 0; i < args.length; i++) if (String(args[i]).toUpperCase().indexOf(p) === 0) return String(args[i]).substring(p.length);
  return '';
}
function main(H, args, scriptPath) {
  var mode = String(args[0] || 'watch').toLowerCase();
  var agentDir = scriptPath.substring(0, scriptPath.lastIndexOf('\\'));
  var dataDir = agentDir.substring(0, agentDir.lastIndexOf('\\'));
  var token = argValue(args, 'NONCE') || scriptPath;
  var a = new Agent(H, dataDir, token);
  if (mode === 'logon' || mode === 'watch') return a.ensureRunning(mode);
  if (mode === 'recover') { var r = a.recover(); return r === 'ok' || r === 'restored_previous' || r === 'restored_new' || r === 'skipped_busy' ? 0 : (r === 'restore_verify_failed' ? 4 : 3); }
  if (mode === 'rollback') return a.rollback(Number(argValue(args, 'PID')) || 0, argValue(args, 'NONCE'));
  return 6;
}

if (typeof __CSP_TEST_HOST__ === 'undefined') {
  var wargs = [], wi;
  for (wi = 0; wi < WScript.Arguments.length; wi++) wargs.push(WScript.Arguments(wi));
  if (!argValue(wargs, 'NONCE')) {
    var mode = String(wargs[0] || 'watch').toLowerCase();
    if (mode !== 'watch' && mode !== 'logon' && mode !== 'recover') WScript.Quit(6);
    var uid = 'watch-' + new Date().getTime() + '-' + Math.floor(Math.random() * 1000000000);
    var shell = new ActiveXObject('WScript.Shell');
    WScript.Quit(shell.Run('"' + WScript.FullName + '" //B //Nologo "' + WScript.ScriptFullName + '" ' + mode + ' /NONCE=' + uid, 0, true));
  }
  WScript.Quit(main(new WinHost(), wargs, WScript.ScriptFullName));
}
