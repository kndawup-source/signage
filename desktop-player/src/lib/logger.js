'use strict';
// 회전 로그. 파일 하나 maxBytes, 이전 파일 keep개까지만 보관 → 최대 maxBytes*(keep+1) 바이트.
// 같은 내용이 짧은 시간에 반복되면 한 줄로 묶어 디스크 쓰기와 용량 증가를 줄인다.
const fs = require('node:fs');
const path = require('node:path');

function fmt(a) {
  if (a instanceof Error) return a.stack || a.message;
  if (typeof a === 'string') return a;
  try { return JSON.stringify(a); } catch (_) { return String(a); }
}

function createLogger({ dir, file = 'player.log', maxBytes = 1024 * 1024, keep = 3, repeatWindowMs = 60000, echo = false, now = () => Date.now() } = {}) {
  const target = path.join(dir, file);
  let last = { text: '', at: 0, repeats: 0 };
  let sizeEstimate = null;

  function rotateIfNeeded() {
    try {
      if (sizeEstimate === null) sizeEstimate = fs.statSync(target).size;
    } catch (_) { sizeEstimate = 0; return; }
    if (sizeEstimate < maxBytes) return;
    try { fs.rmSync(`${target}.${keep}`, { force: true }); } catch (_) {}
    for (let i = keep - 1; i >= 1; i--) {
      try { if (fs.existsSync(`${target}.${i}`)) fs.renameSync(`${target}.${i}`, `${target}.${i + 1}`); } catch (_) {}
    }
    try { fs.renameSync(target, `${target}.1`); } catch (_) {}
    sizeEstimate = 0;
  }
  function write(line) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      rotateIfNeeded();
      fs.appendFileSync(target, line);
      sizeEstimate = (sizeEstimate || 0) + Buffer.byteLength(line);
    } catch (_) {}
    if (echo) process.stdout.write(line);
  }
  function flushRepeats() {
    if (last.repeats > 0) {
      write(`[${new Date(now()).toISOString()}] (직전 메시지 ${last.repeats}회 반복)\n`);
      last.repeats = 0;
    }
  }
  function log(...args) {
    const text = args.map(fmt).join(' ').slice(0, 4000);
    const t = now();
    if (text === last.text && t - last.at < repeatWindowMs) { last.repeats++; return; }
    flushRepeats();
    last = { text, at: t, repeats: 0 };
    write(`[${new Date(t).toISOString()}] ${text}\n`);
  }
  log.flush = flushRepeats;
  log.file = target;
  log.files = () => [target, ...Array.from({ length: keep }, (_, i) => `${target}.${i + 1}`)];
  return log;
}

module.exports = { createLogger };
