'use strict';
// /api/desktop-manifest: R2 원본을 그대로 전달 (캐시 금지), 미게시 404 구분, 크기 제한, R2 오류·시간 초과 처리, 정적 파일 우선 방지 설정
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
process.env.R2_ACCOUNT_ID = 'acc'; process.env.R2_ACCESS_KEY_ID = 'id'; process.env.R2_SECRET_ACCESS_KEY = 'secret';
process.env.R2_BUCKET_NAME = 'bucket'; process.env.R2_PUBLIC_BASE_URL = 'https://pub.example.r2.dev';

let upstream = () => new Response('{"format":"clinic-signage-update/v1"}', { status: 200 });
const gets = [];
global.fetch = async (url, opts = {}) => {
  url = String(url); gets.push({ url, auth: opts.headers?.Authorization });
  if (url === 'https://acc.r2.cloudflarestorage.com/bucket/desktop-update/manifest.json') return upstream();
  throw new Error('unexpected fetch ' + url);
};
const handler = require('../api/desktop-manifest.js');

function call(method = 'GET', query = {}) {
  return new Promise((resolve) => {
    const res = { statusCode: 0, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(b) { resolve({ status: this.statusCode, headers: this.headers, body: b === undefined ? '' : String(b) }); } };
    handler({ method, query, headers: {} }, res);
  });
}

(async () => {
  let r = await call();
  assert.equal(r.status, 200);
  assert.equal(r.body, '{"format":"clinic-signage-update/v1"}', '내용을 바꾸지 않고 전달');
  assert.match(r.headers['cache-control'], /no-store/);
  assert.match(gets[0].auth, /^AWS4-HMAC-SHA256 /, '비공개 R2 객체를 서명 요청으로 읽음');

  upstream = () => new Response('<Error>NoSuchKey</Error>', { status: 404 });
  r = await call(); assert.equal(r.status, 404); assert.match(r.body, /MANIFEST_NOT_PUBLISHED/);

  upstream = () => new Response('denied', { status: 403 });
  r = await call(); assert.equal(r.status, 502); assert.match(r.body, /R2_403/);

  upstream = () => new Response('x'.repeat(256 * 1024 + 1), { status: 200 });
  r = await call(); assert.equal(r.status, 502); assert.match(r.body, /MANIFEST_SIZE_INVALID/);

  upstream = () => { throw new Error('ECONNRESET'); };
  r = await call(); assert.equal(r.status, 502); assert.match(r.body, /R2_FETCH_FAILED/);

  r = await call('POST'); assert.equal(r.status, 405);

  const root = path.resolve(__dirname, '..');
  const vercel = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  assert(vercel.rewrites?.some(x => x.source === '/desktop-update/manifest.json' && x.destination === '/api/desktop-manifest'), '기존 PC 주소 유지(rewrite)');
  const ignore = fs.readFileSync(path.join(root, '.vercelignore'), 'utf8').split(/\r?\n/).map(s => s.trim());
  assert(ignore.includes('desktop-update/'), '정적 매니페스트가 함수보다 먼저 응답하지 않도록 제외');

  process.env.R2_BUCKET_NAME = '';
  r = await call(); assert.equal(r.status, 503);
  console.log('desktop manifest API: passthrough, not-published 404, size limit, R2 errors, rewrite and static-file exclusion passed');
})().catch((e) => { console.error(e); process.exit(1); });
