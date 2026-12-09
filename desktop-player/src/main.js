'use strict';
/*
 * Clinic Signage Player 1.2.12 — Windows / macOS 설치형 TV 송출 앱
 *
 * 웹 플레이어(player.html)를 전체화면으로 띄우고, 24시간 무인 송출에 필요한 일을 맡는다.
 *  - 재생·오프라인 캐시·웹 콘텐츠 업데이트: 웹 플레이어(서비스워커)가 그대로 담당
 *  - 이 앱: 자동 실행/비정상 종료 복구, 실제 영상 재생 감시, 모니터 연결 변화 대응, 정기 새로고침(서비스워커 유지),
 *           프로그램 자체 자동 업데이트(서명 확인·복구), 중앙 관리자 화면으로 상태 보고·원격 명령
 *
 * 단축키 (TV 모니터 하나만 쓰는 PC — 듀얼 모니터 PC에서는 업무 화면 방해를 막기 위해 트레이 메뉴 사용)
 *   Ctrl+Shift+F12 설정 · Ctrl+Shift+R 새로고침 · Ctrl+Shift+Q 종료   (mac: Ctrl 대신 Cmd)
 *
 * 명령줄
 *   --player-url="https://.../player.html?key=UUID" | --key=UUID [--base-url=https://...]
 *   --display-index=N  --no-autostart  --reset  --update-manifest-url=https://...
 */
