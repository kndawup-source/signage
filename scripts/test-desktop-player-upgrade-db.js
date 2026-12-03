'use strict';
// 실제 PostgreSQL 에서 데스크톱 플레이어 마이그레이션 검증 (테스트 전용 DB 서버에서만 실행).
//   1) 새 설치: supabase/schema.sql 전체 → db-check.sql 0행 → 1.2.2·1.2.3 DB 테스트
//   2) 업그레이드: 웹 2.36.9 기본 스키마 → 병원·TV·영상·관리자·재생목록 데이터 생성 → 스냅샷
//      → v2.36.9-desktop-player-1.2.2.sql → v2.36.9-desktop-player-1.2.3.sql (2회, 재실행 안전성) → 스냅샷 동일 확인
//      → db-check.sql 0행 → DB 테스트 → 최초 보고 동시 실행 검증
// 사용: PGHOST=/tmp PGPORT=55432 PGUSER=postgres node scripts/test-desktop-player-upgrade-db.js
//   이 스크립트는 같은 서버에 csp_fresh_test / csp_upgrade_test 데이터베이스를 만들고 지운다. 운영 DB 에 연결하지 말 것.
//   Supabase 전용 객체(auth 스키마, anon/authenticated 역할 등)는 최소한의 대체물로 만든다.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
let pg; try { pg = require('pg'); } catch (_) { console.log('SKIP: pg 모듈 없음 (npm i pg)'); process.exit(0); }
if (!process.env.PGHOST && !process.env.DATABASE_URL) { console.log('SKIP: PGHOST 없음 (테스트 전용 PostgreSQL 필요)'); process.exit(0); }
if (process.env.DATABASE_URL) { console.log('SKIP: 이 스크립트는 DB 를 만들고 지우므로 PGHOST/PGPORT/PGUSER 로만 실행합니다'); process.exit(0); }

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const schema = read('supabase/schema.sql');
const m122 = read('supabase/v2.36.9-desktop-player-1.2.2.sql');
const m123 = read('supabase/v2.36.9-desktop-player-1.2.3.sql');
const m124 = read('supabase/v2.36.9-desktop-player-1.2.4.sql');
const m127 = read('supabase/v2.36.9-desktop-player-1.2.7.sql');
const mAudio=read('supabase/v2.36.9-audio-control.sql'), m129=read('supabase/v2.36.9-stability-1.2.9.sql');
const suffix = m122 + m123 + m124 + m127 + mAudio + m129;
if (!schema.endsWith(suffix)) throw new Error('schema.sql 끝부분이 1.2.2+1.2.3+1.2.4 마이그레이션과 다릅니다');
const base = schema.slice(0, schema.length - suffix.length);

const STUBS = `
do $$ begin create role anon nologin; exception when duplicate_object then null; end $$;
do $$ begin create role authenticated nologin; exception when duplicate_object then null; end $$;
do $$ begin create role service_role nologin bypassrls; exception when duplicate_object then null; end $$;
create schema if not exists extensions; create extension if not exists pgcrypto schema extensions; create schema if not exists auth;
create or replace function auth.uid() returns uuid language sql as 'select null::uuid';
create or replace function auth.role() returns text language sql as 'select null::text';
create or replace function auth.jwt() returns jsonb language sql as 'select ''{}''::jsonb';
do $$ begin create publication supabase_realtime; exception when duplicate_object then null; end $$;
create schema if not exists realtime;
create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void language sql as 'select null::void';
create table if not exists auth.users(id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb, created_at timestamptz default now());`;

