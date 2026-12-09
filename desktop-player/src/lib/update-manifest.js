'use strict';
// 업데이트 매니페스트 서명/검증 (Ed25519).
// 서명된 파일 형식:
//   { "format": "clinic-signage-update/v1", "key_id": "...", "payload": "<base64(JSON)>", "signature": "<base64>" }
// payload 바이트 자체에 서명하므로 JSON 정렬/공백 차이로 검증이 흔들리지 않는다.
// 비밀키를 가진 사람만 배포할 수 있고(배포 권한), 각 설치파일은 payload 안의 sha512/size로 검증한다(무결성).
// 1.2.3 추가
//  - release_sequence: 배포할 때마다 1씩 올리는 정수. PC는 받은 최고 값을 기억하고 더 낮은 매니페스트(예전 서명본 재전송)를 거부
//  - key_epoch: 서명 키 세대. 키 목록의 epoch 와 일치해야 하고, min_key_epoch 로 예전 키를 폐기할 수 있다
//  - halt: 전체 긴급 중지, revoked_versions: 배포 철회 버전, site_allowlist: 이 병원들만 설치(단계적 배포)
const crypto = require('node:crypto');

const FORMAT = 'clinic-signage-update/v1';
const PRODUCT = 'clinic-signage-player';
const PLATFORM_KEYS = ['win32-x64', 'darwin-arm64', 'darwin-x64'];

function parseVersion(v) {
  const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,6})$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) throw new Error(`invalid_version:${!x ? a : b}`);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

function signManifest(payloadObject, privateKeyPem, keyId) {
  const payload = Buffer.from(JSON.stringify(payloadObject, null, 2), 'utf8');
  const signature = crypto.sign(null, payload, crypto.createPrivateKey(privateKeyPem));
  return { format: FORMAT, key_id: String(keyId), payload: payload.toString('base64'), signature: signature.toString('base64') };
}

function validatePayload(p) {
  if (!p || typeof p !== 'object') throw new Error('manifest_payload_invalid');
  if (p.product !== PRODUCT) throw new Error('manifest_product_mismatch');
  if (!parseVersion(p.version)) throw new Error('manifest_version_invalid');
  if (typeof p.expires_at !== 'string' || !(Date.parse(p.expires_at) > 0)) throw new Error('manifest_expiry_invalid');
  const rp = p.rollout_percent === undefined ? 100 : Number(p.rollout_percent);
  if (!(rp >= 0 && rp <= 100)) throw new Error('manifest_rollout_invalid');
  if (!p.files || typeof p.files !== 'object') throw new Error('manifest_files_missing');
  for (const [k, f] of Object.entries(p.files)) {
    if (!PLATFORM_KEYS.includes(k)) throw new Error(`manifest_platform_unknown:${k}`);
    let u;
    try { u = new URL(f.url); } catch (_) { throw new Error(`manifest_url_invalid:${k}`); }
    if (u.protocol !== 'https:' || u.username || u.password) throw new Error(`manifest_url_not_https:${k}`);
    if (!(Number.isSafeInteger(f.size) && f.size > 1024 && f.size < 2 * 1024 * 1024 * 1024)) throw new Error(`manifest_size_invalid:${k}`);
    if (!/^[A-Za-z0-9+/]{86}==$/.test(String(f.sha512 || ''))) throw new Error(`manifest_sha512_invalid:${k}`);
  }
  if (!(Number.isSafeInteger(p.release_sequence) && p.release_sequence >= 0)) throw new Error('manifest_sequence_invalid');
  if (!(Number.isSafeInteger(p.key_epoch) && p.key_epoch >= 1)) throw new Error('manifest_key_epoch_invalid');
  if (p.min_key_epoch !== undefined && !(Number.isSafeInteger(p.min_key_epoch) && p.min_key_epoch >= 1)) throw new Error('manifest_min_key_epoch_invalid');
  if (p.halt !== undefined && typeof p.halt !== 'boolean') throw new Error('manifest_halt_invalid');
  if (p.revoked_versions !== undefined && (!Array.isArray(p.revoked_versions) || p.revoked_versions.some(v => !parseVersion(v)))) throw new Error('manifest_revoked_invalid');
  if (p.site_allowlist !== undefined && (!Array.isArray(p.site_allowlist) || p.site_allowlist.some(v => !/^[0-9a-f-]{36}$/i.test(String(v))))) throw new Error('manifest_site_allowlist_invalid');
  if (p.trusted_keys !== undefined) {
    if (!Array.isArray(p.trusted_keys) || !p.trusted_keys.length) throw new Error('manifest_trusted_keys_invalid');
    for (const k of p.trusted_keys) normalizeKey(k);
  }
  return p;
}

