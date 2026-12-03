#!/usr/bin/env node
'use strict';
/*
 * 자동 업데이트 매니페스트 생성 + 서명.
 *
 *   node build/make-update-manifest.js \
 *     --version 1.2.3 \
 *     --base-url https://github.com/<owner>/<repo>/releases/download/desktop-v1.2.3 \
 *     --win dist/ClinicSignageSetup-1.2.3.exe \
 *     --mac-arm64 dist/ClinicSignagePlayer-1.2.3-mac-arm64.zip \
 *     --mac-x64 dist/ClinicSignagePlayer-1.2.3-mac-x64.zip \
 *     --key /안전한/위치/clinic-signage-update-private.pem   (또는 환경변수 CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY 에 PEM 내용)
 *     [--key-id dasaft-2026-12] [--rollout 100] [--notes "변경 내용"] [--expires-days 60] [--out dist/manifest.json]
 *     [--sequence N]          배포 순번 (기본: 현재 Unix 초). 이전 배포보다 커야 PC가 받아들인다 (예전 매니페스트 재전송 방지)
 *     [--sites id,id]         이 병원들에만 배포 (병원 단위 단계적 배포)
 *     [--revoke 1.2.4,1.2.5]  배포 철회 버전 (받아 둔 PC도 설치하지 않음)
 *     [--halt]                전체 긴급 중지 (설치 대기 중인 PC도 취소)
 *     [--min-key-epoch N]     이 세대보다 낮은 서명 키 폐기 (키 교체 완료 후)
 *
 * 만든 manifest.json 을 웹 저장소의 desktop-update/manifest.json 으로 배포하면 설치된 플레이어가 확인한다.
 * 서명 후 앱에 들어 있는 공개키(src/update-keys.json)로 다시 검증해, 키가 맞지 않으면 실패한다.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { signManifest, verifyManifest, PRODUCT, normalizeKey } = require('../src/lib/update-manifest');

function args(argv) {
  const o = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    o[k] = v;
  }
  return o;
}
function fileEntry(file, baseUrl, explicitUrl) {
  const buf = fs.readFileSync(file);
  const name = path.basename(file);
  const url = explicitUrl || `${String(baseUrl).replace(/\/+$/, '')}/${encodeURIComponent(name)}`;
  return { url, size: buf.length, sha512: crypto.createHash('sha512').update(buf).digest('base64') };
}

function main() {
  const a = args(process.argv);
  const version = String(a.version || require('../package.json').version);
  if (!a['base-url'] && !(a['win-url'] || a['mac-arm64-url'] || a['mac-x64-url'])) throw new Error('--base-url 필요');
  const files = {};
  if (a.win) files['win32-x64'] = fileEntry(a.win, a['base-url'], a['win-url']);
  if (a['mac-arm64']) files['darwin-arm64'] = fileEntry(a['mac-arm64'], a['base-url'], a['mac-arm64-url']);
  if (a['mac-x64']) files['darwin-x64'] = fileEntry(a['mac-x64'], a['base-url'], a['mac-x64-url']);
  if (!Object.keys(files).length) throw new Error('설치파일을 하나 이상 지정하세요 (--win / --mac-arm64 / --mac-x64)');
  const pem = a.key ? fs.readFileSync(a.key, 'utf8') : process.env.CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY;
  if (!pem) throw new Error('서명 비밀키가 없습니다 (--key 또는 CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY)');
  const bundled = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src', 'update-keys.json'), 'utf8')).keys.map(normalizeKey);
  const keyId = String(a['key-id'] || bundled[0].id);
  const signingKey = bundled.find(k => k.id === keyId) || (a['trusted-keys'] ? JSON.parse(fs.readFileSync(a['trusted-keys'], 'utf8')).keys.map(normalizeKey).find(k => k.id === keyId) : null);
  if (!signingKey) throw new Error(`키 ${keyId} 가 src/update-keys.json(또는 --trusted-keys)에 없습니다`);
  const sequence = a.sequence !== undefined ? Number(a.sequence) : Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error('--sequence 는 0 이상의 정수');
  const payload = {
    product: PRODUCT,
    channel: 'stable',
    version,
    released_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + Number(a['expires-days'] || 365) * 86400000).toISOString(),
    rollout_percent: Number(a.rollout === undefined ? 100 : a.rollout),
    notes: String(a.notes || ''),
    release_sequence: sequence,
    key_epoch: signingKey.epoch,
    files
  };
  if (a.halt) payload.halt = true;
  if (a.revoke) payload.revoked_versions = String(a.revoke).split(',').map(x => x.trim()).filter(Boolean);
  if (a.sites) payload.site_allowlist = String(a.sites).split(',').map(x => x.trim()).filter(Boolean);
  if (a['min-key-epoch']) payload.min_key_epoch = Number(a['min-key-epoch']);
  if (a['trusted-keys']) {
    payload.trusted_keys = JSON.parse(fs.readFileSync(a['trusted-keys'], 'utf8')).keys;
    // 서명 키가 새 목록에 없으면 PC가 다음 매니페스트부터 검증할 수 없게 된다 → 서명 거부.
    const minEpoch = payload.min_key_epoch || 1;
    const kept = payload.trusted_keys.map(normalizeKey).filter(k => k.epoch >= minEpoch)
      .some(k => k.id === signingKey.id && k.public_key_pem === signingKey.public_key_pem);
    if (!kept) throw new Error(`--trusted-keys 목록에 서명 키 ${keyId}(epoch ${signingKey.epoch} 이상 유효)가 없습니다. 키 교체는 새 키를 추가한 목록을 먼저 배포한 뒤 진행하세요`);
  }
  const signed = signManifest(payload, pem, keyId);
  const text = JSON.stringify(signed, null, 2) + '\n';
  const verifyKeys = a['trusted-keys'] ? [...bundled, ...JSON.parse(fs.readFileSync(a['trusted-keys'], 'utf8')).keys.map(normalizeKey)] : bundled;
  verifyManifest(text, verifyKeys); // 앱 공개키로 검증 (키 불일치 방지)
  const out = a.out || path.join(__dirname, '..', 'dist', 'manifest.json');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text);
  console.log(`서명된 매니페스트: ${out}  (version ${version}, release_sequence ${sequence}, key ${keyId}/epoch ${signingKey.epoch}${payload.halt ? ', HALT' : ''})`);
  for (const [k, f] of Object.entries(files)) console.log(`  ${k}: ${f.size} bytes  ${f.url}`);
}
try { main(); } catch (e) { console.error('실패:', e.message); process.exit(1); }
