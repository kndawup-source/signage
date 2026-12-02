'use strict';
(() => {
  const v = document.getElementById('v');
  const done = (ok, detail) => { try { window.signageApp.selftestResult({ ok, detail }); } catch (_) {} };
  let finished = false;
  const finish = (ok, detail) => { if (finished) return; finished = true; done(ok, detail); };
  v.addEventListener('error', () => finish(false, `media_error_${v.error ? v.error.code : 0}`));
  const start = async () => {
    try { await v.play(); } catch (e) { finish(false, `play_rejected:${e && e.name}`); return; }
    const t0 = v.currentTime;
    setTimeout(() => {
      const advanced = v.currentTime - t0;
      if (advanced > 0.5 && v.videoWidth > 0 && !v.error) finish(true, `advanced_${advanced.toFixed(2)}s_${v.videoWidth}x${v.videoHeight}`);
      else finish(false, `not_advancing_${advanced.toFixed(2)}`);
    }, 2000);
  };
  if (v.readyState >= 2) start(); else v.addEventListener('loadeddata', start, { once: true });
  setTimeout(() => finish(false, 'timeout'), 12000);
})();
