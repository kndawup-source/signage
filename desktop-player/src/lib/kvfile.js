'use strict';
// 설치 프로그램(NSIS)·복구 에이전트(JScript/bash)·앱이 함께 읽고 쓰는 단순 key=value 파일.
// Windows 는 UTF-16LE(BOM) — NSIS·WSH 가 한글 경로를 그대로 다룰 수 있다. macOS 는 UTF-8.
const fs = require('node:fs');
const path = require('node:path');

function decode(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  return buf.toString('utf8');
}
function parse(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_.-]+)\s*=(.*)$/.exec(line);
    if (m) out[m[1].toLowerCase()] = m[2].trim();
  }
  return out;
}
function read(file) {
  try { return parse(decode(fs.readFileSync(file))); } catch (_) { return {}; }
}
function serialize(obj) {
  return Object.entries(obj).filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => `${k}=${String(v).replace(/[\r\n]+/g, ' ')}`).join('\r\n') + '\r\n';
}
function write(file, obj, encoding = process.platform === 'win32' ? 'utf16le' : 'utf8') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = serialize(obj);
  const buf = encoding === 'utf16le' ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]) : Buffer.from(text, 'utf8');
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, buf); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
module.exports = { read, write, parse, serialize, decode };
