'use strict';
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..');
const pkg=require('../desktop-player/package.json'),lock=require('../desktop-player/package-lock.json');
assert.equal(pkg.version,lock.version);assert.equal(pkg.version,lock.packages[''].version);
assert(fs.existsSync(path.join(root,'desktop-player',pkg.main)));
assert(fs.readFileSync(path.join(root,'desktop-player/build/installer.nsi'),'utf8').includes('!define VERSION "'+pkg.version+'"')); 
for(const name of ['src','build','package.json','package-lock.json'])assert(!fs.existsSync(path.join(root,name)),`Remove legacy root desktop source: ${name}`);
for(const name of ['windows-installer.yml','desktop-player.yml']){const text=fs.readFileSync(path.join(root,'.github/workflows',name),'utf8');assert(text.includes('working-directory: desktop-player'));}
console.log(`Canonical desktop source ${pkg.version} verified`);
