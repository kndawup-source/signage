'use strict';
// 설치 폴더(또는 .app 번들)의 파일 목록·크기·SHA-256 기록과 검증.
// - 새 버전이 정상 송출을 확인한 뒤 그 폴더를 기록해 두고, 나중에 그 버전으로 되돌릴 때(.prev) 손상·변조 여부를 확인한다.
// - macOS 는 미리 풀어 둔 새 앱(.update.app)을 교체 직전에 다시 확인한다.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

async function hashFile(file) {
  const h = crypto.createHash('sha256');
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (!bytesRead) break;
      h.update(buf.subarray(0, bytesRead));
    }
  } finally { await fh.close(); }
  return h.digest('hex');
}

async function walk(root, rel = '', out = []) {
  for (const ent of await fsp.readdir(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.name === '.csp-complete') continue;
    if (ent.isDirectory()) await walk(root, r, out);
    else if (ent.isFile()) out.push(r);
    else if (ent.isSymbolicLink()) out.push(`${r}@link`);
  }
  return out;
}

/** 폴더 전체 기록 (macOS 번들의 심볼릭 링크는 대상 경로만 기록) */
async function computeManifest(dir, { version = null } = {}) {
  const files = {};
  for (const r of (await walk(dir)).sort()) {
    if (r.endsWith('@link')) { const rr = r.slice(0, -5); files[rr] = { link: await fsp.readlink(path.join(dir, rr)) }; continue; }
    const st = await fsp.stat(path.join(dir, r));
    files[r] = { size: st.size, sha256: await hashFile(path.join(dir, r)) };
  }
  return { version, created_at: new Date().toISOString(), count: Object.keys(files).length, files };
}

/** 기록과 비교. 빠진 파일·크기·해시가 다르면 실패 (추가 파일은 허용하지 않음) */
async function verifyManifest(dir, manifest) {
  if (!manifest || !manifest.files) return { ok: false, reason: 'no_manifest' };
  if (!fs.existsSync(dir)) return { ok: false, reason: 'missing_dir' };
  const mismatches = [];
  const present = new Set((await walk(dir)).map(r => r.replace(/@link$/, '')));
  for (const [r, e] of Object.entries(manifest.files)) {
    if (!present.has(r)) { mismatches.push(`missing:${r}`); continue; }
    present.delete(r);
    const p = path.join(dir, r);
    if (e.link !== undefined) { if (await fsp.readlink(p).catch(() => null) !== e.link) mismatches.push(`link:${r}`); continue; }
    const st = await fsp.stat(p);
    if (st.size !== e.size) { mismatches.push(`size:${r}`); continue; }
    if (await hashFile(p) !== e.sha256) mismatches.push(`hash:${r}`);
    if (mismatches.length > 20) break;
  }
  for (const extra of present) { mismatches.push(`extra:${extra}`); if (mismatches.length > 20) break; }
  return { ok: mismatches.length === 0, reason: mismatches.length ? 'mismatch' : null, mismatches: mismatches.slice(0, 20) };
}

module.exports = { computeManifest, verifyManifest, hashFile };
