'use strict';
// 설치형 플레이어 자동 업데이트 매니페스트 전달.
// 설치된 PC는 기존과 같은 주소(<웹>/desktop-update/manifest.json)를 확인하고, vercel.json 이 이 함수로 연결한다.
// 원본은 R2 의 desktop-update/manifest.json (GitHub Actions 가 게시). 웹 배포·Vercel 롤백과 분리되어
// 웹을 이전 배포로 되돌려도 매니페스트가 예전 것으로 돌아가 PC 전체가 manifest_replay 가 되는 일이 없다.
// 서명 검증은 PC가 한다. 여기서는 내용을 바꾸지 않고 크기만 제한해 그대로 전달한다.
const { config, signedFetch } = require('./_lib/r2');

const OBJECT_KEY = 'desktop-update/manifest.json';
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 8000;

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.statusCode = status;
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(body);
}

module.exports = async (req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '{"error":"METHOD_NOT_ALLOWED"}');
  if (!config().ready) return send(res, 503, '{"error":"R2_NOT_CONFIGURED"}');
  let timer;
  try {
    const upstream = await Promise.race([
      signedFetch('GET', OBJECT_KEY),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('R2_TIMEOUT')), TIMEOUT_MS); })
    ]);
    // 아직 게시 전: PC는 manifest_http_404 를 '자동 업데이트 미설정'으로 표시한다.
    if (upstream.status === 404) return req.query?.status === '1' ? send(res, 200, '{"status":"not_published"}') : send(res, 404, '{"error":"MANIFEST_NOT_PUBLISHED"}');
    if (!upstream.ok) return send(res, 502, JSON.stringify({ error: `R2_${upstream.status}` }));
    const buf = Buffer.from(await upstream.arrayBuffer());
    if (!buf.length || buf.length > MAX_BYTES) return send(res, 502, '{"error":"MANIFEST_SIZE_INVALID"}');
    return send(res, 200, req.method === 'HEAD' ? undefined : buf);
  } catch (e) {
    return send(res, 502, JSON.stringify({ error: e.message === 'R2_TIMEOUT' ? 'R2_TIMEOUT' : 'R2_FETCH_FAILED' }));
  } finally {
    clearTimeout(timer);
  }
};
