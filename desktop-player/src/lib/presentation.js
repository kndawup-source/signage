'use strict';
// Presentation only: never reload the player or change its paired TV.
const normalize = value => ['dedicated', 'windowed'].includes(value) ? value : 'background';
const cursorCss = value => `html,body,*{cursor:${normalize(value) === 'dedicated' ? 'none' : 'default'} !important} #__clinic_signage_controls {cursor:default !important}`;
// Redundant topmost/kiosk calls can reorder windows on some OS versions.
const kiosk = (win, value) => { if (win.isKiosk() !== value) win.setKiosk(value); };
const topmost = (win, value) => { if (win.isAlwaysOnTop() !== value) { if (value) win.setAlwaysOnTop(true, 'screen-saver'); else win.setAlwaysOnTop(false); } };
const focusable = (win, value) => { if (win.isFocusable() !== value) win.setFocusable(value); };
function place(win, { target, workstation, platform, preference, hidden, reveal = false, windowBounds }) {
  const dedicated = normalize(preference) === 'dedicated';
  if (!target || hidden) {
    kiosk(win, false);
    if (win.isFullScreen()) win.setFullScreen(false);
    topmost(win, false);
    win.hide();
    return;
  }
  if (normalize(preference) === 'windowed') {
    kiosk(win, false); if (win.isFullScreen()) win.setFullScreen(false); topmost(win, false);
    focusable(win, true); win.setSkipTaskbar(false); win.setResizable?.(true);
    const a = target.workArea || target.bounds;
    const w = Math.min(a.width, Math.max(Math.min(320,a.width), windowBounds?.width || Math.round(a.width*.75)));
    const h = Math.min(a.height, Math.max(Math.min(180,a.height), windowBounds?.height || Math.round(a.height*.75)));
    const x = Math.max(a.x, Math.min(a.x+a.width-w, windowBounds?.x ?? Math.round(a.x+(a.width-w)/2)));
    const y = Math.max(a.y, Math.min(a.y+a.height-h, windowBounds?.y ?? Math.round(a.y+(a.height-h)/2)));
    const old = win.getBounds(); if (old.x!==x || old.y!==y || old.width!==w || old.height!==h) win.setBounds({x,y,width:w,height:h});
    if (!win.isVisible() || win.isMinimized()) { if (win.isMinimized()) win.restore(); win.showInactive(); }
    if (reveal) win.moveTop();
    return;
  }
  // Only dedicated single-display mode uses OS fullscreen/kiosk. A normal
  // frameless window in background mode allows other windows above it.
  if (!dedicated || workstation) {
    kiosk(win, false);
    if (win.isFullScreen()) win.setFullScreen(false);
    topmost(win, false);
    focusable(win, !workstation);
    win.setSkipTaskbar(true);
    win.setResizable?.(false);
    const { x,y,width,height } = target.bounds;
    const old = win.getBounds();
    if (old.x !== x || old.y !== y || old.width !== width || old.height !== height) win.setBounds({x,y,width,height});
    if (dedicated) topmost(win, true);
    if (!win.isVisible() || win.isMinimized()) { if (win.isMinimized()) win.restore(); win.showInactive(); }
    if (reveal) win.moveTop(); // user-requested reveal only, never periodic reload
    return;
  }
  focusable(win, true);
  win.setResizable?.(true);
  win.setSkipTaskbar(false);
  if (!win.isFullScreen()) win.setBounds(target.bounds);
  if (!win.isVisible()) win.show();
  if (platform !== 'darwin' && !win.isFullScreen()) win.setFullScreen(true);
  kiosk(win, true);
  topmost(win, true);
}
module.exports = { normalize, cursorCss, place };
