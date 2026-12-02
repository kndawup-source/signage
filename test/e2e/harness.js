'use strict';
// Electron 실제 실행 테스트용 진입점.
// - https://signage.test (웹 저장소 파일 그대로 + vercel.json 보안 헤더), Supabase/R2/CDN/업데이트 다운로드 서버를
//   protocol.handle('https') 로 흉내 낸다. 브라우저 엔진·서비스워커·Cache Storage·<video> 재생은 실제 Electron 그대로.
// - 127.0.0.1 제어 서버로 테스트 러너가 오프라인 전환, 재생목록 변경, 원격 명령, 업데이트 매니페스트를 바꾼다.
// - 그 다음 실제 앱(src/main.js)을 그대로 불러온다.
const { app, session, BrowserWindow } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const E = JSON.parse(process.env.E2E_CONFIG);
E.userData = process.env.CLINIC_SIGNAGE_USER_DATA;
const WEB_ROOT = E.webRoot;
const vercel = JSON.parse(fs.readFileSync(path.join(WEB_ROOT, 'vercel.json'), 'utf8'));
const securityHeaders = Object.fromEntries(vercel.headers[0].headers.map(h => [h.key, h.value]));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.mp4': 'video/mp4', '.png': 'image/png', '.svg': 'image/svg+xml', '.exe': 'application/octet-stream' };

const S = {
  offline: !!E.startOffline, breakPlayer: !!E.breakPlayer,
  room: { id: '11111111-1111-4111-8111-111111111111', site_id: '22222222-2222-4222-8222-222222222222', name: '진료실 1', group_id: null, room_mode: 'treatment', force_mute: true, volume: 0, paused: false, overlay_text: null, reload_nonce: null },
  mode: E.mode || 'default',
  playlist: E.playlist || ['a', 'b'],
  reports: [], requests: [], command: null, manifest: null, dlDelayMs: 0, dlFile: null
};
const mediaPath = (n) => path.join(E.mediaDir, `${n}.mp4`);
function stateJson() {
  const playlist = S.playlist.map((n, i) => ({
    id: (() => { const h = require('node:crypto').createHash('md5').update(String(n)).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; })(),
    title: `영상 ${n}`, source: 'r2', file_path: null, url: `https://pub-test.r2.dev/${n}.mp4`,
    size: fs.statSync(mediaPath(n)).size, file_modified_at: '2026-01-01T00:00:00Z'
  }));
  return {
    room: S.room, mode: S.mode, priority: S.mode, operating: S.mode === 'closed' ? { active: false, reason: 'closed' } : { active: true, reason: 'open' }, playlist, emergency_video: null,
    sync_revision: `rev:${S.playlist.join(',')}:${S.room.paused}:${S.mode}`, playlist_hash: `hash:${S.playlist.join(',')}`,
    next_transition_at: null, media_server_url: '', server_time: new Date().toISOString()
  };
}
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS,HEAD', 'Access-Control-Expose-Headers': 'Content-Length,Content-Range,Accept-Ranges' };

