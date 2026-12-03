'use strict';
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..', '..');
const WEB_ROOT = path.resolve(ROOT, '..');
const ELECTRON = require(path.join(ROOT, 'node_modules', 'electron'));
const CURRENT_VERSION = require(path.join(ROOT, 'package.json')).version;
const KEY = '33333333-3333-4333-8333-333333333333';

function makeMedia(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const colors = { a: 'red', b: 'blue', c: 'green' };
  for (const [n, col] of Object.entries(colors)) {
    const out = path.join(dir, `${n}.mp4`);
    if (fs.existsSync(out)) continue;
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=640x360:rate=25', '-f', 'lavfi', '-i', `color=c=${col}:size=640x360:duration=6`,
      '-filter_complex', "[0][1]blend=all_expr='A*0.6+B*0.4'", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'baseline', '-movflags', '+faststart', out]);
  }
  return dir;
}

const activeApps = new Set();
let portSeq = 17300 + Math.floor(Math.random() * 500);
class App {
  constructor({ userData, mediaDir, markerDir, env = {}, timing = {}, playlist, startOffline = false, breakPlayer = false, updaterTiming = {}, mode }) {
    this.port = portSeq++;
    this.userData = userData; this.markerDir = markerDir;
    const cfg = { webRoot: WEB_ROOT, mediaDir, markerDir, controlPort: this.port, playlist, startOffline, breakPlayer, mode };
    const t = { probeMs: 1500, loopMs: 2000, nativeRefreshMs: 20000, reportMs: 4000, updaterTickMs: 2000, boundaryWaitMs: 20000,
      watchdog: { frozenMs: 6000, endedMs: 6000, pausedMs: 8000, noVideoMs: 10000, healthyResetMs: 8000, stepWaitMs: [5000, 12000, 15000], relaunchMinIntervalMs: 3600000 },
      updater: { firstCheckDelayMs: [500, 1000], checkIntervalMs: 15000, checkJitterMs: 0, verifyTimeoutMs: 30000, verifyHealthyMs: 6000, verifyOfflineGraceMs: 10000, verifyOfflineMaxMs: 600000, applyRetryMs: 3000, failureBackoffMs: [2000, 2000, 2000, 2000], boundaryWaitMs: 15000, maxBytesPerSec: 1e12 },
      ...timing };
    t.updater = { ...t.updater, ...updaterTiming };
    this.logs = '';
    this.proc = spawn(ELECTRON, ['--no-sandbox', path.join(__dirname, 'harness.js')], {
      env: { ...process.env, E2E_CONFIG: JSON.stringify(cfg), CLINIC_SIGNAGE_E2E: '1', CLINIC_SIGNAGE_USER_DATA: userData,
        CLINIC_SIGNAGE_DEV_TIMING: JSON.stringify(t), CLINIC_SIGNAGE_E2E_APP_VERSION: CURRENT_VERSION, CLINIC_SIGNAGE_E2E_PLATFORM: 'win32', ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    this.proc.stdout.on('data', d => { this.logs += d; });
    this.proc.stderr.on('data', d => { this.logs += d; });
    activeApps.add(this);
    this.exited = new Promise(r => this.proc.on('exit', (code) => { this.exitCode = code; activeApps.delete(this); r(code); }));
  }
  ctl(route, body = {}) {
    return new Promise((resolve, reject) => {
      const data = JSON.stringify(body);
      const req = http.request({ host: '127.0.0.1', port: this.port, path: route, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, timeout: 20000 }, (res) => {
        let s = ''; res.on('data', d => { s += d; }); res.on('end', () => { try { const v = JSON.parse(s || 'null'); if (v && v.error && res.statusCode >= 400) reject(new Error(v.error)); else resolve(v); } catch (e) { reject(e); } });
      });
      req.on('error', reject); req.on('timeout', () => req.destroy(new Error('ctl timeout')));
      req.end(data);
    });
  }
  async ready(timeout = 30000) { return waitFor(async () => { try { return (await this.ctl('/info')).mode; } catch (_) { return null; } }, timeout, 'control server'); }
  exec(js) { return this.ctl('/exec', { js }); }
  probe() {
    return this.exec(`(() => { const v = document.querySelector('video.is-active') || document.querySelector('video');
      return { sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller), player: !!window.__CLINIC_SIGNAGE_PLAYER_ACTIVE__,
        src: v ? v.currentSrc : null, ct: v ? v.currentTime : null, paused: v ? v.paused : null, href: location.href }; })()`);
  }
  async playing(timeout = 30000) {
    let last = null;
    return waitFor(async () => {
      const p = await this.probe().catch(() => null);
      if (!p || !p.src) return null;
      const ok = last && last.src === p.src && p.ct > last.ct + 0.3 ? p : (last && last.src !== p.src && p.ct > 0 ? p : null);
      last = p;
      return ok;
    }, timeout, 'video playing');
  }
  async quit() { try { await this.ctl('/quit'); } catch (_) {} await Promise.race([this.exited, sleep(8000)]); if (this.exitCode === undefined) { this.proc.kill('SIGKILL'); await this.exited; } }
  kill() { this.proc.kill('SIGKILL'); return this.exited; }
}

async function cleanupApps() { await Promise.allSettled([...activeApps].map(app => app.quit())); }

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeout, what) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${what} (last: ${last && last.message ? last.message : JSON.stringify(last)})`);
}
function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function writeConfig(userData, cfg) {
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'player-config.json'), JSON.stringify({ baseUrl: 'https://signage.test', playerUrl: `https://signage.test/player.html?key=${KEY}`, deviceId: 'e2e-device-0123456789abcdef', autoStart: false, dailyReloadHour: 4, ...cfg }, null, 2));
}

module.exports = { App, waitFor, sleep, tmpDir, writeConfig, makeMedia, KEY, ROOT, WEB_ROOT, CURRENT_VERSION, cleanupApps };
