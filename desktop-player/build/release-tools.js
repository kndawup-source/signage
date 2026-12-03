'use strict';
// 설치파일 게시·배포 단계 조정 공통 로직 (GitHub Actions 에서 실행, 단위 테스트 대상).
//  - guard  : 새 버전 게시 전 검사. 게시된 매니페스트보다 높은 버전만, 태그와 package.json 버전 일치.
//  - promote: 이미 게시된 설치파일(해시·크기·주소)은 그대로 두고 배포 비율·병원·중지·철회·만료만 바꿔 다시 서명.
//             설치파일을 다시 빌드하면 같은 버전 번호에 다른 프로그램이 섞이므로, 배포 단계 조정은 반드시 이 경로를 쓴다.
const { signManifest, verifyManifest, compareVersions, parseVersion } = require('../src/lib/update-manifest');

const SITE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 게시된 매니페스트(있으면)를 서명 검증해서 payload 반환. 만료돼도 내용 확인은 한다. */
function readPublished(text, keys) {
  if (!text) return null;
  return verifyManifest(text, keys, { now: 0, minSequence: 0, minKeyEpoch: 1 });
}

function nextSequence(prev, now = Date.now()) {
  const last = prev ? Number(prev.release_sequence || 0) : 0;
  if (!Number.isSafeInteger(last) || last < 0 || last >= Number.MAX_SAFE_INTEGER) throw new Error('invalid prior release_sequence');
  return Math.max(Math.floor(now / 1000), last + 1);
}

/**
 * @returns {{ sequence:number, previousVersion:string|null }}
 */
function guard({ version, tag, publishedText, keys, now = Date.now() }) {
  if (!parseVersion(version)) throw new Error(`package.json 버전 형식 오류: ${version}`);
  if (tag !== undefined && tag !== `desktop-v${version}`) throw new Error(`태그 ${tag} 와 package.json 버전 ${version} 이 다릅니다 (desktop-v${version} 이어야 함)`);
  const prev = readPublished(publishedText, keys);
  if (prev && compareVersions(version, prev.version) <= 0) {
    throw new Error(`이미 게시된 버전 ${prev.version} 보다 높은 버전만 게시할 수 있습니다 (현재 ${version}). 같은 버전을 다시 빌드하면 PC마다 다른 프로그램이 됩니다. 배포 비율 조정은 desktop-promote 를 사용하세요`);
  }
  return { sequence: nextSequence(prev, now), previousVersion: prev ? prev.version : null };
}

function parseSites(v) {
  const list = String(v).split(',').map(s => s.trim()).filter(Boolean);
  for (const s of list) if (!SITE_RE.test(s)) throw new Error(`병원 ID 형식 오류: ${s}`);
  return list;
}

/**
 * changes: { rollout?: number|string, sites?: 'keep'|'all'|'id,id', halt?: 'keep'|'on'|'off', revoke?: 'keep'|'none'|'1.2.3,1.2.4', expiresDays?: number }
 * @returns {{ text:string, payload:object, summary:string[] }}
 */
function promote({ currentText, keys, privateKeyPem, keyId, changes = {}, now = Date.now() }) {
  const cur = readPublished(currentText, keys);
  if (!cur) throw new Error('게시된 매니페스트가 없습니다. 먼저 desktop-player 태그 배포로 새 버전을 게시하세요');
  const signer = keys.find(k => k.id === keyId);
  if (!signer) throw new Error(`서명 키 ${keyId} 가 앱 공개키 목록에 없습니다`);
  const next = { ...cur, files: cur.files };   // files 는 절대 바꾸지 않는다 (같은 버전 = 같은 설치파일)
  const summary = [];
  if (changes.rollout !== undefined && changes.rollout !== '' && changes.rollout !== 'keep') {
    const r = Number(changes.rollout);
    if (!Number.isInteger(r) || r < 0 || r > 100) throw new Error('배포 비율은 0~100 정수');
    next.rollout_percent = r; summary.push(`rollout ${cur.rollout_percent ?? 100} → ${r}`);
  }
  const sites = changes.sites === undefined || changes.sites === '' ? 'keep' : String(changes.sites);
  if (sites === 'all') { delete next.site_allowlist; summary.push('site_allowlist 해제(전체 병원)'); }
  else if (sites !== 'keep') { next.site_allowlist = parseSites(sites); summary.push(`site_allowlist ${next.site_allowlist.length}곳`); }
  const halt = changes.halt || 'keep';
  if (halt === 'on') { next.halt = true; summary.push('HALT'); }
  else if (halt === 'off') { delete next.halt; summary.push('halt 해제'); }
  else if (halt !== 'keep') throw new Error('halt 는 keep/on/off');
  const revoke = changes.revoke === undefined || changes.revoke === '' ? 'keep' : String(changes.revoke);
  if (revoke === 'none') { delete next.revoked_versions; summary.push('철회 목록 비움'); }
  else if (revoke !== 'keep') {
    const list = revoke.split(',').map(s => s.trim()).filter(Boolean);
    for (const v of list) if (!parseVersion(v)) throw new Error(`철회 버전 형식 오류: ${v}`);
    next.revoked_versions = list; summary.push(`철회 ${list.join(',')}`);
  }
  const days = changes.expiresDays === undefined || changes.expiresDays === '' ? 365 : Number(changes.expiresDays);
  if (!(Number.isInteger(days) && days >= 7 && days <= 730)) throw new Error('만료 일수는 7~730');
  next.expires_at = new Date(now + days * 86400000).toISOString();
  next.release_sequence = nextSequence(cur, now);
  next.key_epoch = signer.epoch;
  next.promoted_at = new Date(now).toISOString();
  delete next.trusted_keys;   // 키 교체는 make-update-manifest --trusted-keys 로만 (서명 키 포함 검사 거침)
  const text = JSON.stringify(signManifest(next, privateKeyPem, keyId), null, 2) + '\n';
  const payload = verifyManifest(text, keys, { now, minSequence: cur.release_sequence });
  if (JSON.stringify(payload.files) !== JSON.stringify(cur.files) || payload.version !== cur.version) throw new Error('promote 가 설치파일 정보를 바꿨습니다 (내부 오류)');
  return { text, payload, summary: summary.length ? summary : ['만료 갱신만'] };
}

module.exports = { guard, promote, readPublished, nextSequence };