const { app, BrowserWindow, ipcMain, powerSaveBlocker, session, screen, Menu, Tray, nativeImage, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');

const { createLogger } = require('./lib/logger');
const { createJsonStore } = require('./lib/store');
const urls = require('./lib/urls');
const displays = require('./lib/displays');
const presentation = require('./lib/presentation');
const { PROBE_SCRIPT, nudgeScript, PlaybackWatchdog, expectsPlayback, atVideoBoundary, isEmergency } = require('./lib/watchdog');
const { createCommandStore, evaluateCommand } = require('./lib/commands');
const { Updater } = require('./lib/updater');
const { createInstaller } = require('./lib/installers');
const { createSupervisor } = require('./lib/supervisor');
const { StatusReporter } = require('./lib/reporter');
const { normalizeKey, selectTrustedKeys } = require('./lib/update-manifest');

// ---- 개발/테스트 전용 설정 (패키징된 앱에서는 무시) ------------------------------
const DEV = !app.isPackaged;
if (DEV && process.env.CLINIC_SIGNAGE_USER_DATA) app.setPath('userData', process.env.CLINIC_SIGNAGE_USER_DATA);
let TIMING = {};
if (DEV && process.env.CLINIC_SIGNAGE_DEV_TIMING) { try { TIMING = JSON.parse(process.env.CLINIC_SIGNAGE_DEV_TIMING); } catch (_) {} }

const DATA_DIR = app.getPath('userData');
// 개발/테스트 전용: 버전 바꿔 실행(업데이트 후 재시작 흉내). 패키징된 앱은 항상 package.json 버전
const APP_VERSION = (DEV && process.env.CLINIC_SIGNAGE_E2E_APP_VERSION) || app.getVersion();
const MOD = process.platform === 'darwin' ? 'Cmd' : 'Ctrl';
const HINT_TEXT = `설정 ${MOD}+Shift+F12  ·  새로고침 ${MOD}+Shift+R  ·  종료 ${MOD}+Shift+Q`;
const LOCAL_PAGES = ['setup.html', 'offline.html', 'pairing.html', 'selftest.html', 'stopped.html'];
const RETRY_MS = 15000;
const PROBE_MS = TIMING.probeMs || 15000;
const LOOP_MS = TIMING.loopMs || 30000;
const UNRESPONSIVE_GRACE_MS = 30000;
const NATIVE_REFRESH_MS = TIMING.nativeRefreshMs || 10 * 60 * 1000;
const MEMORY_LIMIT_MB = 1200;
const BOUNDARY_WAIT_MS = TIMING.boundaryWaitMs || 10 * 60 * 1000;
const HINT_MS = 10000;
const STARTED_AT = Date.now();

const log = createLogger({ dir: path.join(DATA_DIR, 'logs'), echo: DEV });

// ---- 설정 ------------------------------------------------------------------
function defaultConfig() {
  return {
    playerUrl: '', disconnected: false, revokedKey: '', localStopped: false, baseUrl: urls.DEFAULT_BASE_URL, deviceId: '', autoStart: true, dailyReloadHour: 4, displayIndex: 0,
    display: null, presentationMode: 'background', updateHour: 3, updateManifestUrl: '', disableGpu: false, lastRelaunchAt: 0
  };
}
const configStore = createJsonStore(path.join(DATA_DIR, 'player-config.json'), defaultConfig);
const readConfig = () => configStore.read();
const writeConfig = (cfg) => configStore.write(cfg);

/** v1.2.1 설정을 1.2.2 형식으로 올린다 (TV 연결 정보는 그대로 보존, http 주소는 https 로) */
function migrateConfig() {
  const cfg = readConfig();
  let changed = false;
  const fixUrl = (field, normalize) => {
    if (!cfg[field]) return;
    const up = urls.upgradeLegacyUrl(cfg[field]);
    try { const n = normalize(up); if (n !== cfg[field]) { log('주소 보정', field, cfg[field], '→', n); cfg[field] = n; changed = true; } }
    catch (e) { log('잘못된 저장 주소 — 무시', field, e.message); if (field === 'baseUrl') { cfg.baseUrl = urls.DEFAULT_BASE_URL; changed = true; } }
  };
  fixUrl('baseUrl', urls.normalizeBaseUrl);
  fixUrl('playerUrl', (v) => urls.normalizePlayerUrl(v, cfg.baseUrl));
  if (cfg.pendingPairing && cfg.pendingPairing.playerUrl !== cfg.playerUrl) { delete cfg.pendingPairing; changed = true; }
  if (changed) writeConfig(cfg);
}

if (readConfig().disableGpu) app.disableHardwareAcceleration();

// ---- Chromium 플래그: 무인 자동재생 + 백그라운드 스로틀 방지 -----------------
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
if (process.platform === 'win32') app.setAppUserModelId('com.dasaft.clinicsignage.player');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// ---- 상태 ------------------------------------------------------------------
let mainWindow = null;
let tray = null;
let allowQuit = false;
let lastFullMode = 'background';
let windowBounds = null;
let placing = false;
let userHidden = false; // session only: restart restores normal output
let cursorQueue = Promise.resolve();
let pairingGeneration = 0;
let revokedInSession = '';
let mode = 'player'; // player | setup | offline | pairing
let retryTimer = null, unresponsiveTimer = null, probeTimer = null, loopTimer = null, updaterTimer = null, displayTimer = null;
let confirmTimer = null, confirmBusy = false;
let blockerId = null;
let startupHintShown = false, lastHintAt = 0;
let supabaseConfigCache = null;
let workstation = false;          // 모니터가 2대 이상 → 업무 화면을 방해하지 않는 모드
let displayState = { found: true, reason: 'init', label: '', count: 0 };
let lastSample = null, lastWatch = null, lastAction = null, lastActionAt = null;
// 서버 기준 송출 여부. 마지막 요청 시각과 마지막 성공 시각을 분리한다 (요청만 하고 실패한 것을 최신 정보로 보지 않도록)
let serverExpect = { value: null, lastRequestAt: 0, lastSuccessAt: 0, room: null };
let selfTest = { ok: null, at: 0, detail: null, running: false };
let recordedCheckAt = 0;
let online = true, lastOnlineChangeAt = Date.now();
let dailyDueAt = 0, dailyWaitStartedAt = 0, lastDailyReloadAt = null, pendingSoftReload = null;
let lastLoadAt = 0, pageLoaded = false;
let gpuCrashes = [];
let recoveries = [];
let supervisorState = { ok: null, reason: null };
let memoryMb = null;

const watchdog = new PlaybackWatchdog({ ...(TIMING.watchdog || {}), lastRelaunchAt: readConfig().lastRelaunchAt });

// ---- 서버 통신 ----------------------------------------------------------------
async function fetchText(url, opts = {}, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await net.fetch(url, { ...opts, signal: ctrl.signal, cache: 'no-store' }); // 시스템 프록시 설정을 따른다
    const text = await r.text();
    return { ok: r.ok, status: r.status, text };
  } finally { clearTimeout(t); }
}
/** 서버의 js/config.js 에서 Supabase 주소/공개 키를 읽는다 (서버 설정을 한 곳에서만 관리) */
async function supabaseConfig() {
  const base = urls.normalizeBaseUrl(readConfig().baseUrl);
  if (supabaseConfigCache && supabaseConfigCache.base === base && Date.now() - supabaseConfigCache.at < 3600000) return supabaseConfigCache;
  const r = await fetchText(`${base}/js/config.js?t=${Date.now()}`);
  if (!r.ok) throw new Error(`server_http_${r.status}`);
  const url = /supabaseUrl\s*:\s*['"](https:\/\/[^'"]+)['"]/.exec(r.text)?.[1];
  const key = /supabaseAnonKey\s*:\s*['"]([^'"]+)['"]/.exec(r.text)?.[1];
  if (!url || !key) throw new Error('server_config_missing');
  supabaseConfigCache = { base, url: url.replace(/\/+$/, ''), key, at: Date.now() };
  return supabaseConfigCache;
}
async function rpc(fn, body) {
  const c = await supabaseConfig();
  const r = await fetchText(`${c.url}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: c.key, Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (r.status === 404) throw new Error('server_not_ready');
  if (!r.ok) throw new Error(`rpc_http_${r.status}`);
  return r.text ? JSON.parse(r.text) : null;
}
function deviceId() {
  const cfg = readConfig();
  if (/^[A-Za-z0-9_-]{16,64}$/.test(cfg.deviceId || '')) return cfg.deviceId;
  cfg.deviceId = crypto.randomBytes(24).toString('base64url');
  writeConfig(cfg);
  return cfg.deviceId;
}
function playerOrigin() { return urls.originOf(readConfig().playerUrl) || urls.normalizeBaseUrl(readConfig().baseUrl); }

/** 서버 연결 확인 (작은 정적 파일) */
async function serverReachable() {
  try { const r = await fetchText(`${playerOrigin()}/player-release.json?t=${Date.now()}`, {}, 6000); return r.ok; }
  catch (_) { return false; }
}

/** 서버 기준 "지금 영상이 나와야 하는지" (일시정지·운영시간 외 구분용) */
async function confirmServerRevocation(key) {
  if (!key || key !== urls.keyFromPlayerUrl(readConfig().playerUrl)) return false;
  try {
    const result = await rpc('player_key_revocation_status', { p_key: key });
    if (result?.status !== 'revoked' || key !== urls.keyFromPlayerUrl(readConfig().playerUrl)) return false;
    revokeConnection(key); return true;
  } catch (_) { return false; }
}
async function refreshServerExpectation(force = false) {
  const target = readConfig().playerUrl;
  const key = urls.keyFromPlayerUrl(target);
  const generation = pairingGeneration;
  if (!key) return;
  if (!force && Date.now() - serverExpect.lastRequestAt < 60000) return;
  serverExpect.lastRequestAt = Date.now();
  try {
    const r = await fetchText(`${playerOrigin()}/api/native-playlist`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) }, 10000);
    if (target !== readConfig().playerUrl || generation !== pairingGeneration) return;
    if (!r.ok) {
      if (r.status === 404) { await confirmServerRevocation(key); }
      // Missing or failed endpoint is not a positive server response.
      return;
    }
    const data = JSON.parse(r.text);
    serverExpect = { ...serverExpect, value: expectsPlayback(data), lastSuccessAt: Date.now(), room: { paused: !!data.room?.paused, mode: String(data.mode || ''), count: Array.isArray(data.playlist) ? data.playlist.length : 0 } };
  } catch (_) { /* 실패: 마지막 성공 값 유지, 오래되면 아래 expectValue()가 모름(null)으로 본다 */ }
}
/** 마지막 성공이 30분 이내일 때만 서버 판단을 믿는다 */
function expectValue() { return Date.now() - serverExpect.lastSuccessAt <= 30 * 60 * 1000 ? serverExpect.value : null; }
/** 서버와 최근(15분) 통신 성공 여부 — 상태 보고 또는 송출 정보 */
function serverOnline() {
  const recent = (t) => t && Date.now() - t <= 15 * 60 * 1000;
  return !!(recent(serverExpect.lastSuccessAt) || recent(reporter?.lastSuccessAt));
}

/** 로컬 영상 디코딩 자가 시험 (숨은 창에서 프로그램에 든 짧은 H.264 영상을 실제로 재생) */
function runSelfTest() {
  if (selfTest.running) return Promise.resolve(selfTest.ok);
  selfTest.running = true;
  return new Promise((resolve) => {
    let win = null, done = false, timer = null;
    const finish = (ok, detail) => {
      if (done) return; done = true;
      clearTimeout(timer);
      ipcMain.removeHandler('selftest:result');
      try { win?.destroy(); } catch (_) {}
      selfTest = { ok, at: Date.now(), detail, running: false };
      log('재생 자가 시험', ok ? '성공' : '실패', detail);
      resolve(ok);
    };
    try { ipcMain.removeHandler('selftest:result'); } catch (_) {}
    ipcMain.handle('selftest:result', (event, r) => { if (fromLocalPage(event)) finish(!!r?.ok, String(r?.detail || '').slice(0, 80)); });
    try {
      win = new BrowserWindow({ show: false, width: 200, height: 120, paintWhenInitiallyHidden: true, skipTaskbar: true, focusable: false,
        webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
      win.loadFile(path.join(__dirname, 'selftest.html')).catch(() => finish(false, 'load_failed'));
    } catch (e) { finish(false, `window_failed:${e.message}`); }
    timer = setTimeout(() => finish(false, 'timeout'), 20000);
  });
}

// ---- 모니터 ------------------------------------------------------------------
function currentTarget() {
  const all = screen.getAllDisplays();
  const primaryId = screen.getPrimaryDisplay().id;
  const cfg = readConfig();
  const r = displays.chooseTarget(all, cfg.display, primaryId, cfg.displayIndex);
  workstation = all.length > 1;
  displayState = { found: !!r.display, reason: r.reason, label: r.display ? String(r.display.label || `${r.display.size.width}×${r.display.size.height}`) : '', count: all.length };
  return r.display;
}
function saveDisplaySelection(index) {
  const all = screen.getAllDisplays();
  const snap = displays.snapshot(all, screen.getPrimaryDisplay().id, index);
  const cfg = readConfig();
  cfg.display = snap; cfg.displayIndex = snap ? snap.index : 0;
  writeConfig(cfg);
}
/** 송출 창을 대상 모니터에 맞춘다. 대상 모니터가 없으면 다른(업무용) 모니터를 덮지 않도록 숨긴다 */
function placeWindow(reveal = false) {
  if (!mainWindow || mode === 'setup') return;
  const target = currentTarget();
  if (!target && mainWindow.isVisible()) log('송출 모니터 없음 → 창 숨김', displayState.reason);
  placing = true;
  try { presentation.place(mainWindow, {
    target, workstation, platform: process.platform, preference: readConfig().presentationMode,
    hidden: ['disconnected','starting'].includes(mode) || ((mode === 'stopped' || userHidden) && mode !== 'pairing'), reveal, windowBounds
  }); } finally { placing = false; }
  mainWindow.webContents.setAudioMuted(!target || userHidden || !['player','offline'].includes(mode));
  if (!target) reporter?.poke();
}
// Serialize CSS swaps so repeated mode changes cannot leave an old cursor rule behind.
function applyCursor() {
  const win = mainWindow;
  if (!win) return;
  const wc = win.webContents;
  cursorQueue = cursorQueue.catch(() => {}).then(async () => {
    if (win !== mainWindow || wc.isDestroyed()) return;
    if (win._cursorCSS) { await wc.removeInsertedCSS(win._cursorCSS).catch(() => {}); win._cursorCSS = null; }
    if (mode === 'player' || mode === 'offline') {
      win._cursorCSS = await wc.insertCSS(presentation.cursorCss(readConfig().presentationMode), { cssOrigin: 'user' });
    }
  }).catch(e => log('커서 설정 실패', e.message));
}
function setPresentation(value) {
  const cfg = readConfig();
  const previous = presentation.normalize(cfg.presentationMode);
  if (previous !== 'windowed') lastFullMode = previous;
  cfg.presentationMode = presentation.normalize(value); writeConfig(cfg);
  if (mode !== 'setup') { placeWindow(); applyCursor(); }
  updateTrayMenu(); reporter?.poke();
}
function toggleWindowMode() {
  setPresentation(presentation.normalize(readConfig().presentationMode) === 'windowed' ? lastFullMode : 'windowed');
}
function setOutputHidden(hidden) {
  if (mode !== 'player' && mode !== 'offline') return;
  userHidden = !!hidden;
  placeWindow(!userHidden);
  updateTrayMenu(); reporter?.poke();
}
function onDisplaysChanged() {
  clearTimeout(displayTimer);
  displayTimer = setTimeout(() => {
    const before = displayState.found;
    placeWindow();
    if (before !== displayState.found) { log('모니터 변경', displayState); reporter?.poke(); }
  }, 2000);
}

// ---- 창 ------------------------------------------------------------------
function createWindow() {
  mainWindow = new BrowserWindow({
    show: false, frame: false, backgroundColor: '#000000', autoHideMenuBar: true, title: 'Clinic Signage Player',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, sandbox: true, nodeIntegration: false,
      backgroundThrottling: false, spellcheck: false, disableHtmlFullscreenWindowResize: true
    }
  });
  const win = mainWindow;
  win.on('close', (e) => {
    if (allowQuit) return;
    e.preventDefault();
    if (tray && (mode === 'player' || mode === 'offline')) { setOutputHidden(true); return; }
    if (tray && ['setup','pairing'].includes(mode) && !readConfig().playerUrl) { showDisconnected(); return; }
    log('창 닫기 차단 (종료는 단축키 또는 트레이 메뉴)');
    showHint(5000);
  });
  const rememberBounds = () => { if (!placing && win === mainWindow && mode === 'player' && presentation.normalize(readConfig().presentationMode) === 'windowed' && win.isVisible()) windowBounds = win.getBounds(); };
  win.on('resize', rememberBounds); win.on('move', rememberBounds);
  win.on('closed', () => { if (mainWindow === win) mainWindow = null; });
  // Windows 종료·재부팅·로그오프는 막지 않는다 (사용자 종료 표시 없이 종료 → 다음 로그인 때 자동 실행)
  win.on('query-session-end', () => { allowQuit = true; });
  win.on('session-end', () => { allowQuit = true; app.quit(); });

  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e, url) => { if (!isAllowedNavigation(url)) { e.preventDefault(); log('외부 이동 차단', url); } });
  wc.on('will-redirect', (e, url) => { if (!isAllowedNavigation(url)) { e.preventDefault(); log('외부 리다이렉트 차단', url); } });
  wc.on('before-input-event', onKey);
  win.on('enter-html-full-screen', () => {
    if (win === mainWindow && presentation.normalize(readConfig().presentationMode) !== 'dedicated') {
      wc.executeJavaScript('document.fullscreenElement ? document.exitFullscreen().catch(() => {}) : null', false).catch(() => {});
    }
  });
  wc.on('render-process-gone', (_e, details) => {
    log('렌더러 종료', details);
    if (details.reason === 'clean-exit' || win !== mainWindow || mode === 'disconnected') return;
    noteRecovery('renderer_gone');
    scheduleRetry(3000, true);
  });
  wc.on('unresponsive', () => {
    if (mode === 'disconnected') return;
    log('무응답 감지');
    clearTimeout(unresponsiveTimer);
    unresponsiveTimer = setTimeout(() => {
      if (mode === 'disconnected' || win !== mainWindow) return;
      log('무응답 지속 → 창 재생성');
      noteRecovery('unresponsive');
      recreateWindow();
    }, UNRESPONSIVE_GRACE_MS);
  });
  wc.on('responsive', () => clearTimeout(unresponsiveTimer));
  wc.on('did-start-loading', () => { pageLoaded = false; });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ABORTED */ || mode !== 'player') return;
    log('로드 실패', code, desc, url);
    showOffline(desc);
  });
  wc.on('did-finish-load', () => {
    pageLoaded = true;
    lastLoadAt = Date.now();
    if (mode === 'player' || mode === 'offline') {
      applyCursor();
      if (!startupHintShown && !workstation) { startupHintShown = true; showHint(HINT_MS); }
    }
  });
  wc.on('console-message', (_e, level, message) => { if (level >= 3) log('[page]', String(message).slice(0, 500)); });
  startWindow(win);
}

function startWindow(win) {
  // On a saved connection, check the key before revealing a window. Network
  // errors are not revocation: after the bounded request, offline cache still works.
  const savedKey = urls.keyFromPlayerUrl(readConfig().playerUrl);
  if (savedKey && !readConfig().disconnected && !revokedInSession) {
    mode = 'starting';
    return refreshServerExpectation(true).finally(() => {
      if (win === mainWindow && mode === 'starting' && savedKey === urls.keyFromPlayerUrl(readConfig().playerUrl)) startPage();
    });
  } else return startPage();
}

function recreateWindow() {
  const old = mainWindow;
  mainWindow = null;
  if (old) { try { old.destroy(); } catch (_) {} }
  watchdog.pageReloaded();
  createWindow();
}

function showHint(ms) {
  if (!mainWindow || mode !== 'player' || workstation) return;
  const now = Date.now();
  if (now - lastHintAt < 3000) return;
  lastHintAt = now;
  const js = `(() => {
    const id = '__clinic_signage_hint';
    document.getElementById(id)?.remove();
    const d = document.createElement('div');
    d.id = id;
    d.textContent = ${JSON.stringify(HINT_TEXT)};
    Object.assign(d.style, { position: 'fixed', left: '50%', bottom: '4vh', transform: 'translateX(-50%)', zIndex: '2147483647',
      background: 'rgba(0,0,0,.75)', color: '#fff', font: '600 clamp(14px,1.4vw,24px)/1.4 "Malgun Gothic","Apple SD Gothic Neo",sans-serif',
      padding: '.6em 1.2em', borderRadius: '.6em', pointerEvents: 'none', transition: 'opacity .6s', whiteSpace: 'nowrap' });
    document.documentElement.appendChild(d);
    setTimeout(() => { d.style.opacity = '0'; setTimeout(() => d.remove(), 700); }, ${Number(ms) || HINT_MS});
  })();`;
  mainWindow.webContents.executeJavaScript(js, false).catch(() => {});
}

function isAllowedNavigation(url) {
  if (url.startsWith('file:')) {
    try {
      const p = path.normalize(decodeURIComponent(new URL(url).pathname).replace(/^\/([A-Za-z]:)/, '$1'));
      return LOCAL_PAGES.map(f => path.join(__dirname, f)).some(f => path.normalize(f).toLowerCase() === p.toLowerCase());
    } catch (_) { return false; }
  }
  const target = readConfig().playerUrl;
  if (!target) return false;
  try { const u = new URL(url); return u.protocol === 'https:' && u.origin === new URL(target).origin && u.pathname === '/player.html' && urls.keyFromPlayerUrl(u.href) === urls.keyFromPlayerUrl(target); } catch (_) { return false; }
}

function startPage() {
  const cfg = readConfig();
  if (revokedInSession || cfg.disconnected || (!cfg.playerUrl && cfg.deviceId)) return showDisconnected();
  if (!cfg.playerUrl) return showPairing(); // first install only
  showPlayer();
}

/** 플레이어 페이지 열기. 강력 새로고침(reloadIgnoringCache)은 서비스워커를 건너뛰므로 쓰지 않는다 */
function showPlayer() {
  const cfg = readConfig();
  if (revokedInSession || cfg.disconnected || !cfg.playerUrl) return showDisconnected();
  if (cfg.localStopped) return showStopped();
  if (!mainWindow) return;
  const url = cfg.playerUrl;
  clearTimeout(retryTimer);
  mode = 'player';
  placeWindow();
  log('플레이어 로드');
  watchdog.pageReloaded();
  mainWindow.loadURL(url).catch(() => {});
  updateTrayMenu();
}
// Local stop is persistent, deliberately separate from the administrator's room pause.
function showStopped() {
  if (!mainWindow) return;
  clearTimeout(retryTimer); mode = 'stopped'; userHidden = true;
  lastSample = null; lastWatch = null; pendingSoftReload = null;
  mainWindow.webContents.setAudioMuted(true);
  placeWindow();
  mainWindow.loadFile(path.join(__dirname, 'stopped.html')).catch(() => {});
  updateTrayMenu(); reporter?.poke();
}
function setLocalStopped(stopped) {
  const cfg = readConfig(); if (!cfg.playerUrl) return;
  cfg.localStopped = !!stopped; writeConfig(cfg);
  if (stopped) showStopped(); else { userHidden = false; showPlayer(); }
}
function revokeConnection(key) {
  const cfg = readConfig();
  if (!key || urls.keyFromPlayerUrl(cfg.playerUrl) !== key) return;
  revokedInSession = key;
  cfg.playerUrl = ''; cfg.localStopped = false; cfg.disconnected = true; cfg.revokedKey = key;
  delete cfg.pendingPairing; delete cfg.siteId; delete cfg.updatePolicy;
  // Hide and silence before writing so a storage error cannot leave the old media visible.
  showDisconnected();
  try { writeConfig(cfg); } catch (e) { log('연결 해제 저장 실패', e.message); }
  // Also replace the backup so a damaged settings file cannot resurrect the revoked key.
  try { writeConfig(cfg); } catch (e) { log('연결 해제 백업 갱신 실패', e.message); }
  clearTimeout(confirmTimer);
  try { commandStore.clear(); } catch (e) { log('명령 기록 초기화 실패', e.message); }
  reporter?.resetConnection();
  serverExpect = { value: null, lastRequestAt: 0, lastSuccessAt: 0, room: null };
  lastSample = null; lastWatch = null; pendingSoftReload = null;
}
// No network page or pairing request while disconnected. Only an explicit
// tray/setup action may enter pairing again; automatic recovery stays hidden.
function showDisconnected() {
  pairingGeneration++;
  clearTimeout(retryTimer); clearTimeout(unresponsiveTimer);
  mode = 'disconnected'; userHidden = true;
  lastSample = null; lastWatch = null; pendingSoftReload = null;
  if (mainWindow) {
    mainWindow.webContents.setAudioMuted(true);
    placeWindow();
    mainWindow.loadFile(path.join(__dirname, 'stopped.html')).catch(() => {});
  }
  updateTrayMenu();
}
function showPairing() {
  if (!mainWindow) return;
  clearTimeout(retryTimer);
  pairingGeneration++;
  mode = 'pairing';
  userHidden = false;
  placeWindow();
  mainWindow.loadFile(path.join(__dirname, 'pairing.html')).catch(() => {});
  updateTrayMenu();
}
function showSetup() {
  if (!mainWindow) return;
  clearTimeout(retryTimer);
  pairingGeneration++;
  mode = 'setup';
  mainWindow.webContents.setAudioMuted(true);
  try { mainWindow.setKiosk(false); mainWindow.setFullScreen(false); mainWindow.setAlwaysOnTop(false); } catch (_) {}
  mainWindow.setFocusable(true);
  mainWindow.setResizable(true);
  mainWindow.setSkipTaskbar(false);
  const { workArea } = screen.getPrimaryDisplay();
  const w = Math.min(760, workArea.width), h = Math.min(760, workArea.height);
  mainWindow.setBounds({ x: workArea.x + Math.round((workArea.width - w) / 2), y: workArea.y + Math.round((workArea.height - h) / 2), width: w, height: h });
  mainWindow.loadFile(path.join(__dirname, 'setup.html')).catch(() => {});
  mainWindow.show();
  mainWindow.focus();
  updateTrayMenu();
}
function showOffline(reason) {
  if (readConfig().disconnected || !readConfig().playerUrl) return showDisconnected();
  if (!mainWindow) return;
  mode = 'offline';
  placeWindow();
  mainWindow.loadFile(path.join(__dirname, 'offline.html'), { query: { reason: String(reason || ''), retry: String(RETRY_MS / 1000), hint: workstation ? '' : HINT_TEXT } }).catch(() => {});
  scheduleRetry(RETRY_MS);
  updateTrayMenu();
}
function scheduleRetry(ms, crashed = false) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    if (mode === 'disconnected') return;
    if (!mainWindow || crashed || mainWindow.webContents.isCrashed()) { recreateWindow(); return; }
    if (mode === 'setup' || mode === 'pairing') return;
    showPlayer();
  }, ms);
}
function softReload(reason) {
  log('플레이어 다시 열기', reason);
  if (['setup','pairing','disconnected','starting'].includes(mode)) return;
  showPlayer();
}

function onKey(event, input) {
  if (input.type !== 'keyDown') return;
  const mod = process.platform === 'darwin' ? input.meta : input.control;
  if (!mod || !input.shift) {
    if ((mode === 'player' || mode === 'offline') && (input.key === 'Escape' || input.key === 'F11')) { event.preventDefault(); if (!input.isAutoRepeat) toggleWindowMode(); }
    if (mode === 'player' && input.alt && input.key === 'F4') showHint(5000);
    return;
  }
  const k = String(input.key).toLowerCase();
  if (k === 'q') { event.preventDefault(); quitApp(); }
  else if (k === 'f12') { event.preventDefault(); showSetup(); }
  else if (k === 'r') { event.preventDefault(); softReload('shortcut'); }
}

function quitApp() { supervisor.markUserStopped(); allowQuit = true; app.quit(); }
function relaunchApp(reason) {
  log('프로그램 재시작', reason);
  const cfg = readConfig(); cfg.lastRelaunchAt = Date.now(); writeConfig(cfg);
  const args = process.argv.slice(1).filter(a => !/^--(post-update|post-rollback|update-failed|watchdog-start|launchd)/.test(a));
  app.relaunch({ args });
  allowQuit = true;
  app.quit();
  setTimeout(() => app.exit(0), 5000).unref();
}
function quitForUpdate() {
  log('업데이트 설치를 위해 종료');
  allowQuit = true;
  app.quit();
  setTimeout(() => app.exit(0), 5000).unref();
}
function noteRecovery(kind) {
  const t = Date.now();
  recoveries = recoveries.filter(r => t - r.at < 24 * 3600 * 1000);
  recoveries.push({ at: t, kind });
  lastAction = kind; lastActionAt = new Date(t).toISOString();
  reporter?.poke();
}

// ---- 트레이 -------------------------------------------------------------------
function createTray() {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return;
  try {
    let img = nativeImage.createFromPath(path.join(__dirname, 'tray.png'));
    if (process.platform === 'darwin') img = img.resize({ width: 18, height: 18 });
    tray = new Tray(img);
    tray.setToolTip('Clinic Signage Player');
    if (process.platform === 'win32') tray.on('click', () => tray.popUpContextMenu());
    updateTrayMenu();
  } catch (e) { log('트레이 아이콘 생성 실패', e); }
}
function updateTrayMenu() {
  if (!tray) return;
  const paired = !!readConfig().playerUrl;
  const up = updater ? updater.publicState() : null;
  const acc = (k) => `${MOD === 'Cmd' ? 'Command' : 'Ctrl'}+Shift+${k}`;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Clinic Signage Player ${app.getVersion()}`, enabled: false },
    ...(!paired && mode === 'disconnected' ? [{ label: '기기 미연결 · 송출 중지', enabled: false }] : []),
    ...(up && up.phase !== 'idle' && up.phase !== 'succeeded' ? [{ label: `업데이트: ${up.phase}${up.target ? ` (${up.target})` : ''}`, enabled: false }] : []),
    { type: 'separator' },
    { label: readConfig().localStopped ? '송출 시작' : '송출 중지', enabled: paired, click: () => setLocalStopped(!readConfig().localStopped) },
    { label: '설정 열기', accelerator: acc('F12'), click: () => showSetup() },
    { label: userHidden ? '송출 화면 다시 표시' : '송출 화면 숨기기', enabled: paired && (mode === 'player' || mode === 'offline'), click: () => setOutputHidden(!userHidden) },
    { label: '송출 모드', submenu: [
      { label: '배경 송출 (다른 창 사용 가능)', type: 'radio', checked: presentation.normalize(readConfig().presentationMode) === 'background', click: () => setPresentation('background') },
      { label: '전용 송출 (항상 위)', type: 'radio', checked: presentation.normalize(readConfig().presentationMode) === 'dedicated', click: () => setPresentation('dedicated') },
      { label: '일반 창', type: 'radio', checked: presentation.normalize(readConfig().presentationMode) === 'windowed', click: () => setPresentation('windowed') }
    ] },
    { label: '새로고침', accelerator: acc('R'), enabled: paired && !['setup','pairing','disconnected'].includes(mode), click: () => softReload('tray') },
    { label: paired ? '다른 디스플레이로 다시 연결 (연결 코드)' : '기기 연결 (연결 코드)', click: () => showPairing() },
    { type: 'separator' },
    { label: '종료', accelerator: acc('Q'), click: () => quitApp() }
  ]));
}

