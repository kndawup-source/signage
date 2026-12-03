#!/usr/bin/env node
'use strict';
/*
 * TV 화면 리소스 리비전(ASSET_REV) 단일 기준.
 *
 * 서비스워커는 리비전 번호로 TV 화면 파일(player-sw.js 의 SHELL 목록)을 캐시한다.
 * 화면 파일을 고치고 리비전을 올리지 않으면 TV는 예전 파일로 계속 재생한다.
 * scripts/asset-rev.json 에 "리비전 → 화면 파일 내용 해시"를 기록해 두고, 내용이 바뀌었는데 리비전이 그대로면 실패시킨다.
 *
 *   node scripts/asset-rev.js check    검사만 (check-release.js 가 호출)
 *   node scripts/asset-rev.js bump     리비전 +1 (version.js · player-sw.js · player.html 동시 수정) 후 기록
 *
 * 해시는 리비전 숫자를 지운 내용으로 계산한다. 리비전만 올리는 것은 내용 변경으로 보지 않는다.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const RECORD = path.join(ROOT, 'scripts', 'asset-rev.json');
const REV_FILES = { version: 'js/version.js', sw: 'player-sw.js', html: 'player.html' };

const read = (rel, root = ROOT) => fs.readFileSync(path.join(root, rel), 'utf8');

function currentRevs(root = ROOT) {
  const v = read(REV_FILES.version, root), sw = read(REV_FILES.sw, root), h = read(REV_FILES.html, root);
  return {
    version: (/CLINIC_SIGNAGE_ASSET_REV\s*=\s*(\d+)/.exec(v) || [])[1],
    sw: (/const ASSET_REV=(\d+);/.exec(sw) || [])[1],
    data: (/data-asset-rev="(\d+)"/.exec(h) || [])[1],
    urls: [...h.matchAll(/[?&](?:amp;)?r=(\d+)/g)].map(m => m[1])
  };
}

/** player-sw.js SHELL 목록의 같은 서버 파일 (쿼리 제거) */
function shellFiles(root = ROOT) {
  const sw = read(REV_FILES.sw, root);
  const block = (/const SHELL=\[([\s\S]*?)\];/.exec(sw) || [])[1];
  if (!block) throw new Error('player-sw.js SHELL 목록을 찾을 수 없습니다');
  const consts = Object.fromEntries([...sw.matchAll(/const (\w+)='([^']+)';/g)].map(m => [m[1], m[2]]));
  const files = [];
  for (const raw of block.split(',').map(s => s.trim()).filter(Boolean)) {
    let p = raw;
    if (/^[A-Z_]+$/.test(p)) p = consts[p];
    else p = p.replace(/^[`'"]|[`'"]$/g, '');
    if (!p || !p.startsWith('/')) throw new Error(`SHELL 항목 해석 실패: ${raw}`);
    files.push(p.split('?')[0].replace(/^\/+/, ''));
  }
  return [...new Set(files)].sort();
}

function normalize(text) {
  return text
    .replace(/CLINIC_SIGNAGE_ASSET_REV\s*=\s*\d+/g, 'CLINIC_SIGNAGE_ASSET_REV = #')
    .replace(/([?&](?:amp;)?r=)\d+/g, '$1#')
    .replace(/data-asset-rev="\d+"/g, 'data-asset-rev="#"');
}

function contentHash(root = ROOT) {
  const h = crypto.createHash('sha256');
  for (const rel of shellFiles(root)) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) throw new Error(`TV 화면 파일 없음: ${rel}`);
    const buf = fs.readFileSync(file);
    const body = /\.(js|html|css)$/.test(rel) ? Buffer.from(normalize(buf.toString('utf8')), 'utf8') : buf;
    h.update(rel).update('\0').update(body).update('\0');
  }
  return h.digest('hex');
}

/** @returns {string[]} 오류 목록 (빈 배열이면 통과) */
function check(root = ROOT) {
  const errors = [];
  const r = currentRevs(root);
  if (!r.version || r.version !== r.sw || r.version !== r.data || !r.urls.length || r.urls.some(x => x !== r.version)) {
    errors.push(`asset revision mismatch: version.js=${r.version} sw=${r.sw} data=${r.data} urls=${r.urls.join(',')}`);
    return errors;
  }
  const recordFile = path.join(root, 'scripts', 'asset-rev.json');
  if (!fs.existsSync(recordFile)) { errors.push('scripts/asset-rev.json 없음: node scripts/asset-rev.js bump 로 기록하세요'); return errors; }
  const rec = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  let hash;
  try { hash = contentHash(root); } catch (e) { errors.push(e.message); return errors; }
  const rev = Number(r.version);
  if (rev < Number(rec.rev)) errors.push(`ASSET_REV ${rev} 가 기록된 ${rec.rev} 보다 낮습니다 (리비전은 되돌리지 않습니다)`);
  else if (rev === Number(rec.rev) && hash !== rec.hash) errors.push(`TV 화면 파일이 바뀌었는데 ASSET_REV(${rev})가 그대로입니다. node scripts/asset-rev.js bump 를 실행하세요 (안 하면 TV가 예전 파일로 재생)`);
  else if (rev > Number(rec.rev)) errors.push(`ASSET_REV ${rev} 가 기록(${rec.rev})과 다릅니다. 직접 숫자를 고치지 말고 node scripts/asset-rev.js bump 를 사용하세요`);
  return errors;
}

function bump(root = ROOT) {
  const r = currentRevs(root);
  const errs = check(root).filter(e => !e.includes('ASSET_REV('));
  if (errs.length && !(errs.length === 1 && errs[0].startsWith('scripts/asset-rev.json 없음'))) throw new Error(errs.join('\n'));
  const next = Number(r.version) + 1;
  const edit = (rel, fn) => { const p = path.join(root, rel); const t = fs.readFileSync(p, 'utf8'); const n = fn(t); if (n === t) throw new Error(`수정 실패: ${rel}`); fs.writeFileSync(p, n); };
  edit(REV_FILES.version, t => t.replace(/(CLINIC_SIGNAGE_ASSET_REV\s*=\s*)\d+/, `$1${next}`));
  edit(REV_FILES.sw, t => t.replace(/const ASSET_REV=\d+;/, `const ASSET_REV=${next};`).replace(/\(asset revision \d+\)/, `(asset revision ${next})`));
  edit(REV_FILES.html, t => t.replace(/([?&](?:amp;)?r=)\d+/g, `$1${next}`).replace(/data-asset-rev="\d+"/g, `data-asset-rev="${next}"`));
  const rec = { rev: next, hash: contentHash(root), files: shellFiles(root) };
  fs.writeFileSync(path.join(root, 'scripts', 'asset-rev.json'), JSON.stringify(rec, null, 2) + '\n');
  return rec;
}

module.exports = { check, bump, contentHash, shellFiles, currentRevs };

if (require.main === module) {
  const cmd = process.argv[2] || 'check';
  try {
    if (cmd === 'bump') { const rec = bump(); console.log(`ASSET_REV → ${rec.rev} (화면 파일 ${rec.files.length}개 기록)`); }
    else if (cmd === 'check') { const e = check(); if (e.length) { console.error(e.join('\n')); process.exit(1); } console.log('TV 화면 리비전 OK'); }
    else { console.error('usage: node scripts/asset-rev.js check|bump'); process.exit(2); }
  } catch (e) { console.error('실패:', e.message); process.exit(1); }
}
