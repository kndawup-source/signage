# Clinic Signage

병원 진료실·대기실 TV 송출 중앙 관리. 웹 2.36.9 · 설치형 플레이어 1.2.12 · Vercel + Supabase + Cloudflare R2.

| 경로 | 내용 | 배포 |
|---|---|---|
| `*.html`, `js/`, `css/`, `vendor/`, `player-sw.js`, `player-release.json` | 관리자·병원·TV 웹 화면 | Vercel (main) |
| `api/` | 서버리스 함수 (R2 업로드 서명, 도면, 삭제, 설치형 매니페스트 전달 등) | Vercel |
| `supabase/` | `schema.sql`(빈 DB 기준본) + 버전별 마이그레이션 | 운영 DB 에는 **새로 필요한 마이그레이션만** 실행 |
| `desktop-player/` | 설치형 플레이어 기준 소스 — 설치·업데이트 운영은 [desktop-player/OPERATIONS.md](desktop-player/OPERATIONS.md) | GitHub Actions 태그 게시 |
| `scripts/` | 배포 일관성 검사, 웹·DB 테스트, CI 도구 | 배포 제외 |

## 웹 배포

```
node scripts/check-desktop-source.js
node scripts/check-release.js        # 파일 누락·구형 소스·TV 화면 리비전·schema.sql 과 마이그레이션 일치·SRI·배포 제외 목록
for t in scripts/test-*.js; do node "$t"; done
```
main 에 병합하면 Vercel 이 배포한다. 배포 후 `node scripts/check-live.js` 로 운영 서버 버전 파일 일치를 확인한다.

**TV 화면 파일**(`player-sw.js` 의 SHELL 목록: player.html, app.css, boot/config/fastboot/version/common/player.js, Supabase JS)을 고쳤으면 반드시
`node scripts/asset-rev.js bump` 를 실행한다. 리비전을 올리지 않으면 TV가 예전 파일로 계속 재생하므로 `check-release.js` 가 실패한다. 숫자를 직접 고치지 않는다.
관리자 화면만 쓰는 파일(`hospital.js`, `superadmin.js` 등)은 리비전과 무관하다. `common.js` 는 TV 도 쓰므로 해당된다.

Vercel 환경변수(Production): `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_BASE_URL` (설치형 게시용 GitHub Secrets 와 **같은 버킷**). Supabase 주소·공개 키는 `js/config.js`·`api/_lib/auth.js` 기본값, 필요 시 `SUPABASE_URL`·`SUPABASE_ANON_KEY` 로 덮어쓴다.

## DB

- 기존 SQL 재실행·DB 초기화는 하지 않는다. 새 SQL 이 필요할 때만 별도 파일로 추가하고 `scripts/migration-chain.js` 끝과 `schema.sql` 끝에 같은 내용을 붙인다
- 운영 DB 점검(읽기 전용): `scripts/db-check.sql` 0행 = 저장소 기준과 구조 일치, `scripts/check-stability-129.sql` 전부 true
- 시험 DB 전체 검증: `PGHOST=... PGUSER=... PGPASSWORD=... node scripts/ci/db-test.js` — 빈 DB 전체 스키마 / 기존 DB 업그레이드 + 재실행 / 구조 점검 / DB 테스트 전체 / 두 DB 스키마 동일. **운영 DB 에 연결하지 않는다**

## GitHub Actions

| 워크플로 | 실행 | 내용 |
|---|---|---|
| `web-checks` | 웹·API·SQL·스크립트 변경 | 배포 일관성 + 웹 테스트 + 실제 PostgreSQL 16 마이그레이션 테스트 |
| `desktop-player` | TV 화면·설치형 변경 / 태그 `desktop-vX.Y.Z` | 단위 + Electron E2E / 태그면 빌드 → 게시 검사 → R2 → 서명 매니페스트 게시 (유일한 게시 경로) |
| `desktop-promote` | 수동 (main) | 게시된 설치파일 그대로, 배포 비율·병원·긴급 중지·철회만 다시 서명 |

관리자 화면만 바뀐 커밋은 설치형 테스트·빌드를 실행하지 않는다. 설치파일은 태그에서만 빌드·게시된다.

## 설치형 업데이트 매니페스트

설치된 PC는 `<웹>/desktop-update/manifest.json` 을 확인한다. Vercel 이 이 주소를 `/api/desktop-manifest` 로 연결하고, 함수는 R2 `desktop-update/manifest.json` 을 내용 그대로 전달한다.
웹 배포·Vercel 롤백이 매니페스트에 영향을 주지 않는다. 저장소에는 매니페스트 파일을 두지 않는다 (`desktop-update/` 는 배포 제외).


### 1.2.12 복구 키 전환
- 새 서명 키(dasaft-2026-12-recovery, 세대 2)만 신뢰합니다. 기존 키만 가진 PC는 새 설치파일을 한 번 직접 실행해야 합니다.
- 설정과 TV 키를 보존하려면 기존 앱을 제거하거나 AppData를 삭제하지 말고 덮어 설치합니다.
- GitHub Secret CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY는 복구 키의 비밀키를 사용합니다. 비밀키는 저장소 밖에 보관합니다.
- 운영 DB SQL 변경 없음. 기존 게시 매니페스트가 구 키로 서명되었다면 게시 검사가 안전하게 중단되므로 임의 삭제·검증 우회 금지.