// ---- 재생 감시 ----------------------------------------------------------------
function withTimeout(p, ms) { return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]); }

async function probeTick() {
  if (!mainWindow) return;
  const wc = mainWindow.webContents;
  let res = null;
  if (mode === 'player') {
    if (wc.isLoading() && Date.now() - lastLoadAt < 90000) return;
    const probedUrl = readConfig().playerUrl;
    const probedGeneration = pairingGeneration;
    const probedKey = urls.keyFromPlayerUrl(probedUrl);
    let sample = null;
    try { sample = await withTimeout(wc.executeJavaScript(PROBE_SCRIPT, true), 10000); } catch (_) { sample = null; }
    if (!mainWindow || mainWindow.webContents !== wc || mode !== 'player' || probedUrl !== readConfig().playerUrl || probedGeneration !== pairingGeneration) return;
    if (sample?.ps?.state === 'revoked' && await confirmServerRevocation(probedKey)) return;
    lastSample = sample;
    res = watchdog.observe(sample, { serverExpectsPlayback: expectValue(), hidden: !displayState.found || userHidden });
    const changed = !lastWatch || lastWatch.state !== res.state || lastWatch.problem !== res.problem || lastWatch.playing !== res.playing || lastWatch.playerState !== res.playerState;
    lastWatch = res;
    if (changed) reporter?.poke();
    if (res.problem) void refreshServerExpectation();
    if (res.action) performAction(res.action);
    // 현재 버전의 설치 파일 기록 (10분 이상 정상 재생한 뒤 1회)
    if (res.playing && !res.problem && Date.now() - STARTED_AT > 10 * 60 * 1000 && Date.now() - recordedCheckAt > 60 * 60 * 1000) {
      recordedCheckAt = Date.now();
      updater?.ensureRecorded().catch(e => log('설치 기록 실패', e.message));
    }
  }
  for (const cmd of commandStore.unfinished()) {
    const outcome = evaluateCommand(cmd, { now: Date.now(), bootStartedAt: STARTED_AT, lastLoadAt,
      pageHealthy: !!(pageLoaded && res && !res.problem && (res.playing || res.expects === false)), appVersion: APP_VERSION, update: updater?.state() || {} });
    if (outcome) { const {status,...extra}=outcome; commandStore.mark(cmd.id,status,extra); reporter?.poke(); }
  }
  if (updater && updater.state().phase === 'verifying') {
    if (selfTest.ok === null && !selfTest.running) void runSelfTest();
    const sig = {
      online: serverOnline(),
      expects: res ? res.expects ?? null : (mode === 'pairing' ? false : null),
      playing: !!(res && res.playing && !res.problem),
      idleOk: !!(res && !res.problem && (res.state === 'idle' || (['message', 'paused', 'no_video'].includes(res.state) && res.expects === false))),
      pairingOk: mode === 'pairing' && pageLoaded,
      selfTestOk: selfTest.ok,
      intentionalStop: !!readConfig().localStopped || mode === 'disconnected'
    };
    const v = updater.verifyTick(sig);
    if (v === 'rollback') {
      log('새 버전 검증 실패 → 이전 버전 복구', JSON.stringify(sig));
      if (await updater.startRollback(sig.online ? 'verify_no_playback' : 'verify_offline_limit')) quitForUpdate();
    }
  }
}
function performAction(action) {
  log('재생 감시 조치', action);
  noteRecovery(`${action.type}:${action.problem}`);
  if (!mainWindow || mode !== 'player' || readConfig().disconnected) return;
  if (action.type === 'nudge') mainWindow.webContents.executeJavaScript(nudgeScript(action.problem), true).catch(() => {});
  else if (action.type === 'reload') softReload(`watchdog:${action.problem}`);
  else if (action.type === 'recreate') recreateWindow();
  else if (action.type === 'relaunch') relaunchApp(`watchdog:${action.problem}`);
}

