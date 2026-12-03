'use strict';
// 실제 PostgreSQL 에서 desktop_player_report 최초 보고 동시 실행(INSERT 경쟁) 검증.
// 사용: DATABASE_URL=postgres://... node scripts/test-desktop-player-db-concurrency.js   (테스트 DB 전용, 끝나면 테스트 행 삭제)
// 필요: npm i pg (scripts 폴더 밖 임시 설치 가능), v2.36.9-desktop-player-1.2.3.sql 적용, 병원 1개 이상
let pg; try { pg = require('pg'); } catch (_) { console.log('SKIP: pg 모듈 없음 (npm i pg)'); process.exit(0); }
if (!process.env.DATABASE_URL && !process.env.PGHOST) { console.log('SKIP: DATABASE_URL 없음'); process.exit(0); }
(async () => {
  const conn = () => new pg.Client(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {});
  const admin = conn(); await admin.connect();
  if (!(await admin.query("select to_regprocedure('public.desktop_player_report(uuid,text,jsonb)') f")).rows[0].f) { console.log('SKIP: 이 DB 에 desktop_player_report 없음 (schema.sql 또는 마이그레이션 적용 DB 지정)'); await admin.end(); return; }
  const site = (await admin.query('select id from public.sites order by created_at limit 1')).rows[0]?.id;
  if (!site) throw new Error('병원이 없습니다');
  const room = (await admin.query("insert into public.rooms(site_id,name) values($1,'QA concurrency') returning id,player_key", [site])).rows[0];
  try {
    const clients = await Promise.all(Array.from({ length: 12 }, async () => { const c = conn(); await c.connect(); return c; }));
    const results = await Promise.allSettled(clients.map((c, i) => c.query('select public.desktop_player_report($1,$2,$3::jsonb) r', [room.player_key, `device-CONCURRENT${String(i).padStart(6, '0')}`, JSON.stringify({ app_version: '1.2.3' })])));
    await Promise.all(clients.map(c => c.end()));
    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length) throw new Error('동시 최초 보고 실패: ' + failed.map(f => f.reason.message).join(' | '));
    const n = (await admin.query('select count(*)::int n from public.desktop_player_status where room_id=$1', [room.id])).rows[0].n;
    if (n !== 1) throw new Error('상태 행 개수 ' + n);
    console.log('desktop_player_report concurrent first-report: 12 parallel calls, 0 errors, 1 row');
  } finally {
    await admin.query('delete from public.rooms where id=$1', [room.id]);
    await admin.end();
  }
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
