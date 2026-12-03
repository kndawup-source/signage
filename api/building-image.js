'use strict';
// 병원 건물 이미지 조회.
// - 서명 URL(mode=url)과 직접 스트리밍 모두 "현재 병원에 등록된 건물 이미지 키"에만 응답한다.
// - 같은 병원 폴더(buildings/<site>/) 안의 임의 파일(삭제 대기·이전 업로드 등)에 대한 서명 URL 발급을 막는다.
const { requireMember, resolveSite, json, SUPABASE_URL, SUPABASE_ANON_KEY } = require('./_lib/auth');
const { presignGet, signedFetch } = require('./_lib/r2');

const UUID_PART = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const SITE_RE = /^[A-Za-z0-9_-]{1,64}$/;

function buildingKeyPattern(siteId) {
  // makeBuildingObjectKey() 형식: buildings/<site>/<uuid>.<png|jpg|webp>
  return new RegExp(`^buildings/${siteId}/${UUID_PART}\\.(?:png|jpg|webp)$`, 'i');
}
function isSafeBuildingKey(key, siteId) {
  const k = String(key || '');
  if (!k || k.length > 300 || k.includes('..') || k.includes('//') || k.includes('\\')) return false;
  return SITE_RE.test(String(siteId || '')) && buildingKeyPattern(siteId).test(k);
}

async function registeredBuildingAsset(token, siteId) {
  const lookup = await fetch(`${SUPABASE_URL}/rest/v1/rpc/hospital_building_asset`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
      'Content-Type': 'application/json',
      'x-signage-session': token
    },
    body: JSON.stringify({ p_site: siteId })
  });
  if (!lookup.ok) throw Object.assign(new Error('BUILDING_ASSET_LOOKUP_FAILED'), { statusCode: lookup.status === 401 || lookup.status === 403 ? 403 : 502 });
  return lookup.json();
}

module.exports = async (req, res) => {
  if (req.method !== 'GET') return json(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  try {
    const session = await requireMember(req);
    const siteId = resolveSite(session, req.query?.siteId);
    if (!SITE_RE.test(String(siteId))) return json(res, 400, { error: 'INVALID_SITE' });
    const token = String(req.headers['x-signage-session'] || '');
    const requestedKey = String(req.query?.key || '').trim();
    const mode = String(req.query?.mode || '').trim();
    if (mode && mode !== 'url') return json(res, 400, { error: 'INVALID_MODE' });
    if (requestedKey && !isSafeBuildingKey(requestedKey, siteId)) return json(res, 400, { error: 'INVALID_BUILDING_OBJECT_KEY' });

    // 권한 확인은 DB(hospital_building_asset)가 세션 기준으로 수행한다. 등록된 현재 키만 인정한다.
    const asset = await registeredBuildingAsset(token, siteId);
    const key = String(asset?.key || '').trim();
    if (!key) return json(res, 404, { error: 'BUILDING_IMAGE_NOT_SET' });
    if (!isSafeBuildingKey(key, siteId)) return json(res, 400, { error: 'INVALID_BUILDING_OBJECT_KEY' });
    if (requestedKey && requestedKey !== key) return json(res, 403, { error: 'BUILDING_IMAGE_NOT_REGISTERED' });

    if (mode === 'url') return json(res, 200, { url: presignGet(key, 300), expiresIn: 300 });

    const upstream = await signedFetch('GET', key);
    if (!upstream.ok) return json(res, upstream.status === 404 ? 404 : 502, { error: 'BUILDING_IMAGE_FETCH_FAILED' });

    const contentType = String(upstream.headers.get('content-type') || asset?.mime || 'image/webp');
    if (!/^image\/(png|jpeg|webp)$/i.test(contentType)) {
      return json(res, 502, { error: 'INVALID_BUILDING_IMAGE_TYPE' });
    }
    const declared = Number(upstream.headers.get('content-length') || 0);
    if (declared > 8 * 1024 * 1024) return json(res, 502, { error: 'BUILDING_IMAGE_TOO_LARGE' });

    const body = Buffer.from(await upstream.arrayBuffer());
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', String(body.length));
    res.setHeader('Cache-Control', 'private, max-age=120, stale-while-revalidate=300');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(body);
  } catch (e) {
    return json(res, e.statusCode || 500, { error: e.message || 'BUILDING_IMAGE_FAILED' });
  }
};
module.exports.isSafeBuildingKey = isSafeBuildingKey;