const SEED = `
select public.configure_signage_pins('918273','564738');
do $$ declare admin_id bigint; token text:=encode(extensions.gen_random_bytes(32),'hex'); x jsonb; s uuid; g uuid; r uuid; v uuid:=gen_random_uuid(); p uuid; begin
 select id into admin_id from public.pin_accounts where role='admin' limit 1;
 insert into public.pin_sessions(account_id,token_hash,expires_at) values(admin_id,extensions.digest(token,'sha256'),now()+interval '1 hour');
 perform set_config('request.headers',jsonb_build_object('x-signage-session',token)::text,true);
 x:=public.admin_onboard_site('보존 병원','keep_site','135792','QA',2); s:=(x#>>'{site,id}')::uuid;
 select id into g from public.signage_groups where site_id=s limit 1;
 insert into public.rooms(site_id,group_id,name) values(s,g,'보존 TV') returning id into r;
 insert into public.videos(id,site_id,title,source,active) values(v,s,'보존 영상','legacy',true);
 insert into public.playlists(site_id,name) values(s,'보존 목록') returning id into p;
 insert into public.playlist_items(playlist_id,video_id,sort_order) values(p,v,10);
 delete from public.pin_sessions where token_hash=extensions.digest(token,'sha256');
end $$;`;

const TABLES = ['sites', 'rooms', 'videos', 'playlists', 'playlist_items', 'pin_accounts', 'signage_groups', 'site_settings'];
const SNAP = `select string_agg(t||':'||h,' ' order by t) snap from (${TABLES.map(t => `select '${t}' t, md5(coalesce(string_agg(x::text,'|' order by x::text),'')) h from public.${t} x`).join(' union all ')}) q`;

async function withDb(name, fn) {
  const admin = new pg.Client({ database: 'postgres' }); await admin.connect();
  await admin.query(`drop database if exists ${name}`); await admin.query(`create database ${name}`); await admin.end();
  const c = new pg.Client({ database: name }); await c.connect();
  try { await c.query(STUBS); return await fn(c); }
  finally {
    await c.end();
    if (!process.env.KEEP_TEST_DB) { const a = new pg.Client({ database: 'postgres' }); await a.connect(); await a.query(`drop database if exists ${name}`); await a.end(); }
  }
}
async function dbCheck(c, label) {
  const r = [].concat(await c.query(read('scripts/db-check.sql'))).flatMap(x => x.rows || []);
  if (r.length) throw new Error(`${label}: db-check.sql 결과 ${r.length}행: ${JSON.stringify(r).slice(0, 500)}`);
  console.log(`PASS  ${label}: db-check.sql 0행`);
}
async function runTests(c, label) {
  for (const f of ['scripts/test-desktop-player-db.sql', 'scripts/test-desktop-player-1.2.3-db.sql', 'scripts/test-desktop-player-1.2.4-db.sql','scripts/test-desktop-player-1.2.7-db.sql','scripts/test-stability-129-db.sql']) {
    await c.query(read(f));
    console.log(`PASS  ${label}: ${path.basename(f)}`);
  }
}
function concurrency(db, label) {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'test-desktop-player-db-concurrency.js')], { env: { ...process.env, PGDATABASE: db }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${label}: 동시 보고 검증 실패\n${r.stdout}${r.stderr}`);
  console.log(`PASS  ${label}: ${r.stdout.trim()}`);
}

(async () => {
  await withDb('csp_fresh_test', async (c) => {
    await c.query(schema);
    console.log('PASS  새 설치: schema.sql 적용');
    await dbCheck(c, '새 설치');
    await c.query(SEED);
    await runTests(c, '새 설치');
    concurrency('csp_fresh_test', '새 설치');
  });
  await withDb('csp_upgrade_test', async (c) => {
    await c.query(base);
    await c.query(SEED);
    const before = (await c.query(SNAP)).rows[0].snap;
    await c.query(m122);
    await c.query(m123);
    await c.query(m123);
    await c.query(m124);
    await c.query(m124);
    await c.query(m127);
    await c.query(m127);
    await c.query(mAudio);
    await c.query(mAudio);
    await c.query(m129);
    await c.query(m129);
    const after = (await c.query(SNAP)).rows[0].snap;
    if (before !== after) throw new Error(`기존 데이터 변경됨\nbefore ${before}\nafter  ${after}`);
    console.log(`PASS  업그레이드 2.36.9 → 1.2.2 → 1.2.3 → 1.2.4 → 1.2.7(2회): 기존 데이터 보존 (${TABLES.join(', ')})`);
    await dbCheck(c, '업그레이드');
    await runTests(c, '업그레이드');
    concurrency('csp_upgrade_test', '업그레이드');
  });
  console.log('\n전체 통과');
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