// ---- 주기 작업: 연결 상태, 정기 새로고침, 메모리 -------------------------------
function scheduleDailyReload() {
  const hour = readConfig().dailyReloadHour;
  if (hour === null || hour === undefined || hour === '' || !Number.isInteger(Number(hour))) { dailyDueAt = 0; return; }
  const now = new Date(), next = new Date(now);
  next.setHours(Number(hour), Math.floor(Math.random() * 30), 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  dailyDueAt = next.getTime();
}
async function loopTick() {
  // 1) 인터넷 연결 변화 → 복구 시 즉시 서버 상태 동기화
  const nowOnline = net.isOnline();
  if (nowOnline !== online) {
    online = nowOnline; lastOnlineChangeAt = Date.now();
    log(online ? '인터넷 연결 복구' : '인터넷 연결 끊김');
    if (online) reporter?.connectionRestored();
    if (online && mainWindow && mode === 'player') {
      mainWindow.webContents.executeJavaScript("window.dispatchEvent(new Event('online'))", true).catch(() => {});
      void refreshServerExpectation(true);
    }
    if (online && mode === 'offline') { void refreshServerExpectation(true); showPlayer(); }
    reporter?.poke();
  }
  if (['player','stopped','offline'].includes(mode) && Date.now() - serverExpect.lastRequestAt > NATIVE_REFRESH_MS) void refreshServerExpectation();

  // 2) 메모리 (장시간 실행 누적 대비)
  try {
    const pid = mainWindow?.webContents.getOSProcessId();
    const m = app.getAppMetrics().find(x => x.pid === pid);
    if (m) {
      memoryMb = Math.round((m.memory.workingSetSize || 0) / 1024);
      if (memoryMb > MEMORY_LIMIT_MB && !pendingSoftReload) { log('렌더러 메모리 과다', memoryMb, 'MB → 영상 경계에서 다시 열기'); pendingSoftReload = { reason: 'memory', at: Date.now() }; }
    }
  } catch (_) {}

  // 3) 정기 새로고침 (오프라인이면 미룸 — 그래도 서비스워커 덕분에 새로고침 후에도 캐시 영상은 재생된다)
  const emergency = isEmergency(lastSample, serverExpect);
  if (dailyDueAt && Date.now() >= dailyDueAt && !pendingSoftReload) {
    if (mode !== 'player') scheduleDailyReload();
    else if (emergency) { log('정기 새로고침 연기: 긴급 영상 송출 중 (10분 뒤 다시 확인)'); dailyDueAt = Date.now() + 10 * 60 * 1000; }
    else if (!online || !(await serverReachable())) {
      log('정기 새로고침 연기: 서버 연결 없음 (1시간 뒤 다시 확인)');
      dailyDueAt = Date.now() + 60 * 60 * 1000;
    } else pendingSoftReload = { reason: 'daily', at: Date.now() };
  }
  if (pendingSoftReload && mode === 'player' && emergency && pendingSoftReload.reason !== 'memory') { /* 긴급 영상이 끝날 때까지 대기 */ }
  else if (pendingSoftReload && mode === 'player') {
    if (!dailyWaitStartedAt) dailyWaitStartedAt = Date.now();
    if (atVideoBoundary(lastSample) || Date.now() - dailyWaitStartedAt > BOUNDARY_WAIT_MS) {
      const reason = pendingSoftReload.reason;
      pendingSoftReload = null; dailyWaitStartedAt = 0;
      if (reason === 'daily') { lastDailyReloadAt = new Date().toISOString(); scheduleDailyReload(); }
      softReload(reason);
    }
  } else if (pendingSoftReload && mode !== 'player') { pendingSoftReload = null; dailyWaitStartedAt = 0; }

  // 4) 상태 보고
  void reporter?.tick();
}

function inUpdateWindow() {
  const hour = Number(readConfig().updateHour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) return false;
  const h = new Date().getHours();
  return h === hour || h === (hour + 1) % 24;
}
async function updaterTick(force = false) {
  if (!updater) return;
  const emergency = isEmergency(lastSample, serverExpect);
  const res = await updater.tick({
    online: online && (serverOnline() || force || !reporter?.lastSentAt),
    forceCheck: force,
    deferApply: !!readConfig().localStopped,
    emergency,
    applyWindow: inUpdateWindow(),
    roomIdle: !emergency && (mode === 'pairing' || !displayState.found || (mode === 'player' && (expectValue() === false || lastWatch?.state === 'idle'))),
    atBoundary: mode !== 'player' || atVideoBoundary(lastSample)
  }).catch(e => { log('업데이트 처리 오류', e); return null; });
  updateTrayMenu();
  if (res === 'apply_started') quitForUpdate();
}

// ---- 업데이트 / 보고 / 감시 장치 ----------------------------------------------------
const AGENT_FILE = path.join(DATA_DIR, 'agent', process.platform === 'win32' ? 'csp-agent.js' : 'csp-agent.sh');
const installer = (DEV && globalThis.__clinicSignageInstallerOverride) || createInstaller({ platform: process.platform, execPath: process.execPath, isPackaged: app.isPackaged, dataDir: DATA_DIR, log, agentFile: AGENT_FILE });
const supervisor = createSupervisor({
  platform: process.platform, dataDir: DATA_DIR, execPath: process.execPath, isPackaged: app.isPackaged, log, bundledAgentDir: path.join(__dirname, 'agent'),
  setLoginItem: (enabled, opts) => {
    try {
      if (process.platform === 'win32') app.setLoginItemSettings({ openAtLogin: !!enabled, name: 'ClinicSignagePlayer', path: opts.path, args: opts.args });
      else app.setLoginItemSettings({ openAtLogin: false });
    } catch (e) { log('자동 실행 등록 실패', e); }
  }
});
const commandStore = createCommandStore(createJsonStore(path.join(DATA_DIR, 'commands.json'), () => ({ items: {}, order: [] })));
const updateStore = createJsonStore(path.join(DATA_DIR, 'update-state.json'), () => ({ phase: 'idle' }));
const keysFile = path.join(DATA_DIR, 'trusted-keys.json');
function bundledKeyConfig() {
  try { const doc = JSON.parse(fs.readFileSync(path.join(__dirname, 'update-keys.json'), 'utf8')); return { keys: doc.keys.map(normalizeKey), minEpoch: doc.min_key_epoch || 1 }; }
  catch (e) { log('업데이트 공개키 읽기 실패', e.message); return { keys: [], minEpoch: Number.MAX_SAFE_INTEGER }; }
}
function trustedKeys() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch (_) {}
  const bundled = bundledKeyConfig();
  return selectTrustedKeys(bundled.keys, saved.keys, bundled.minEpoch, updateStore.read().minKeyEpoch || 1, saved.root_epoch || 0);
}
function manifestUrl() {
  const cfg = readConfig();
  const custom = String(cfg.updateManifestUrl || '').trim();
  if (custom) { try { const u = new URL(custom); if (u.protocol === 'https:') return u.toString(); } catch (_) {} }
  return `${urls.normalizeBaseUrl(cfg.baseUrl)}/desktop-update/manifest.json`;
}
let updater = null;
let reporter = null;

