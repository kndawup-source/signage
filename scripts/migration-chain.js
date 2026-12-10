'use strict';
// 통합 schema.sql 끝부분과 정확히 같은 순서로 이어 붙여진 v2.36.9 개별 마이그레이션.
// check-release.js(일치 검사)와 scripts/ci/db-test.js(빈 DB·기존 DB 업그레이드 테스트)가 같은 목록을 쓴다.
// 새 SQL을 추가할 때는 이 목록 끝에 붙이고 schema.sql 끝에도 같은 내용을 붙인다.
module.exports = Object.freeze([
  'v2.36.9-video-delete-scoped.sql',
  'v2.36.9-desktop-player-1.2.2.sql',
  'v2.36.9-desktop-player-1.2.3.sql',
  'v2.36.9-desktop-player-1.2.4.sql',
  'v2.36.9-desktop-player-1.2.7.sql',
  'v2.36.9-audio-control.sql',
  'v2.36.9-stability-1.2.9.sql',
  'v2.36.9-site-contracts.sql'
]);
