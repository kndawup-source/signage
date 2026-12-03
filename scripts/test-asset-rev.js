'use strict';
// TV 화면 리비전: 화면 파일 변경 + 리비전 그대로 → 실패, bump → 통과, 숫자 직접 수정·되돌리기 → 실패, 리비전만 바뀐 것은 내용 변경 아님
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const A = require('./asset-rev');

const ROOT = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-rev-'));
for (const rel of [...A.shellFiles(ROOT), 'player-sw.js', 'scripts/asset-rev.json']) {
  fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
  fs.copyFileSync(path.join(ROOT, rel), path.join(tmp, rel));
}
assert.deepEqual(A.check(tmp), [], '저장소 현재 상태는 통과해야 함');
const startRev = Number(A.currentRevs(tmp).version);

// 1) common.js(TV와 관리자 공용)만 고치고 리비전 그대로 → 실패
fs.appendFileSync(path.join(tmp, 'js/common.js'), '\n// changed\n');
assert.match(A.check(tmp).join('\n'), /ASSET_REV\(\d+\)가 그대로/);

// 2) bump → 세 파일 동시 수정 + 기록 → 통과
const rec = A.bump(tmp);
assert.equal(rec.rev, startRev + 1);
const r = A.currentRevs(tmp);
assert.equal(r.version, String(startRev + 1)); assert.equal(r.sw, r.version); assert.equal(r.data, r.version);
assert(r.urls.length && r.urls.every(x => x === r.version));
assert.match(fs.readFileSync(path.join(tmp, 'player-sw.js'), 'utf8'), new RegExp(`\\(asset revision ${startRev + 1}\\)`));
assert.deepEqual(A.check(tmp), []);

// 3) 숫자를 직접 올리면(기록 없이) 실패 — 기록과 실제가 어긋나는 것을 막는다
const sw = path.join(tmp, 'player-sw.js');
const html = path.join(tmp, 'player.html');
const ver = path.join(tmp, 'js/version.js');
const setRev = (n) => {
  fs.writeFileSync(sw, fs.readFileSync(sw, 'utf8').replace(/const ASSET_REV=\d+;/, `const ASSET_REV=${n};`));
  fs.writeFileSync(html, fs.readFileSync(html, 'utf8').replace(/([?&](?:amp;)?r=)\d+/g, `$1${n}`).replace(/data-asset-rev="\d+"/g, `data-asset-rev="${n}"`));
  fs.writeFileSync(ver, fs.readFileSync(ver, 'utf8').replace(/(CLINIC_SIGNAGE_ASSET_REV\s*=\s*)\d+/, `$1${n}`));
};
setRev(startRev + 5);
assert.match(A.check(tmp).join('\n'), /직접 숫자를 고치지 말고/);
// 4) 되돌리기도 실패
setRev(startRev);
assert.match(A.check(tmp).join('\n'), /되돌리지 않습니다/);
// 5) 일부 파일만 다른 리비전 → 불일치
setRev(startRev + 1);
fs.writeFileSync(sw, fs.readFileSync(sw, 'utf8').replace(/const ASSET_REV=\d+;/, 'const ASSET_REV=99;'));
assert.match(A.check(tmp).join('\n'), /asset revision mismatch/);
console.log('asset revision: change detection, bump, manual edit and rollback guards passed');
