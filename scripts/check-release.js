#!/usr/bin/env node
'use strict';
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const version=JSON.parse(fs.readFileSync(path.join(root,'player-release.json'),'utf8')).version;
const errors=[];
// Admin uses a generated layered foundation so the shared TV/login CSS stays intact.
const crypto=require('node:crypto');
const sharedCss=fs.readFileSync(path.join(root,'css/app.css'));
const foundationPath=path.join(root,'css/admin-foundation.css');
const foundation=fs.existsSync(foundationPath)?fs.readFileSync(foundationPath,'utf8'):'';
const sourceHash=crypto.createHash('sha256').update(sharedCss).digest('hex');
if(!foundation.includes('Source SHA256: '+sourceHash+' */'))errors.push('Admin foundation missing or stale; run node scripts/build-admin-foundation.js');
if(!foundation.includes('@layer signage-base, signage-legacy, signage-admin;'))errors.push('Admin cascade layer order missing');
const adminCss=fs.readFileSync(path.join(root,'css/admin-console.css'),'utf8').replace(/\/\*[\s\S]*?\*\//g,'');
if(/!\s*important\b/i.test(adminCss))errors.push('Admin design must use cascade layers instead of !important');
if(!adminCss.includes('@layer signage-admin'))errors.push('Admin design layer missing');
for(const file of ['admin.html','hospital.html']){
 const html=fs.readFileSync(path.join(root,file),'utf8');
 if(!html.includes('/css/admin-foundation.css?v=')||html.includes('/css/app.css?v='))errors.push(file+': admin must use layered foundation only');
 if(/<style\b/i.test(html))errors.push(file+': inline style block bypasses cascade layers');
 if(html.indexOf('/css/admin-console.css?v=')<html.indexOf('/css/admin-foundation.css?v='))errors.push(file+': admin layer load order incorrect');
}
for(const file of ['index.html','player.html']){
 const html=fs.readFileSync(path.join(root,file),'utf8');
 if(!html.includes('/css/app.css?v=')||html.includes('/css/admin-foundation.css?v='))errors.push(file+': legacy player/login CSS must remain isolated');
}

for(const file of ['player.html','hospital.html','admin.html','index.html']){
 const txt=fs.readFileSync(path.join(root,file),'utf8');
 // Check every local HTML script and stylesheet reference, including cache-busting URLs.
 for(const match of txt.matchAll(/<(script|link)\b[^>]*>/gi)){
   const tag=match[0], isScript=match[1].toLowerCase()==='script';
   if(!isScript&&!/\brel\s*=\s*["']stylesheet["']/i.test(tag))continue;
   const attr=tag.match(isScript?/\bsrc\s*=\s*["']([^"']+)["']/i:/\bhref\s*=\s*["']([^"']+)["']/i);
   if(!attr||/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(attr[1]))continue;
   const relative=attr[1].split(/[?#]/)[0].replace(/^\/+/, '');
   if(!relative||!fs.existsSync(path.join(root,relative))||!fs.statSync(path.join(root,relative)).isFile())errors.push(`${file}: missing local asset ${relative}`);
 }
 const versions=[...txt.matchAll(/v=(\d+\.\d+\.\d+(?:-layout\d+)?)/g)].map(m=>m[1]);
 if(!versions.length||versions.some(x=>x!==version))errors.push(`${file}: ${versions.join(', ')||'missing'}`);
 const dataset=[...txt.matchAll(/data-(?:player-)?version="([^"]+)"/g)].map(m=>m[1]);
 if(dataset.some(x=>x!==version))errors.push(`${file} dataset: ${dataset.join(', ')}`);
}
for(const file of ['js/version.js','player-sw.js']){
 const txt=fs.readFileSync(path.join(root,file),'utf8');
 if(!txt.includes(version))errors.push(`${file}: missing ${version}`);
}
const ignorePath=path.join(root,'.vercelignore');
if(!fs.existsSync(ignorePath)){
  errors.push('.vercelignore missing');
} else {
  const rules=fs.readFileSync(ignorePath,'utf8').split(/\r?\n/).map(x=>x.trim())
    .filter(x=>x && !x.startsWith('#'));
  for(const p of ['supabase/','sql/','server/','scripts/','floorplans_source/','floorplans_clean/','floorplans_svg/','floorzones/','desktop-player/','api/_private/floorplans/','*.md','*.txt']){
    if(!rules.includes(p))errors.push(`not ignored: ${p}`);
  }
  // Critical: serverless functions still need their private assets at build time.
  if(rules.includes('api/')||rules.includes('api/_private/')) errors.push('api private server resources excluded');
}

for(const f of ['.gitignore','js/site-catalog.js','supabase/v2.36.0-site-catalog.sql','scripts/test-site-catalog.js','scripts/test-site-catalog-db.sql','supabase/v2.36.1-video-delete-impact.sql','supabase/v2.36.6-layout-stability.sql','scripts/test-layout-stability.js','supabase/v2.36.7-security-stability.sql','scripts/test-security-stability.js','supabase/v2.36.8-auth-stability.sql','scripts/test-auth-stability.js','scripts/check-legacy-floorplans.sql','supabase/v2.36.9-video-delete-scoped.sql','scripts/test-video-delete-scoped.js','scripts/test-video-delete-db.sql']){if(!fs.existsSync(path.join(root,f)))errors.push('Missing required release file: '+f);}
// Supabase JS: self-hosted copy must match the SRI hash used by js/boot.js (and the CDN fallback path allowed by CSP).
{
 const vendor=path.join(root,'vendor/supabase-js-2.118.0.umd.js');
 const boot=fs.readFileSync(path.join(root,'js/boot.js'),'utf8');
 const sri=(/supabaseIntegrity = '(sha384-[A-Za-z0-9+/=]+)'/.exec(boot)||[])[1];
 if(!fs.existsSync(vendor))errors.push('vendor Supabase JS missing');
 else if(!sri)errors.push('boot.js SRI hash missing');
 else{const h='sha384-'+crypto.createHash('sha384').update(fs.readFileSync(vendor)).digest('base64');if(h!==sri)errors.push(`boot.js SRI ${sri} != vendor ${h}`);}
 const csp=JSON.stringify(JSON.parse(fs.readFileSync(path.join(root,'vercel.json'),'utf8')));
 if(!csp.includes('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/'))errors.push('CSP must keep the pinned Supabase CDN path for cached TV players');
 if(/script-src[^;]*https:\/\/cdn\.jsdelivr\.net[ ;]/.test(csp))errors.push('CSP allows the whole jsDelivr CDN');
}
// TV 화면 리소스 리비전: 웹 버전 표기와 분리. version.js · player.html · player-sw.js 가 같은 값이어야 한다.
{
 const vjs=fs.readFileSync(path.join(root,'js/version.js'),'utf8'),ph=fs.readFileSync(path.join(root,'player.html'),'utf8'),sw=fs.readFileSync(path.join(root,'player-sw.js'),'utf8');
 const rv=(/CLINIC_SIGNAGE_ASSET_REV\s*=\s*(\d+)/.exec(vjs)||[])[1],rs=(/const ASSET_REV=(\d+);/.exec(sw)||[])[1],rd=(/data-asset-rev="(\d+)"/.exec(ph)||[])[1];
 const rq=[...ph.matchAll(/[?&](?:amp;)?r=(\d+)/g)].map(m=>m[1]);
 if(!rv||rv!==rs||rv!==rd||!rq.length||rq.some(x=>x!==rv))errors.push(`asset revision mismatch: version.js=${rv} sw=${rs} data=${rd} urls=${rq.join(',')}`);
 if(!sw.includes("'/vendor/supabase-js-2.118.0.umd.js'"))errors.push('player-sw.js must cache vendored Supabase JS for offline playback');
 if(/catch\(_\)\{\}\}\s*\n?\s*await self\.skipWaiting/.test(sw)&&/for\(const url of \[\.\.\.SHELL/.test(sw))errors.push('player-sw.js must not ignore shell download failures');
}
for(const f of ['supabase/v2.36.9-desktop-player-1.2.2.sql','supabase/v2.36.9-desktop-player-1.2.3.sql','supabase/v2.36.9-desktop-player-1.2.4.sql','supabase/v2.36.9-desktop-player-1.2.7.sql','desktop-player/src/update-keys.json','.github/workflows/windows-installer.yml']){if(!fs.existsSync(path.join(root,f)))errors.push('Missing required release file: '+f);}
// Validate the exact ordered migration tail in one preflight, before running individual tests.
{
 const names=['schema.sql','v2.36.9-video-delete-scoped.sql','v2.36.9-desktop-player-1.2.2.sql','v2.36.9-desktop-player-1.2.3.sql','v2.36.9-desktop-player-1.2.4.sql','v2.36.9-desktop-player-1.2.7.sql','v2.36.9-audio-control.sql','v2.36.9-stability-1.2.9.sql'];
 const paths=names.map(n=>path.join(root,'supabase',n));
 const missing=paths.filter(p=>!fs.existsSync(p));
 for(const p of missing)errors.push('Missing schema-chain file: '+path.relative(root,p));
 if(!missing.length){
   const [schema,...migrations]=paths.map(p=>fs.readFileSync(p,'utf8'));
   if(!schema.endsWith(migrations.join('')))errors.push('Schema migration tail mismatch: restore schema.sql and the complete ordered v2.36.9 migration set from the same release');
 }
}
if(errors.length){console.error('Deployment consistency FAILED:\n'+errors.join('\n'));process.exit(1);}
console.log(`Deployment consistency OK: ${version}`);
