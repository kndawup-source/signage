'use strict';
// /api/building-image: 현재 병원에 등록된 건물 이미지 키에만 서명 URL/파일을 제공하는지 검증 (Supabase·R2 모의)
const assert = require('node:assert/strict');
process.env.R2_ACCOUNT_ID = 'acc'; process.env.R2_ACCESS_KEY_ID = 'id'; process.env.R2_SECRET_ACCESS_KEY = 'secret';
process.env.R2_BUCKET_NAME = 'bucket'; process.env.R2_PUBLIC_BASE_URL = 'https://pub.example.r2.dev';
process.env.SUPABASE_URL = 'https://mock.supabase.co'; process.env.SUPABASE_ANON_KEY = 'anon';

const SITE_A = '11111111-1111-4111-8111-111111111111';
const SITE_B = '22222222-2222-4222-8222-222222222222';
const ACTIVE = `buildings/${SITE_A}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.webp`;
const OLD = `buildings/${SITE_A}/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.webp`;
let session = { valid: true, role: 'staff', site_id: SITE_A };
let asset = { key: ACTIVE, mime: 'image/webp' };
const r2Gets = [];
global.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.endsWith('/rpc/pin_session_info')) return new Response(JSON.stringify(session), { status: 200 });
  if (url.endsWith('/rpc/hospital_building_asset')) {
    const body = JSON.parse(opts.body);
    if (session.role !== 'admin' && body.p_site !== session.site_id) return new Response('{"message":"denied"}', { status: 403 });
    return new Response(JSON.stringify(asset), { status: 200 });
  }
  if (url.includes('.r2.cloudflarestorage.com/')) { r2Gets.push(url); return new Response(Buffer.from('RIFFxxxxWEBP'), { status: 200, headers: { 'content-type': 'image/webp' } }); }
  throw new Error('unexpected fetch ' + url);
};
const handler = require('../api/building-image.js');

function call(query, method = 'GET') {
  return new Promise((resolve) => {
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { resolve({ status: this.statusCode, headers: this.headers, body: b ? (this.headers['content-type'] || '').includes('json') ? JSON.parse(b) : b : null }); } };
    handler({ method, query, headers: { 'x-signage-session': 'tok' } }, res);
  });
}

(async () => {
  let r = await call({ siteId: SITE_A, key: ACTIVE, mode: 'url' });
  assert.equal(r.status, 200); assert.match(r.body.url, /X-Amz-Signature=/); assert.ok(r.body.url.includes(encodeURIComponent(ACTIVE.split('/').pop())));
  r = await call({ siteId: SITE_A, key: OLD, mode: 'url' });
  assert.equal(r.status, 403, '같은 병원 폴더라도 등록되지 않은(이전/삭제 대기) 파일은 거부'); assert.equal(r.body.error, 'BUILDING_IMAGE_NOT_REGISTERED');
  r = await call({ siteId: SITE_A, key: `buildings/${SITE_A}/../x.webp`, mode: 'url' });
  assert.equal(r.status, 400);
  r = await call({ siteId: SITE_A, key: `buildings/${SITE_A}/anything.webp`, mode: 'url' });
  assert.equal(r.status, 400, '업로드 API가 만든 키 형식(uuid)만 허용');
  r = await call({ siteId: SITE_B, key: `buildings/${SITE_B}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.webp`, mode: 'url' });
  assert.equal(r.status, 403, '다른 병원 요청은 세션 병원과 달라 거부');
  r = await call({ siteId: SITE_A, mode: 'bogus' });
  assert.equal(r.status, 400);
  r = await call({ siteId: SITE_A });
  assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'image/webp'); assert.equal(r2Gets.length, 1);
  asset = { key: `buildings/${SITE_B}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.webp` };
  r = await call({ siteId: SITE_A });
  assert.equal(r.status, 400, 'DB에 다른 병원 키가 들어 있어도 제공하지 않음');
  asset = {};
  r = await call({ siteId: SITE_A, mode: 'url' });
  assert.equal(r.status, 404);
  session = { valid: false };
  r = await call({ siteId: SITE_A, key: ACTIVE, mode: 'url' });
  assert.equal(r.status, 401);
  assert.equal((await call({ siteId: SITE_A }, 'POST')).status, 405);
  console.log('Building image API: registered-key-only signed URL, key format, cross-site, auth checks passed');
})().catch(e => { console.error(e); process.exit(1); });
