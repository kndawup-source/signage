'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const pkg=require('../desktop-player/package.json'),lock=require('../desktop-player/package-lock.json');
assert.equal(pkg.version,lock.version);assert.equal(pkg.version,lock.packages[''].version);
assert(fs.existsSync(path.join(root,'desktop-player',pkg.main)));
assert(fs.readFileSync(path.join(root,'desktop-player/build/installer.nsi'),'utf8').includes('!define VERSION "'+pkg.version+'"'));
assert(fs.readFileSync(path.join(root,'desktop-player/src/main.js'),'utf8').includes(`Clinic Signage Player ${pkg.version} `),'main.js header version must match package.json');
for(const name of ['src','build','package.json','package-lock.json'])assert(!fs.existsSync(path.join(root,name)),`Remove legacy root desktop source: ${name}`);
// 설치파일 빌드·게시는 desktop-player.yml 하나, 배포 단계 조정은 desktop-promote.yml 하나.
assert(!fs.existsSync(path.join(root,'.github/workflows/windows-installer.yml')),'Remove duplicate installer workflow: windows-installer.yml');
const release=fs.readFileSync(path.join(root,'.github/workflows/desktop-player.yml'),'utf8');
assert(release.includes('working-directory: desktop-player'));
assert(release.includes('needs: [test, build-windows, build-macos]')&&release.includes("needs.test.result == 'success' && needs.build-windows.result == 'success'"),'publish must wait for all tests and a successful Windows build');
// Inspect the actual publish job condition, not an incidental substring/comment.
const publishJob=release.match(/^  publish:\s*\n([\s\S]*?)(?=^  [\w-]+:\s*$|(?![\s\S]))/m);
assert(publishJob,'publish job missing');
const condition=publishJob[1].match(/^    if:\s*(.+)$/m);
assert(condition,'publish condition missing');
const expected="always() && (startsWith(github.ref, 'refs/tags/desktop-v') || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && inputs.publish_update == true)) && needs.test.result == 'success' && needs.build-windows.result == 'success'";
const normalizeCondition=s=>s.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').replace(/\s+/g,'');
assert.equal(normalizeCondition(condition[1]),normalizeCondition(expected),'publish only from desktop-v tags or explicitly requested main workflow; upload desktop-player.yml and check-desktop-source.js together');
assert(release.includes('default: false') && release.includes('test "$GITHUB_SHA" = "$(git rev-parse origin/main)"'),'manual publish requires explicit opt-in and latest main');
assert(release.includes("github.event_name == 'workflow_dispatch' && '0' || vars.DESKTOP_INITIAL_ROLLOUT"),'manual publish must start at zero rollout');
assert(release.includes('node desktop-player/build/release-guard.js'),'publish must refuse an already published or lower version');
const promote=fs.readFileSync(path.join(root,'.github/workflows/desktop-promote.yml'),'utf8');
assert(promote.includes('node desktop-player/build/promote-manifest.js'),'promote must re-sign existing files without rebuilding');
assert(!/npm run dist|electron-builder/.test(promote),'promote must never rebuild installers');
console.log(`Canonical desktop source ${pkg.version} verified`);
