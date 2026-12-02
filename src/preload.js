'use strict';
// 로컬 화면(설정/연결 코드/오프라인, file://)에서만 쓰는 최소 API. 원격 플레이어 페이지에는 노출하지 않는다.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('signageApp', {
    getConfig: () => ipcRenderer.invoke('setup:get'),
    save: (cfg) => ipcRenderer.invoke('setup:save', cfg),
    pairWithCode: (cfg) => ipcRenderer.invoke('setup:pair', cfg),
    cancel: () => ipcRenderer.invoke('setup:cancel'),
    quit: () => ipcRenderer.invoke('setup:quit'),
    openSetup: () => ipcRenderer.invoke('setup:open'),
    checkUpdate: () => ipcRenderer.invoke('setup:update-check'),
    selftestResult: (r) => ipcRenderer.invoke('selftest:result', r),
    retry: () => ipcRenderer.invoke('offline:retry'),
    pairInfo: () => ipcRenderer.invoke('pair:info'),
    pairRequest: () => ipcRenderer.invoke('pair:request'),
    pairPoll: (code) => ipcRenderer.invoke('pair:poll', code)
  });
}

// Isolated-world controls: no API exposed to the remote player. Only genuine
// pointer/keyboard activation can request these narrowly scoped window actions.
function inCorner(x, y, width, height) {
  return Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0 && x >= Math.max(0, width - 48) && x < width && y >= 0 && y < Math.min(48, height);
}
function mountCornerControls() {
  if (!document.documentElement || window.top !== window) return;
  const host = document.createElement('div');
  host.id = '__clinic_signage_controls';
  const style = (el, values) => Object.assign(el.style, values);
  style(host, { position: 'fixed', top: '8px', right: '8px', zIndex: '2147483647', display: 'none', pointerEvents: 'auto', cursor: 'default' });
  const shadow = host.attachShadow({ mode: 'closed' });
  const bar = document.createElement('div');
  style(bar, { display: 'flex', gap: '2px', padding: '4px', borderRadius: '8px', background: 'rgba(18,18,18,.92)', color: '#fff', boxShadow: '0 2px 12px #0005', font: '16px system-ui', cursor: 'default' });
  let enterTimer = null, leaveTimer = null, visible = false, inBar = false;
  const clearEnter = () => { clearTimeout(enterTimer); enterTimer = null; };
  const clearLeave = () => { clearTimeout(leaveTimer); leaveTimer = null; };
  function show() { clearEnter(); clearLeave(); visible = true; host.style.display = 'block'; }
  function hide() { clearEnter(); clearLeave(); visible = false; inBar = false; host.style.display = 'none'; }
  function deferHide() { clearEnter(); if (visible && !leaveTimer) leaveTimer = setTimeout(hide, 500); }
  for (const [action, symbol, label] of [['stop','■','송출 중지 (트레이에서 다시 시작)'], ['settings','⚙','설정'], ['minimize','−','최소화'], ['toggle','□','전체화면 / 일반 창 전환'], ['hide','×','송출 화면 닫기 (프로그램 유지)']]) {
    const button = document.createElement('button');
    button.type = 'button'; button.textContent = symbol; button.title = label; button.setAttribute('aria-label', label);
    style(button, { width: '38px', height: '34px', padding: '0', border: '0', borderRadius: '5px', color: '#fff', background: 'transparent', font: '20px system-ui', cursor: 'pointer', lineHeight: '1' });
    button.addEventListener('pointerenter', () => { button.style.background = action === 'hide' ? '#b42323' : '#ffffff25'; });
    button.addEventListener('pointerleave', () => { button.style.background = 'transparent'; });
    button.addEventListener('click', e => {
      if (!e.isTrusted) return;
      e.stopPropagation(); hide();
      ipcRenderer.invoke('output:control', action).catch(() => {});
    });
    bar.appendChild(button);
  }
  shadow.appendChild(bar); document.documentElement.appendChild(host);
  host.addEventListener('pointerenter', () => { inBar = true; clearLeave(); });
  host.addEventListener('pointerleave', () => { inBar = false; deferHide(); });
  document.addEventListener('pointermove', e => {
    if (!e.isTrusted) return;
    if (inBar || e.composedPath().includes(host)) { clearLeave(); return; }
    if (inCorner(e.clientX, e.clientY, window.innerWidth, window.innerHeight)) {
      clearLeave(); if (!visible && !enterTimer) enterTimer = setTimeout(show, 300);
    } else deferHide();
  }, { capture: true, passive: true });
  document.addEventListener('pointerout', e => { if (!e.relatedTarget) deferHide(); }, true);
  window.addEventListener('blur', hide);
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); });
  window.addEventListener('resize', hide);
}
if (location.protocol === 'https:' || (location.protocol === 'file:' && location.pathname.endsWith('/offline.html'))) {
  window.addEventListener('DOMContentLoaded', mountCornerControls, { once: true });
}