function normalizeKey(k) {
  if (!k || typeof k !== 'object' || !/^[A-Za-z0-9._-]{1,64}$/.test(String(k.id || ''))) throw new Error('trusted_key_invalid');
  const key = crypto.createPublicKey(String(k.public_key_pem || ''));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('trusted_key_not_ed25519');
  const epoch = k.epoch === undefined ? 1 : Number(k.epoch);
  if (!(Number.isSafeInteger(epoch) && epoch >= 1)) throw new Error('trusted_key_epoch_invalid');
  return { id: String(k.id), epoch, public_key_pem: key.export({ type: 'spki', format: 'pem' }).toString() };
}

// Manual recovery installs a strictly newer trust generation. Never merge retired keys
// back into an authoritative signed key list at the same or newer generation.
function selectTrustedKeys(bundled, saved, bundledFloor = 1, persistedFloor = 1, savedRootEpoch = 0) {
  const b = (bundled || []).map(normalizeKey);
  const floor = Math.max(bundledFloor, persistedFloor, 1);
  // Legacy lists carry no proof that a recovery-generation key authorized them.
  // Do not let them override a new manually-installed trust root.
  let chosen = b;
  if (savedRootEpoch >= bundledFloor && Array.isArray(saved) && saved.length) {
    try { chosen = saved.map(normalizeKey); } catch (_) { chosen = b; }
  }
  return chosen.filter(k => k.epoch >= floor);
}

/**
 * @param text  서버에서 받은 서명된 매니페스트 텍스트
 * @param keys  신뢰하는 공개키 목록 [{id, public_key_pem}]
 * @returns payload 객체 (검증 실패 시 throw)
 */
function verifyManifest(text, keys, { now = Date.now(), minSequence = 0, minKeyEpoch = 1 } = {}) {
  if (typeof text !== 'string' || text.length > 256 * 1024) throw new Error('manifest_too_large');
  let doc;
  try { doc = JSON.parse(text); } catch (_) { throw new Error('manifest_json_invalid'); }
  if (!doc || doc.format !== FORMAT) throw new Error('manifest_format_invalid');
  const key = (keys || []).find(k => k.id === doc.key_id);
  if (!key) throw new Error('manifest_key_unknown');
  const keyEpoch = key.epoch === undefined ? 1 : Number(key.epoch);
  if (keyEpoch < minKeyEpoch) throw new Error('manifest_key_retired');
  const payload = Buffer.from(String(doc.payload || ''), 'base64');
  const signature = Buffer.from(String(doc.signature || ''), 'base64');
  if (!payload.length || signature.length !== 64) throw new Error('manifest_signature_invalid');
  const ok = crypto.verify(null, payload, crypto.createPublicKey(key.public_key_pem), signature);
  if (!ok) throw new Error('manifest_signature_invalid');
  let p;
  try { p = JSON.parse(payload.toString('utf8')); } catch (_) { throw new Error('manifest_payload_invalid'); }
  validatePayload(p);
  if (p.key_epoch !== undefined && p.key_epoch !== keyEpoch) throw new Error('manifest_key_epoch_mismatch');
  const seq = p.release_sequence === undefined ? 0 : p.release_sequence;
  if (seq < minSequence) throw new Error('manifest_replay');
  if (p.expires_at && Date.parse(p.expires_at) < now) throw new Error('manifest_expired');
  return p;
}

/** 단말별로 고정된 0~99 값 (단계적 배포용) */
function rolloutBucket(deviceId, version) {
  const h = crypto.createHash('sha256').update(`${deviceId}|${version}`).digest();
  return h.readUInt32BE(0) % 100;
}

function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

module.exports = { FORMAT, PRODUCT, PLATFORM_KEYS, parseVersion, compareVersions, signManifest, verifyManifest, validatePayload, normalizeKey, selectTrustedKeys, rolloutBucket, platformKey };