function buildReport() {
  const cfg = readConfig();
  const s = lastSample, w = lastWatch;
  const v = s?.video;
  let src = '';
  try { if (v?.src) { const u = new URL(v.src); src = u.protocol === 'blob:' ? 'blob' : `${u.host}${u.pathname}`.slice(0, 200); } } catch (_) {}
  return {
    app_version: APP_VERSION, electron: process.versions.electron, os: `${process.platform} ${os.release()}`, arch: process.arch,
    mode, started_at: new Date(STARTED_AT).toISOString(), uptime_sec: Math.round((Date.now() - STARTED_AT) / 1000),
    online, sw_controlled: s ? !!s.sw : null, page_online: s ? !!s.online : null,
    playback: {
      state: userHidden && (mode === 'player' || mode === 'offline') ? 'hidden' : mode === 'player' ? (w?.state || 'starting') : mode, playing: mode === 'player' && displayState.found && !userHidden && !!w?.playing, problem: mode === 'stopped' ? null : w?.problem || null,
      stalled_sec: w ? Math.round(w.stalledMs / 1000) : null, recovery_level: w?.level || 0,
      current: v ? { src, time: Math.round(v.ct), duration: v.dur ? Math.round(v.dur) : null, paused: v.paused, ended: v.ended, ready_state: v.rs, error: v.err || 0 } : null,
      message: s?.msg || null, server_expects: expectValue(), player_state: s?.ps?.state || null, emergency: isEmergency(s, serverExpect),
      server_expect_success_at: serverExpect.lastSuccessAt ? new Date(serverExpect.lastSuccessAt).toISOString() : null
    },
    self_test: selfTest.at ? { ok: selfTest.ok, at: new Date(selfTest.at).toISOString(), detail: selfTest.detail } : null,
    server_online: serverOnline(),
    recovery: { last: lastAction, last_at: lastActionAt, count_24h: recoveries.filter(r => Date.now() - r.at < 24 * 3600 * 1000).length },
    display: { ...displayState, workstation, presentation_mode: presentation.normalize(cfg.presentationMode), user_hidden: userHidden, window_visible: !!mainWindow?.isVisible() },
    update: updater ? updater.publicState() : null,
    autostart: cfg.autoStart !== false, supervisor: supervisorState, gpu_disabled: !!cfg.disableGpu,
    memory_mb: memoryMb, daily_reload_hour: cfg.dailyReloadHour, last_daily_reload_at: lastDailyReloadAt, last_page_load_at: lastLoadAt ? new Date(lastLoadAt).toISOString() : null
  };
}
/** 원격 명령 실행. 결과는 commands.json 에 저장되고 다음 보고에 실린다 */
async function handleCommand(type, { id } = {}) {
  log('원격 명령', type);
  if (type === 'reload') { commandStore.mark(id, 'running', { requestedAt: Date.now() }); softReload('remote'); return { status: 'running' }; }
  if (type === 'restart_app') { const target = readConfig().playerUrl; const generation = pairingGeneration; commandStore.mark(id, 'running', { requestedAt: Date.now(), bootStartedAt: STARTED_AT }); setTimeout(() => { if (target && readConfig().playerUrl === target && generation === pairingGeneration && !readConfig().disconnected) relaunchApp('remote'); }, 1500); return { status: 'running' }; }
  if (type === 'check_update' || type === 'update_now') {
    if (!updater) return { status: 'failed', error: 'updater_not_ready' };
    const before = updater.state();
    commandStore.mark(id, 'running', { requestedAt: Date.now(), previousCheckAt: before.lastCheckAt || null, fromVersion: APP_VERSION });
    if (type === 'update_now') updater.requestApplyNow();
    await updaterTick(true);
    const st = updater.publicState();
    if (st.phase === 'failed' || st.phase === 'unsupported') return { status: 'failed', error: st.error || st.unsupported_reason || st.phase };
    if (type === 'check_update' && st.last_check_at && st.last_check_at !== before.lastCheckAt) return { status: 'done', detail: st.phase };
    return { status: 'running' };
  }
  return { status: 'failed', error: 'unknown_command' };
}

