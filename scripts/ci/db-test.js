#!/usr/bin/env node
'use strict';
/*
 * 실제 PostgreSQL 마이그레이션 테스트 (CI 및 로컬 시험 DB 전용 — 운영 DB 에 연결하지 말 것).
 *
 *  1) fresh   : 빈 DB 에 supabase/schema.sql 전체 적용
 *  2) upgrade : schema.sql 에서 v2.36.9 마이그레이션 부분을 뺀 기준본(= 기존 운영 DB 상태)을 만들고
 *               개별 마이그레이션을 순서대로 적용 → 한 번 더 전부 재실행(재적용 안전성)
 *  두 DB 모두: scripts/db-check.sql 0행(저장소 기준과 구조 일치), check-stability-129.sql 전부 true,
 *             scripts/test-*-db.sql 전부 통과. 마지막으로 두 DB 의 스키마 덤프가 같아야 한다.
 *
 * 접속은 표준 PG 환경변수(PGHOST, PGPORT, PGUSER, PGPASSWORD)를 쓴다. psql · pg_dump 필요.
 *   PGHOST=localhost PGUSER=postgres PGPASSWORD=postgres node scripts/ci/db-test.js
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const SUPA = path.join(ROOT, 'supabase');
const CHAIN = require('../migration-chain');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'signage-db-'));
const PREFIX = process.env.SIGNAGE_TEST_DB_PREFIX || 'signage_ci';
if (/prod|live|supabase\.co/i.test(`${process.env.PGHOST || ''}${process.env.PGDATABASE || ''}`)) {
  console.error('운영 DB 로 보이는 접속 정보입니다. 시험 DB 에서만 실행하세요.'); process.exit(2);
}

const env = { ...process.env, PGOPTIONS: '-c search_path=public,extensions -c client_min_messages=warning' };
function psql(db, args, input) {
  return execFileSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-q', '-d', db, ...args], { env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}
function file(db, f) {
  try { return psql(db, ['-f', f]); }
  catch (e) { throw new Error(`${path.relative(ROOT, f)} 실패 (${db}):\n${String(e.stderr || e.message).split('\n').filter(l => /ERROR|CONTEXT|LINE/.test(l)).slice(0, 6).join('\n')}`); }
}
function query(db, sql) { return psql(db, ['-At', '-c', sql]).trim(); }

function createDb(name) {
  psql('postgres', ['-c', `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`]);
  psql('postgres', ['-c', `CREATE DATABASE ${name}`]);
  file(name, path.join(__dirname, 'supabase-stubs.sql'));
}

function baseSchema() {
  const schema = fs.readFileSync(path.join(SUPA, 'schema.sql'), 'utf8');
  const tail = CHAIN.map(n => fs.readFileSync(path.join(SUPA, n), 'utf8')).join('');
  if (!schema.endsWith(tail)) throw new Error('schema.sql 끝부분이 마이그레이션 목록과 다릅니다 (check-release.js 와 같은 검사)');
  const out = path.join(TMP, 'schema-before-v2.36.9-chain.sql');
  fs.writeFileSync(out, schema.slice(0, schema.length - tail.length));
  return out;
}

function verify(db) {
  psql(db, ['-c', "INSERT INTO public.pin_accounts(role,pin_hash) SELECT 'admin',extensions.crypt('918273',extensions.gen_salt('bf')) WHERE NOT EXISTS(SELECT 1 FROM public.pin_accounts WHERE role='admin')"]);
  const drift = psql(db, ['-At', '-F', ' | ', '-f', path.join(ROOT, 'scripts', 'db-check.sql')]).trim();
  if (drift) throw new Error(`db-check.sql 차이 (${db}):\n${drift.split('\n').slice(0, 20).join('\n')}`);
  const stab = psql(db, ['-At', '-F', '|', '-f', path.join(ROOT, 'scripts', 'check-stability-129.sql')]).trim().split('|').slice(1);
  if (!stab.length || stab.some(v => v !== 't')) throw new Error(`check-stability-129.sql 실패 (${db}): ${stab.join(',')}`);
  const tests = fs.readdirSync(path.join(ROOT, 'scripts')).filter(f => /^test-.*-db\.sql$/.test(f)).sort();
  if (!tests.length) throw new Error('DB 테스트 파일 없음');
  for (const t of tests) {
    const out = file(db, path.join(ROOT, 'scripts', t));
    const pass = out.split('\n').map(s => s.trim()).find(s => /PASS|passed/i.test(s));
    if (!pass) throw new Error(`${t}: 통과 표시 없음 (${db})`);
    console.log(`  ${db}  ${t}: ${pass.slice(0, 110)}`);
  }
  return tests.length;
}

function dump(db) {
  const out = execFileSync('pg_dump', ['--schema-only', '--no-owner', '--schema=public', db], { env, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
  return out.split('\n').filter(l => !/^--|^SET |^SELECT pg_catalog\.set_config|^\\(un)?restrict /.test(l)).join('\n');
}

(() => {
  const fresh = `${PREFIX}_fresh`, upgrade = `${PREFIX}_upgrade`;
  console.log('1) 빈 DB 전체 스키마');
  createDb(fresh);
  file(fresh, path.join(SUPA, 'schema.sql'));
  const n1 = verify(fresh);

  console.log('2) 기존 DB 업그레이드 (기준본 → 개별 마이그레이션 → 재실행)');
  createDb(upgrade);
  file(upgrade, baseSchema());
  for (const m of CHAIN) { file(upgrade, path.join(SUPA, m)); console.log(`  적용 ${m}`); }
  for (const m of CHAIN) file(upgrade, path.join(SUPA, m));
  console.log('  재실행 모두 성공');
  const n2 = verify(upgrade);

  console.log('3) 두 DB 스키마 비교');
  const a = dump(fresh), b = dump(upgrade);
  if (a !== b) {
    const al = a.split('\n'), bl = b.split('\n');
    const i = al.findIndex((l, k) => l !== bl[k]);
    throw new Error(`빈 DB 와 업그레이드 DB 의 스키마가 다릅니다 (첫 차이 ${i + 1}행):\n fresh:   ${al[i]}\n upgrade: ${bl[i]}`);
  }
  console.log(`DB 마이그레이션 테스트 통과: 빈 DB·업그레이드 DB 각각 구조 점검 0행 · 안정화 점검 · DB 테스트 ${n1}/${n2}개 · 스키마 동일`);
  if (!process.env.SIGNAGE_KEEP_TEST_DB) for (const d of [fresh, upgrade]) psql('postgres', ['-c', `DROP DATABASE IF EXISTS ${d} WITH (FORCE)`]);
})();
