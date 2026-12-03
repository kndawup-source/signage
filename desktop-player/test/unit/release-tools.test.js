'use strict';
// 게시 검사(release-guard)와 배포 단계 조정(promote): 같은 버전 재게시 금지, 태그 불일치 금지, 설치파일 정보 불변, 순번 증가
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const M = require('../../src/lib/update-manifest');
const { guard, promote } = require('../../build/release-tools');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' });
const KEYS = [M.normalizeKey({ id: 'k1', epoch: 1, public_key_pem: publicKey.export({ type: 'spki', format: 'pem' }).toString() })];
const other = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
const FILE = { url: 'https://dl.example.com/desktop/1.2.10/ClinicSignageSetup-1.2.10.exe', size: 77101000, sha512: crypto.createHash('sha512').update('x').digest('base64') };
const NOW = Date.parse('2026-12-03T00:00:00Z');

function published(over = {}) {
  return JSON.stringify(M.signManifest({ product: M.PRODUCT, channel: 'stable', version: '1.2.10', rollout_percent: 0, release_sequence: 1764720000, key_epoch: 1,
    expires_at: new Date(NOW + 365 * 86400000).toISOString(), files: { 'win32-x64': FILE }, ...over }, PRIV, 'k1'));
}

test('guard: 첫 게시 허용, 게시된 버전보다 같거나 낮으면 거부, 태그·버전 불일치 거부', () => {
  assert.equal(guard({ version: '1.2.10', tag: 'desktop-v1.2.10', publishedText: null, keys: KEYS, now: NOW }).previousVersion, null);
  assert.throws(() => guard({ version: '1.2.10', tag: 'desktop-v1.2.10', publishedText: published(), keys: KEYS, now: NOW }), /높은 버전만/);
  assert.throws(() => guard({ version: '1.2.9', tag: 'desktop-v1.2.9', publishedText: published(), keys: KEYS, now: NOW }), /높은 버전만/);
  const ok = guard({ version: '1.2.11', tag: 'desktop-v1.2.11', publishedText: published(), keys: KEYS, now: NOW });
  assert.equal(ok.previousVersion, '1.2.10');
  assert(ok.sequence > 1764720000);
  assert.throws(() => guard({ version: '1.2.11', tag: 'desktop-v1.3.0', publishedText: null, keys: KEYS, now: NOW }), /태그/);
  // 위조된 게시 매니페스트로 검사를 우회할 수 없음
  const forged = JSON.stringify(M.signManifest(JSON.parse(Buffer.from(JSON.parse(published()).payload, 'base64')), other, 'k1'));
  assert.throws(() => guard({ version: '1.2.11', tag: 'desktop-v1.2.11', publishedText: forged, keys: KEYS, now: NOW }), /signature/);
});

test('promote: 설치파일(주소·크기·해시)과 버전은 그대로, 비율·병원·중지·철회만 변경하고 순번 증가', () => {
  const site = '11111111-1111-4111-8111-111111111111';
  const r = promote({ currentText: published(), keys: KEYS, privateKeyPem: PRIV, keyId: 'k1', changes: { rollout: '25', sites: site }, now: NOW + 1000 });
  assert.equal(r.payload.version, '1.2.10');
  assert.deepEqual(r.payload.files, { 'win32-x64': FILE });
  assert.equal(r.payload.rollout_percent, 25);
  assert.deepEqual(r.payload.site_allowlist, [site]);
  assert(r.payload.release_sequence > 1764720000);
  // PC 쪽 검증: 이전 순번을 본 PC도 받아들인다
  assert.equal(M.verifyManifest(r.text, KEYS, { now: NOW, minSequence: 1764720000 }).rollout_percent, 25);

  const r2 = promote({ currentText: r.text, keys: KEYS, privateKeyPem: PRIV, keyId: 'k1', changes: { rollout: '100', sites: 'all', halt: 'on', revoke: '1.2.9' }, now: NOW + 2000 });
  assert.equal(r2.payload.site_allowlist, undefined);
  assert.equal(r2.payload.halt, true);
  assert.deepEqual(r2.payload.revoked_versions, ['1.2.9']);
  assert(r2.payload.release_sequence > r.payload.release_sequence);
  const r3 = promote({ currentText: r2.text, keys: KEYS, privateKeyPem: PRIV, keyId: 'k1', changes: { halt: 'off', revoke: 'none' }, now: NOW + 3000 });
  assert.equal(r3.payload.halt, undefined);
  assert.equal(r3.payload.revoked_versions, undefined);
  assert.equal(r3.payload.rollout_percent, 100, '지정하지 않은 항목은 유지');
});

test('promote: 잘못된 입력·게시 전·다른 키·키 목록 변경 시도는 거부', () => {
  assert.throws(() => promote({ currentText: published(), keys: KEYS, privateKeyPem: PRIV, keyId: 'k1', changes: { rollout: '150' }, now: NOW }), /0~100/);
  assert.throws(() => promote({ currentText: published(), keys: KEYS, privateKeyPem: PRIV, keyId: 'k1', changes: { sites: 'not-a-site' }, now: NOW }), /병원 ID/);
  assert.throws(() => promote({ currentText: published(), keys: KEYS, privateKeyPem: PRIV, keyId: 'k1', changes: { halt: 'yes' }, now: NOW }), /halt/);
  assert.throws(() => promote({ currentText: '', keys: KEYS, privateKeyPem: PRIV, keyId: 'k1', now: NOW }), /게시된 매니페스트가 없습니다/);
  assert.throws(() => promote({ currentText: published(), keys: KEYS, privateKeyPem: other, keyId: 'k1', now: NOW }), /signature/);
  const withKeys = published({ trusted_keys: [{ id: 'k1', epoch: 1, public_key_pem: KEYS[0].public_key_pem }] });
  const r = promote({ currentText: withKeys, keys: KEYS, privateKeyPem: PRIV, keyId: 'k1', changes: { rollout: '10' }, now: NOW });
  assert.equal(r.payload.trusted_keys, undefined, '키 목록은 promote 로 다시 내보내지 않음');
});