// ---- IPC (로컬 화면 전용) ----------------------------------------------------
function fromLocalPage(event) { try { return new URL(event.senderFrame.url).protocol === 'file:'; } catch (_) { return false; } }
function guard(event) { if (!fromLocalPage(event)) throw new Error('forbidden'); }

ipcMain.handle('output:control', (event, action) => {
  if (!mainWindow || event.sender !== mainWindow.webContents || !event.senderFrame || event.senderFrame.parent !== null || !['player','offline'].includes(mode) || !mainWindow.isVisible()) throw new Error('forbidden');
  const actual = new URL(event.senderFrame.url);
  if (mode === 'player') {
    const expected = new URL(readConfig().playerUrl);
    if (actual.protocol !== 'https:' || actual.origin !== expected.origin || actual.pathname !== expected.pathname) throw new Error('forbidden');
  } else if (!fromLocalPage(event) || !actual.pathname.endsWith('/offline.html')) throw new Error('forbidden');
  if (action === 'hide' || action === 'minimize') { if (!tray) throw new Error('tray_unavailable'); setOutputHidden(true); }
  else if (action === 'stop') setLocalStopped(true);
  else if (action === 'toggle') toggleWindowMode();
  else if (action === 'settings') showSetup();
  else throw new Error('invalid_action');
  return { ok: true };
});

