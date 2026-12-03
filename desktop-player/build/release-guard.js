#!/usr/bin/env node
'use strict';
/*
 * 새 버전 게시 전 검사 (desktop-player.yml publish 단계).
 *   node desktop-player/build/release-guard.js --tag desktop-v1.2.10 [--current 게시된_manifest.json]
 * 통과하면 다음 release_sequence 를 출력한다. 게시된 버전보다 같거나 낮으면 실패.
 */
const fs = require('node:fs');
const path = require('node:path');
const { normalizeKey } = require('../src/lib/update-manifest');
const { guard } = require('./release-tools');

const a = {};
for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
try {
  const version = require('../package.json').version;
  const keys = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'update-keys.json'), 'utf8')).keys.map(normalizeKey);
  const publishedText = a.current && fs.existsSync(a.current) && fs.statSync(a.current).size > 0 ? fs.readFileSync(a.current, 'utf8') : null;
  const r = guard({ version, tag: a.tag, publishedText, keys });
  console.error(`게시 가능: ${r.previousVersion || '(첫 게시)'} → ${version}, release_sequence ${r.sequence}`);
  process.stdout.write(String(r.sequence));
} catch (e) { console.error('게시 중단:', e.message); process.exit(1); }
