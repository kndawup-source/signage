'use strict';
// 서버/플레이어 주소 검증. HTTPS만 허용한다 (TV 키가 평문으로 전송되지 않도록).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_BASE_URL = 'https://signage-lake.vercel.app';

function parseHttps(raw, what) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch (_) { throw new Error(`${what} 형식이 올바르지 않습니다.`); }
  if (u.protocol !== 'https:') throw new Error(`${what}는 https:// 로 시작해야 합니다.`);
  if (u.username || u.password) throw new Error(`${what}에 계정 정보를 넣을 수 없습니다.`);
  if (!u.hostname) throw new Error(`${what} 형식이 올바르지 않습니다.`);
  return u;
}

function normalizeBaseUrl(input) {
  const raw = String(input || '').trim() || DEFAULT_BASE_URL;
  return parseHttps(raw, '서버 주소').origin;
}

/** 전체 URL 또는 TV 키를 받아 표준 플레이어 주소(https://host/player.html?key=uuid)로 바꾼다 */
function normalizePlayerUrl(input, baseUrl = DEFAULT_BASE_URL) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('플레이어 주소 또는 TV 키를 입력하세요.');
  if (UUID_RE.test(raw)) return `${normalizeBaseUrl(baseUrl)}/player.html?key=${raw.toLowerCase()}`;
  const u = parseHttps(raw, '플레이어 주소');
  const key = u.searchParams.get('key') || '';
  if (!UUID_RE.test(key)) throw new Error('주소에 올바른 TV 키(?key=...)가 없습니다.');
  if (!/^\/player\.html$/i.test(u.pathname)) throw new Error('player.html 주소여야 합니다.');
  return `${u.origin}/player.html?key=${key.toLowerCase()}`;
}

/** v1.2.1 이하에서 저장된 http:// 주소를 https:// 로 올린다. 바꿀 수 없으면 null */
function upgradeLegacyUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:') u.protocol = 'https:';
    return u.toString();
  } catch (_) { return null; }
}

function keyFromPlayerUrl(url) {
  try { const k = new URL(url).searchParams.get('key') || ''; return UUID_RE.test(k) ? k.toLowerCase() : ''; } catch (_) { return ''; }
}
function originOf(url) { try { return new URL(url).origin; } catch (_) { return ''; } }

module.exports = { UUID_RE, DEFAULT_BASE_URL, normalizeBaseUrl, normalizePlayerUrl, upgradeLegacyUrl, keyFromPlayerUrl, originOf };