ipcMain.handle('setup:get', (event) => {
  guard(event);
  const cfg = readConfig();
  const all = screen.getAllDisplays(), primaryId = screen.getPrimaryDisplay().id;
  const target = currentTarget();
  return {
    playerUrl: cfg.playerUrl, baseUrl: cfg.baseUrl || urls.DEFAULT_BASE_URL, autoStart: cfg.autoStart, dailyReloadHour: cfg.dailyReloadHour,
    displayIndex: target ? all.findIndex(d => d.id === target.id) : -1, presentationMode: presentation.normalize(cfg.presentationMode), updateHour: cfg.updateHour,
    version: app.getVersion(), platform: process.platform, defaultBaseUrl: urls.DEFAULT_BASE_URL, hint: workstation ? '' : HINT_TEXT,
    displays: all.map((d, i) => ({ index: i, label: `${i + 1}번 화면 (${d.size.width}×${d.size.height})${d.id === primaryId ? ' · 주 모니터' : ''}` })),
    logPath: log.file, update: updater ? updater.publicState() : null
  };
});
function saveCommonSettings(cfg, input) {
  cfg.baseUrl = urls.normalizeBaseUrl(input?.baseUrl || cfg.baseUrl);
  cfg.autoStart = input?.autoStart !== false;
  const h = input?.dailyReloadHour;
  cfg.dailyReloadHour = h === null || h === '' || h === undefined ? null : Math.max(0, Math.min(23, Math.trunc(Number(h)) || 0));
  const uh = input?.updateHour;
  if (uh !== undefined) cfg.updateHour = uh === null || uh === '' ? null : Math.max(0, Math.min(23, Math.trunc(Number(uh)) || 0));
  const all = screen.getAllDisplays();
  if (input?.presentationMode !== undefined) cfg.presentationMode = presentation.normalize(input.presentationMode);
  const chosen = Number(input?.displayIndex);
  if (input?.displayIndex !== undefined && Number.isInteger(chosen) && chosen >= 0 && chosen < all.length) {
    cfg.display = displays.snapshot(all, screen.getPrimaryDisplay().id, chosen);
    cfg.displayIndex = cfg.display ? cfg.display.index : 0;
  }
}
function resetTVState(cfg) {
  delete cfg.siteId; delete cfg.updatePolicy;
  pairingGeneration++;
  commandStore.clear();
  serverExpect = { value: null, lastRequestAt: 0, lastSuccessAt: 0, room: null };
  lastSample = null; lastWatch = null; pendingSoftReload = null; dailyWaitStartedAt = 0;
  watchdog.reset();
  reporter?.resetConnection();
}
function afterSettingsSaved(cfg) {
  supabaseConfigCache = null;
  applyAutoStart(cfg.autoStart);
  scheduleDailyReload();
}
ipcMain.handle('setup:save', (event, input) => {
  guard(event);
  const cfg = readConfig();
  saveCommonSettings(cfg, input);
  const nextUrl = urls.normalizePlayerUrl(input?.playerUrl, cfg.baseUrl);
  if (urls.keyFromPlayerUrl(nextUrl) === (revokedInSession || cfg.revokedKey)) throw new Error('해제된 TV 키입니다. 새 연결 코드로 연결하세요.');
  cfg.disconnected = false;
  if (nextUrl !== cfg.playerUrl) { cfg.localStopped = false; resetTVState(cfg); }
  cfg.playerUrl = nextUrl;
  delete cfg.pendingPairing;
  writeConfig(cfg);
  revokedInSession = '';
  afterSettingsSaved(cfg);
  void refreshServerExpectation(true); reporter?.poke();
  userHidden = false;
  const generation = pairingGeneration;
  setTimeout(() => { if (generation === pairingGeneration) showPlayer(); }, 50);
  return { ok: true, playerUrl: cfg.playerUrl };
});
ipcMain.handle('setup:pair', (event, input) => {
  guard(event);
  const cfg = readConfig();
  delete cfg.pendingPairing;
  saveCommonSettings(cfg, input);
  writeConfig(cfg);
  afterSettingsSaved(cfg);
  const generation = pairingGeneration;
  setTimeout(() => { if (generation === pairingGeneration && mode === 'setup') showPairing(); }, 50);
  return { ok: true };
});
ipcMain.handle('setup:cancel', (event) => { guard(event); setTimeout(readConfig().playerUrl && !readConfig().disconnected ? showPlayer : showDisconnected, 50); return { ok: true }; });
ipcMain.handle('setup:quit', (event) => { guard(event); quitApp(); });
ipcMain.handle('setup:open', (event) => { guard(event); const generation = pairingGeneration; setTimeout(() => { if (generation === pairingGeneration && mode !== 'disconnected') showSetup(); }, 50); return { ok: true }; });
ipcMain.handle('setup:update-check', async (event) => { guard(event); await updaterTick(true); return updater ? updater.publicState() : null; });
ipcMain.handle('offline:retry', (event) => { guard(event); showPlayer(); });
ipcMain.handle('pair:info', (event) => {
  guard(event);
  const cfg = readConfig();
  return { version: app.getVersion(), platform: process.platform, hint: workstation ? '설정: 작업표시줄(메뉴 막대) 아이콘 메뉴' : HINT_TEXT, baseUrl: cfg.baseUrl || urls.DEFAULT_BASE_URL, hasPlayer: !!cfg.playerUrl };
});
ipcMain.handle('pair:request', async (event) => {
  guard(event);
  if (mode !== 'pairing' || event.sender !== mainWindow?.webContents) return { ok: false, error: 'inactive' };
  const generation = pairingGeneration;
  try {
    const r = await rpc('pairing_request', { p_device_id: deviceId() });
    if (mode !== 'pairing' || generation !== pairingGeneration) return { ok: false, error: 'inactive' };
    return r && typeof r === 'object' ? r : { ok: false, error: 'bad_response', retry_after_sec: 15 };
  } catch (e) {
    log('연결 코드 요청 실패', e.message);
    return { ok: false, error: e.message === 'server_not_ready' ? 'server_not_ready' : 'network' };
  }
});
/** 서버에 "기기에 저장 완료"를 알린다. 실패해도 이미 저장한 키로 송출은 계속하고, 몇 번 재시도한다. */
async function confirmPairing() {
  if (confirmBusy) return;
  clearTimeout(confirmTimer);
  const cfg = readConfig(), pending = cfg.pendingPairing;
  if (!pending || pending.playerUrl !== cfg.playerUrl || pending.baseUrl !== cfg.baseUrl) return;
  confirmBusy = true;
  let terminal = false;
  try {
    const r = await rpc('pairing_confirm', { p_device_id: deviceId(), p_code: pending.code, p_player_key: pending.playerKey });
    terminal = !!r?.ok || ['expired', 'not_delivered', 'key_mismatch', 'invalid'].includes(r?.error);
    log(r?.ok ? '연결 저장 확인 완료' : '연결 저장 확인 응답', r?.error || '');
  } catch (e) { log('연결 저장 확인 실패', e.message); }
  finally {
    confirmBusy = false;
    const latest = readConfig();
    if (latest.pendingPairing?.id === pending.id && terminal) {
      delete latest.pendingPairing;
      try { writeConfig(latest); } catch (e) { log('연결 확인 상태 저장 실패', e.message); }
    }
    if (readConfig().pendingPairing) confirmTimer = setTimeout(confirmPairing, 15000);
  }
}
ipcMain.handle('pair:poll', async (event, code) => {
  guard(event);
  if (mode !== 'pairing' || event.sender !== mainWindow?.webContents) return { ok: false, status: 'inactive' };
  const generation = pairingGeneration;
  if (!/^[0-9]{6}$/.test(String(code || ''))) return { ok: false, status: 'expired' };
  let r;
  try { r = await rpc('pairing_poll', { p_device_id: deviceId(), p_code: String(code) }); }
  catch (_) { return { ok: false, status: 'network' }; }
  if (mode !== 'pairing' || generation !== pairingGeneration) return { ok: false, status: 'inactive' };
  if (r?.status === 'paired' && urls.UUID_RE.test(String(r.player_key || ''))) {
    try {
      const cfg = readConfig();
      if (String(r.player_key).toLowerCase() === (revokedInSession || cfg.revokedKey)) return { ok: false, status: 'expired' };
      cfg.playerUrl = urls.normalizePlayerUrl(String(r.player_key), cfg.baseUrl);
      cfg.disconnected = false;
      cfg.localStopped = false;
      if (cfg.playerUrl !== readConfig().playerUrl) resetTVState(cfg);
      cfg.pendingPairing = { id: crypto.randomBytes(16).toString('hex'), code: String(code), playerKey: String(r.player_key), playerUrl: cfg.playerUrl, baseUrl: cfg.baseUrl };
      writeConfig(cfg);
      revokedInSession = '';
    } catch (e) {
      log('연결 정보 저장 실패', e.message);
      return { ok: false, status: 'network' };
    }
    log('연결 완료', r.site_name || '', r.room_name || '');
    void confirmPairing();
    void refreshServerExpectation(true); reporter?.poke();
    const pairedGeneration = pairingGeneration;
    setTimeout(() => { if (pairedGeneration === pairingGeneration && mode === 'pairing') { startupHintShown = false; showPlayer(); } }, 2500);
    return { ok: true, status: 'paired', room_name: r.room_name || '', site_name: r.site_name || '' };
  }
  return { ok: true, status: r?.status || 'pending', ttl_sec: r?.ttl_sec };
});