function fileResponse(file, req, extra = {}) {
  const buf = fs.readFileSync(file);
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.get('range');
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m[1] ? Number(m[1]) : Math.max(0, buf.length - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
    if (start >= buf.length) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${buf.length}`, ...extra } });
    return new Response(buf.subarray(start, end + 1), { status: 206, headers: { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes', ...extra } });
  }
  return new Response(buf, { status: 200, headers: { 'Content-Type': type, 'Content-Length': String(buf.length), 'Accept-Ranges': 'bytes', ...extra } });
}
function slowFileResponse(file, req) {
  const buf = fs.readFileSync(file);
  const range = req.headers.get('range');
  let start = 0, status = 200;
  const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes' };
  if (range) { start = Number(/bytes=(\d+)-/.exec(range)[1]); status = 206; headers['Content-Range'] = `bytes ${start}-${buf.length - 1}/${buf.length}`; }
  headers['Content-Length'] = String(buf.length - start);
  let pos = start;
  const stream = new ReadableStream({
    async pull(ctrl) {
      if (S.offline) { ctrl.error(new Error('offline')); return; }
      if (pos >= buf.length) { ctrl.close(); return; }
      if (S.dlDelayMs) await new Promise(r => setTimeout(r, S.dlDelayMs));
      ctrl.enqueue(buf.subarray(pos, pos + 32 * 1024)); pos += 32 * 1024;
    }
  });
  return new Response(stream, { status, headers });
}

async function handler(req) {
  const u = new URL(req.url);
  S.requests.push({ at: Date.now(), method: req.method, url: req.url.slice(0, 200), range: req.headers.get('range') || null });
  if (S.requests.length > 2000) S.requests.splice(0, 500);
  if (S.offline) throw new Error('E2E_OFFLINE');
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (u.host === 'signage.test') {
    if (u.pathname === '/api/native-playlist') {
      const st = stateJson();
      return new Response(JSON.stringify({ contract: 'clinic-signage-native/v1', room: { id: st.room.id, paused: st.room.paused }, mode: st.mode, playlist: st.playlist }), { headers: { 'Content-Type': 'application/json' } });
    }
    if (u.pathname === '/desktop-update/manifest.json') return S.manifest ? new Response(S.manifest, { headers: { 'Content-Type': 'application/json', ...cors } }) : new Response('not found', { status: 404 });
    if (u.pathname === '/player.html' && S.breakPlayer) return new Response('<!doctype html><title>broken</title><p>broken build</p>', { headers: { 'Content-Type': 'text/html; charset=utf-8', ...securityHeaders } });
    if (u.pathname === '/js/config.js') {
      const body = `window.CLINIC_SIGNAGE_CONFIG=Object.freeze({supabaseUrl:'https://mocksupa.supabase.co',supabaseAnonKey:'e2e-anon-key',pollMs:4000,pollMsRealtime:300000,enablePlayerRealtime:false,heartbeatMs:300000,livePresenceMs:30000,livePollMs:60000,onlineThresholdMs:600000});`;
      return new Response(body, { headers: { 'Content-Type': 'application/javascript; charset=utf-8', ...securityHeaders } });
    }
    const rel = decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname).replace(/^\/+/, '');
    const file = path.resolve(WEB_ROOT, rel);
    if (!file.startsWith(WEB_ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response('not found', { status: 404 });
    return fileResponse(file, req, { ...securityHeaders, 'Cache-Control': 'public, max-age=0, must-revalidate' });
  }
  if (u.host === 'cdn.jsdelivr.net' && u.pathname === '/npm/@supabase/supabase-js@2.118.0/dist/umd/supabase.js') {
    return fileResponse(path.join(WEB_ROOT, 'vendor/supabase-js-2.118.0.umd.js'), req, cors);
  }
  if (u.host === 'mocksupa.supabase.co') {
    const fn = (/\/rest\/v1\/rpc\/([a-z_]+)/.exec(u.pathname) || [])[1];
    const body = req.method === 'POST' ? await req.text() : '';
    const json = (v, status = 200) => new Response(v === undefined ? '' : JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json', ...cors } });
    if (fn === 'player_get_state_lite' || fn === 'player_get_state') return json(stateJson());
    if (['player_report', 'player_live_ping', 'player_heartbeat'].includes(fn)) return json({ ok: true, server_time: new Date().toISOString() });
    if (fn === 'desktop_player_report') {
      const b = JSON.parse(body || '{}');
      S.reports.push({ at: Date.now(), ...b });
      const res = b.p_report?.command_result;
      let ack = null;
      if (res && S.command && res.id === S.command.id) { S.command.results = [...(S.command.results || []), res.status]; if (!S.command.redeliver) { ack = res.id; if (['done', 'failed'].includes(res.status)) S.command.acked = true; } }
      const cmd = S.command && !S.command.acked && (!S.command.delivered || S.command.redeliver) ? S.command : null;
      if (cmd) { cmd.delivered = (cmd.delivered || 0) + 1; }
      return json({ ok: true, server_time: new Date().toISOString(), device_managed: true, update_policy: { hold: false, site_id: S.room.site_id }, ...(ack ? { command_result_ack: ack } : {}), ...(cmd ? { command: { id: cmd.id, type: cmd.type } } : {}) });
    }
    return json({ message: 'function not found' }, 404);
  }
  if (u.host === 'pub-test.r2.dev') {
    const name = path.basename(u.pathname, '.mp4');
    if (!fs.existsSync(mediaPath(name))) return new Response('nf', { status: 404, headers: cors });
    return fileResponse(mediaPath(name), req, cors);
  }
  if (u.host === 'dl.test' && S.dlFile) return slowFileResponse(S.dlFile, req);
  return new Response('blocked in e2e', { status: 404 });
}

// 업데이트 설치 동작을 기록만 하는 설치기 (실제 파일 교체·복구는 에이전트 단위 테스트에서 검증)
// E2E_INSTALLER_MODE: ok | busy | never_start | blocked
const markerDir = E.markerDir;
const mark = (name, v) => fs.writeFileSync(path.join(markerDir, `${name}.json`), JSON.stringify({ at: Date.now(), ...v }));
const disk = path.join(markerDir, 'disk.json');
const D = () => { try { return JSON.parse(fs.readFileSync(disk, 'utf8')); } catch (_) { return { txn: {}, rec: {}, manifests: {} }; } };
const saveD = (d) => fs.writeFileSync(disk, JSON.stringify(d));
const imode = () => { try { return fs.readFileSync(path.join(markerDir, 'installer-mode'), 'utf8').trim(); } catch (_) { return process.env.E2E_INSTALLER_MODE || 'ok'; } };
globalThis.__clinicSignageInstallerOverride = {
  supported: () => ({ ok: true }), freeBytes: () => 1e12,
  async prepare(file) { mark('prepared', { file }); return { kind: 'e2e' }; },
  async launchApply(file) {
    const m = imode();
    if (m === 'busy') throw new Error('installer_busy');
    if (m === 'blocked') throw new Error('installer_blocked_by_security_software');
    if (m === 'never_start') { await new Promise(r => setTimeout(r, 300)); throw new Error('installer_start_timeout'); }
    mark('applied', { file, sha: require('node:crypto').createHash('sha512').update(fs.readFileSync(file)).digest('base64') });
    const d = D(); d.txn = { state: 'installed', target: JSON.parse(fs.readFileSync(path.join(E.userData, 'update-state.json'), 'utf8')).target }; saveD(d);
  },
  async canRollback(to) { const m = imode(); return m === 'prev_damaged' ? { ok: false, reason: 'previous_damaged' } : { ok: true, verified: true }; },
  async launchRollback() { mark('rolled', {}); const d = D(); d.txn = { state: 'rolled_back' }; saveD(d); },
  async cleanupPrevious() { mark('cleaned', {}); },
  async recordInstalled(v) { const d = D(); d.manifests[v] = true; saveD(d); mark('recorded', { v }); },
  loadManifest: (v) => D().manifests[v] || null,
  refreshIntegrity() {},
  readTxn: () => D().txn, writeTxn: (t) => { const d = D(); d.txn = t; saveD(d); }, readRecovery: () => D().rec || {}
};

function control(req, res) {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', async () => {
    const send = (v, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v ?? null)); };
    try {
      const T = globalThis.__clinicSignageTest;
      const b = body ? JSON.parse(body) : {};
      switch (req.url) {
        case '/info': return send({ ...(T ? T.info() : {}), reports: S.reports.length, command: S.command });
        case '/offline': S.offline = !!b.on; return send({ offline: S.offline });
        case '/break': S.breakPlayer = !!b.on; return send({ breakPlayer: S.breakPlayer });
        case '/installer-mode': fs.writeFileSync(path.join(markerDir, 'installer-mode'), String(b.mode || 'ok')); return send({ ok: true });
        case '/playlist': S.playlist = b.names; return send(stateJson().playlist.map(x => x.url));
        case '/room': Object.assign(S.room, b); return send(S.room);
        case '/mode': S.mode = b.mode || 'default'; return send({ mode: S.mode });
        case '/manifest': S.manifest = b.text || null; return send({ ok: true });
        case '/dl': S.dlFile = b.file || null; S.dlDelayMs = Number(b.delayMs || 0); return send({ ok: true });
        case '/command': S.command = { id: b.id, type: b.type, redeliver: !!b.redeliver }; return send(S.command);
        case '/reports': return send(S.reports.slice(-Number(b.n || 5)));
        case '/requests': return send(S.requests.filter(r => !b.match || r.url.includes(b.match)).slice(-50));
        case '/exec': {
          const w = T.window();
          if (!w) return send({ error: 'no window' });
          return send(await w.webContents.executeJavaScript(b.js, true));
        }
        case '/call': return send(await T[b.fn](...(b.args || [])));
        case '/quit': send({ ok: true }); setTimeout(() => app.exit(0), 100); return;
        default: return send({ error: 'unknown' }, 404);
      }
    } catch (e) { send({ error: String(e && e.stack || e) }, 500); }
  });
}

app.whenReady().then(() => {
  session.defaultSession.protocol.handle('https', handler);
  http.createServer(control).listen(E.controlPort, '127.0.0.1');
});
process.on('exit', () => {});
require(path.join(__dirname, '..', '..', 'src', 'main.js'));
