#!/usr/bin/env node
'use strict';
/*
 * 배포 단계 조정 (desktop-promote.yml). 설치파일을 다시 빌드하지 않고, 게시된 매니페스트를 검증한 뒤
 * 배포 비율·병원 목록·긴급 중지·버전 철회·만료만 바꿔 같은 서명 키로 다시 서명한다.
 *
 *   node desktop-player/build/promote-manifest.js --current current.json --out next.json \
 *     [--rollout 0~100|keep] [--sites keep|all|id,id] [--halt keep|on|off] [--revoke keep|none|1.2.9,..] [--expires-days 365]
 * 비밀키: 환경변수 CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY (PEM)
 */
const fs = require('node:fs');
const path = require('node:path');
const { normalizeKey } = require('../src/lib/update-manifest');
const { promote } = require('./release-tools');

const a = {};
for (let i = 2; i < process.argv.length; i += 2) a[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
try {
  if (!a.current || !a.out) throw new Error('--current 와 --out 필요');
  const pem = process.env.CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY;
  if (!pem) throw new Error('CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY 없음');
  const keys = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'update-keys.json'), 'utf8')).keys.map(normalizeKey);
  const currentText = fs.readFileSync(a.current, 'utf8');
  const keyId = a['key-id'] || JSON.parse(currentText).key_id;
  const r = promote({ currentText, keys, privateKeyPem: pem, keyId,
    changes: { rollout: a.rollout, sites: a.sites, halt: a.halt, revoke: a.revoke, expiresDays: a['expires-days'] } });
  fs.writeFileSync(a.out, r.text);
  console.log(`v${r.payload.version} release_sequence ${r.payload.release_sequence}: ${r.summary.join(', ')}`);
} catch (e) { console.error('배포 단계 조정 실패:', e.message); process.exit(1); }