// ---- 명령줄 / 자동 실행 -------------------------------------------------------------
function parseArgs(argv) {
  const out = {};
  for (const a of argv) {
    const m = /^--([a-z-]+)(?:=(.*))?$/i.exec(a);
    if (!m) continue;
    out[m[1].toLowerCase()] = m[2] === undefined ? true : m[2].replace(/^"|"$/g, '');
  }
  return out;
}
function applyArgs(argv) {
  const args = parseArgs(argv);
  let cfg = readConfig();
  let changed = false;
  if (args.reset) { cfg = { ...defaultConfig(), deviceId: cfg.deviceId }; changed = true; }
  try {
    if (typeof args['base-url'] === 'string') { cfg.baseUrl = urls.normalizeBaseUrl(args['base-url']); changed = true; }
    if ((cfg.disconnected || (!cfg.playerUrl && cfg.deviceId)) && !args.reset) { delete args['player-url']; delete args.key; }
    if (typeof args['player-url'] === 'string') { cfg.playerUrl = urls.normalizePlayerUrl(args['player-url'], cfg.baseUrl); changed = true; }
    else if (typeof args.key === 'string') { cfg.playerUrl = urls.normalizePlayerUrl(args.key, cfg.baseUrl); changed = true; }
    if (typeof args['update-manifest-url'] === 'string') {
      const u = new URL(args['update-manifest-url']);
      if (u.protocol !== 'https:') throw new Error('업데이트 주소는 https 여야 합니다.');
      cfg.updateManifestUrl = u.toString(); changed = true;
    }
  } catch (e) { log('명령줄 설정 무시:', e.message); }
  if (args['no-autostart']) { cfg.autoStart = false; changed = true; }
  if (changed) { if (cfg.pendingPairing && (cfg.pendingPairing.playerUrl !== cfg.playerUrl || cfg.pendingPairing.baseUrl !== cfg.baseUrl)) delete cfg.pendingPairing; writeConfig(cfg); }
  return { cfg, args };
}
function applyAutoStart(enabled) {
  if (!app.isPackaged) return;
  // 로그인 항목·작업 스케줄러·LaunchAgent 는 모두 복구 에이전트를 실행한다 (supervisor.js)
  supervisor.ensure(!!enabled).then(r => { supervisorState = { ok: r.ok, reason: r.reason || null }; }).catch(e => { supervisorState = { ok: false, reason: e.message }; });
}

// ---- 앱 수명주기 -------------------------------------------------------------
app.on('second-instance', (_e, argv) => {
  const before = readConfig().playerUrl;
  const { cfg, args } = applyArgs(argv);
  if (args['watchdog-start'] || args.launchd || cfg.disconnected) return; // 감시 장치가 띄운 중복 실행 — 조용히 무시
  if (mainWindow) {
    if (cfg.playerUrl && cfg.playerUrl !== before) showPlayer();
    else if (userHidden && (mode === 'player' || mode === 'offline')) setOutputHidden(false);
    else if (mode === 'player') showHint(HINT_MS);
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  migrateConfig();
  const { cfg, args } = applyArgs(process.argv);
  if (!cfg.display && screen.getAllDisplays().length) saveDisplaySelection(cfg.displayIndex || 0);
  if (typeof args['display-index'] === 'string') saveDisplaySelection(Number(args['display-index']));
  supervisor.markRunning();
  if (app.isPackaged) { try { supervisor.deployAgent(); } catch (e) { log('복구 에이전트 배치 실패', e.message); } }
  applyAutoStart(cfg.autoStart);
  log(`시작 v${APP_VERSION} ${process.platform}/${process.arch}`, Object.keys(args).filter(k => /post-|update-failed|watchdog|launchd/.test(k)).join(','));

  const allowed = ['fullscreen', 'screen-wake-lock', 'wake-lock', 'persistent-storage', 'storage-access'];
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(allowed.includes(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.includes(permission));

  updater = new Updater({
    dir: path.join(DATA_DIR, 'updates'), store: updateStore, appVersion: APP_VERSION, platform: (DEV && process.env.CLINIC_SIGNAGE_E2E_PLATFORM) || process.platform, arch: process.arch,
    deviceId, manifestUrl, trustedKeys,
    siteId: () => readConfig().siteId || null,
    policy: () => readConfig().updatePolicy || null,
    saveTrustedKeys: (keys) => { const tmp = `${keysFile}.tmp`; fs.writeFileSync(tmp, JSON.stringify({ keys, root_epoch: bundledKeyConfig().minEpoch }, null, 2)); fs.renameSync(tmp, keysFile); },
    fetchImpl: (url, opts) => net.fetch(url, opts), installer, log,
    onStateChange: () => { reporter?.poke(); updateTrayMenu(); },
    options: TIMING.updater || {}
  });
  const startup = updater.onStartup(args);
  if (startup === 'rollback') {
    log('새 버전이 반복해서 시작에 실패 → 이전 버전 복구');
    if (await updater.startRollback('boot_loop')) { quitForUpdate(); return; }
  }
  if (startup !== 'verifying') {
    const us = updater.state();
    try { installer.refreshIntegrity?.(APP_VERSION, us.prevCleaned ? null : (us.prevVersion || null)); } catch (_) {}
  }

  reporter = new StatusReporter({
    rpc, getKey: () => revokedInSession ? '' : urls.keyFromPlayerUrl(readConfig().playerUrl), deviceId, buildReport, onCommand: handleCommand, log,
    commands: commandStore,
    onRevoked: confirmServerRevocation,
    onPolicy: (p) => {
      const cfg = readConfig();
      const next = { hold: !!p.hold, max_version: p.max_version || null };
      const site = typeof p.site_id === 'string' ? p.site_id : null;
      if (JSON.stringify(cfg.updatePolicy || null) !== JSON.stringify(next) || (site && cfg.siteId !== site)) { cfg.updatePolicy = next; if (site) cfg.siteId = site; writeConfig(cfg); }
    },
    ...(TIMING.reportMs ? { intervalMs: TIMING.reportMs, minGapMs: Math.min(30000, TIMING.reportMs) } : {})
  });

  blockerId = powerSaveBlocker.start('prevent-display-sleep');
  createWindow();
  void confirmPairing();
  createTray();
  scheduleDailyReload();
  probeTimer = setInterval(() => { probeTick().catch(e => log('감시 오류', e)); }, PROBE_MS);
  loopTimer = setInterval(() => { loopTick().catch(e => log('주기 작업 오류', e)); }, LOOP_MS);
  updaterTimer = setInterval(() => { void updaterTick(); }, TIMING.updaterTickMs || 60000);
  setTimeout(() => { void refreshServerExpectation(true); void updaterTick(); }, 5000);
  screen.on('display-removed', onDisplaysChanged);
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-metrics-changed', onDisplaysChanged);
});

// 개발/테스트 전용 내부 접근 (패키징된 앱에서는 만들지 않는다)
if (DEV && process.env.CLINIC_SIGNAGE_E2E) {
  globalThis.__clinicSignageTest = {
    softReload, loopTick, probeTick, updaterTick: (f) => updaterTick(f), buildReport,
    triggerDaily: () => { dailyDueAt = Date.now() - 1; },
    info: () => ({ mode, lastWatch, lastAction, lastActionAt, displayState, online, pendingSoftReload, dailyDueAt, lastLoadAt, lastDailyReloadAt, serverExpect, update: updater?.publicState(), workstation, visible: !!mainWindow?.isVisible() }),
    window: () => mainWindow,
    displaysChanged: () => { placeWindow(); return displayState; },
    reporterTick: () => reporter?.tick(),
    pokeReport: () => reporter?.poke(),
    runSelfTest: () => runSelfTest(),
    selfTest: () => selfTest,
    commands: () => JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'commands.json'), 'utf8')),
    updateState: () => updater?.state(),
    expectValue: () => expectValue(), serverOnline: () => serverOnline()
  };
}

app.on('child-process-gone', (_e, d) => {
  if (d.type !== 'GPU') return;
  log('GPU 프로세스 종료', d);
  const t = Date.now();
  gpuCrashes = gpuCrashes.filter(x => t - x < 30 * 60 * 1000);
  gpuCrashes.push(t);
  const cfg = readConfig();
  if (gpuCrashes.length >= 3 && !cfg.disableGpu) {
    cfg.disableGpu = true; writeConfig(cfg);
    log('GPU 반복 오류 → 하드웨어 가속을 끄고 재시작');
    relaunchApp('gpu_crash_loop');
  }
});
app.on('window-all-closed', () => { if (allowQuit) app.quit(); });
app.on('activate', () => { if (!mainWindow) createWindow(); });
app.on('before-quit', () => {
  allowQuit = true;
  log.flush?.();
  for (const t of [probeTimer, loopTimer, updaterTimer]) clearInterval(t);
  if (blockerId !== null) { try { powerSaveBlocker.stop(blockerId); } catch (_) {} }
});
process.on('SIGTERM', () => { allowQuit = true; app.quit(); });
process.on('uncaughtException', (e) => log('uncaughtException', e));
process.on('unhandledRejection', (e) => log('unhandledRejection', e));
