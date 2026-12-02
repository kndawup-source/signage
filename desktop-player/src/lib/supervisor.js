'use strict';
// 자동 실행·비정상 종료 복구 장치 (1.2.3: 독립 복구 에이전트 기반)
//  - 에이전트 스크립트를 프로그램 폴더 밖(userData/agent)에 두고, 로그인·감시 장치는 항상 에이전트를 실행한다.
//    에이전트는 설치 상태(.prev/.new/트랜잭션)를 먼저 복구한 뒤 플레이어를 실행한다.
//  - Windows: HKCU Run → wscript csp-agent.js logon, 작업 스케줄러 5분 → wscript csp-agent.js watch
//  - macOS  : LaunchAgent → /bin/bash csp-agent.sh run (KeepAlive: 비정상 종료 시에만 재실행)
//  - 자동 실행 켜기/끄기와 앱 경로는 에이전트 설정 파일(agent.ini / agent.conf)로 즉시 반영된다.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile, spawn } = require('node:child_process');
const kvfile = require('./kvfile');

const TASK_NAME = 'ClinicSignagePlayerWatchdog';
const LAUNCH_LABEL = 'com.dasaft.clinicsignage.player';
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function watchdogTaskXml(agentPath) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Clinic Signage Player 자동 복구: 5분마다 설치 상태를 점검하고 플레이어가 꺼져 있으면 실행합니다.</Description></RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition><Interval>PT5M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>
      <StartBoundary>2025-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowHardTerminate>true</AllowHardTerminate>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <ExecutionTimeLimit>PT5M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>wscript.exe</Command><Arguments>//B //Nologo "${xmlEsc(agentPath)}" watch</Arguments></Exec></Actions>
</Task>
`;
}

function launchAgentPlist(agentPath) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LAUNCH_LABEL}</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>${xmlEsc(agentPath)}</string><string>run</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict></plist>
`;
}

const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout: 30000 }, (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || '') + String(stderr || '') })));
function writeIfChanged(file, data, mode) {
  let cur = null; try { cur = fs.readFileSync(file); } catch (_) {}
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (cur && cur.equals(buf)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buf, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
  return true;
}

function createSupervisor({ platform, dataDir, execPath, isPackaged, log, bundledAgentDir, setLoginItem, runImpl = run, spawnImpl = spawn, homeDir = os.homedir(), uid = process.getuid?.(), env = process.env }) {
  const stoppedFlag = path.join(dataDir, 'stopped.flag');
  const agentDir = path.join(dataDir, 'agent');
  const agentPath = path.join(agentDir, platform === 'win32' ? 'csp-agent.js' : 'csp-agent.sh');
  const appBundle = path.resolve(execPath, '..', '..', '..');
  function deployAgent() {
    const src = path.join(bundledAgentDir, platform === 'win32' ? 'csp-agent.js' : 'csp-agent.sh');
    return writeIfChanged(agentPath, fs.readFileSync(src), platform === 'win32' ? undefined : 0o755);
  }
  return {
    agentPath,
    markRunning() { try { fs.rmSync(stoppedFlag, { force: true }); } catch (_) {} },
    markUserStopped() { try { fs.writeFileSync(stoppedFlag, new Date().toISOString()); } catch (_) {} },
    deployAgent,
    async ensure(enabled) {
      if (!isPackaged) return { ok: false, reason: 'not_packaged' };
      if (platform === 'win32') {
        deployAgent();
        // 에이전트 설정: 설치 폴더·자동 실행 (꺼도 즉시 반영 — 로그인/감시 시 에이전트가 플레이어를 실행하지 않음)
        kvfile.write(path.join(agentDir, 'agent.ini'), { instdir: path.dirname(execPath), autostart: enabled ? 1 : 0 }, 'utf16le');
        for (const old of ['watchdog.vbs']) { try { fs.rmSync(path.join(dataDir, old), { force: true }); } catch (_) {} }
        setLoginItem?.(enabled, { path: 'wscript.exe', args: ['//B', '//Nologo', agentPath, 'logon'] });
        const xml = path.join(dataDir, 'watchdog-task.xml');
        fs.writeFileSync(xml, utf16(watchdogTaskXml(agentPath)));
        const r = await runImpl('schtasks', ['/Create', '/XML', xml, '/TN', TASK_NAME, '/F']);
        if (!r.ok) log?.('자동 복구 작업 등록 실패', r.out.trim().slice(0, 300));
        return { ok: r.ok, reason: r.ok ? null : 'schtasks_failed', agent: agentPath };
      }
      if (platform === 'darwin') {
        deployAgent();
        kvfile.write(path.join(agentDir, 'agent.conf'), { APP_PATH: appBundle, AUTOSTART: enabled ? 1 : 0 }, 'utf8');
        setLoginItem?.(false); // 로그인 항목 대신 LaunchAgent 사용 (중복 실행 방지)
        const dir = path.join(homeDir, 'Library', 'LaunchAgents');
        const plist = path.join(dir, `${LAUNCH_LABEL}.plist`);
        const changed = writeIfChanged(plist, launchAgentPlist(agentPath));
        const loaded = await runImpl('/bin/launchctl', ['print', `gui/${uid}/${LAUNCH_LABEL}`]);
        if (!loaded.ok) {
          const r = await runImpl('/bin/launchctl', ['bootstrap', `gui/${uid}`, plist]);
          if (!r.ok) log?.('LaunchAgent 등록 실패', r.out.trim().slice(0, 300));
          return { ok: r.ok, reason: r.ok ? null : 'launchctl_failed', agent: agentPath };
        }
        if (changed) {
          // 이미 등록된 이전 설정(1.2.2: 앱 직접 실행)을 새 설정으로 교체. 자신이 launchd 작업이면 교체 순간 재시작된다.
          const selfManaged = env.XPC_SERVICE_NAME === LAUNCH_LABEL;
          const cmd = `sleep 3; /bin/launchctl bootout gui/${uid}/${LAUNCH_LABEL}; /bin/launchctl bootstrap gui/${uid} "${plist.replace(/"/g, '\\"')}"`;
          if (selfManaged) { const c = spawnImpl('/bin/sh', ['-c', cmd], { detached: true, stdio: 'ignore' }); c.unref?.(); log?.('LaunchAgent 설정 교체 예약 (잠시 재시작)'); }
          else { await runImpl('/bin/launchctl', ['bootout', `gui/${uid}/${LAUNCH_LABEL}`]); await runImpl('/bin/launchctl', ['bootstrap', `gui/${uid}`, plist]); }
        }
        return { ok: true, agent: agentPath };
      }
      return { ok: false, reason: 'platform_not_supported' };
    }
  };
}

module.exports = { createSupervisor, watchdogTaskXml, launchAgentPlist, TASK_NAME, LAUNCH_LABEL };
