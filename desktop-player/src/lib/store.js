'use strict';
// JSON 파일 저장소: 임시 파일 + fsync + rename 으로 원자적으로 쓰고, 직전 정상본을 .bak 로 남긴다.
// 전원이 갑자기 꺼져 파일이 깨져도 .bak 에서 복구한다 (TV 연결 정보 보존).
const fs = require('node:fs');
const path = require('node:path');

function readJson(file) {
  const text = fs.readFileSync(file, 'utf8');
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_json_object');
  return value;
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const data = JSON.stringify(value, null, 2);
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

function createJsonStore(file, defaults = () => ({})) {
  const bak = `${file}.bak`;
  let lastGood = null;
  function read() {
    for (const f of [file, bak]) {
      try {
        const v = readJson(f);
        lastGood = v;
        return { ...defaults(), ...v };
      } catch (_) {}
    }
    return { ...defaults(), ...(lastGood || {}) };
  }
  function write(value) {
    // 현재 파일이 정상일 때만 백업으로 보관한다 (깨진 파일로 백업을 덮어쓰지 않는다)
    try { readJson(file); fs.copyFileSync(file, bak); } catch (_) {}
    writeJsonAtomic(file, value);
    lastGood = value;
  }
  function update(fn) {
    const cur = read();
    const next = fn(cur) || cur;
    write(next);
    return next;
  }
  return { file, read, write, update };
}

module.exports = { createJsonStore, writeJsonAtomic, readJson };
