# 웹 2.36.9 (유지) + 설치형 플레이어 1.2.2

기준: signage-main.zip (웹 2.36.9 / DB 2.36.9 / 설치형 1.2.1)

## 적용 순서
1. Supabase: `supabase/v2.36.9-desktop-player-1.2.2.sql` (기존 운영 DB, 추가 전용) — 신규 DB는 `schema.sql` 에 포함
2. `node scripts/check-release.js` → OK, 저장소 전체 배포
3. PC: `ClinicSignageSetup-1.2.2.exe` / macOS zip 을 **한 번** 설치 (1.2.1 → 1.2.2 는 자동 업데이트 불가, 이후 버전부터 자동)
4. 업데이트 서명 비밀키를 안전하게 보관 (desktop-player/OPERATIONS.md 0장)

## 1. 기존 발견 문제 수정
| 항목 | 변경 |
|---|---|
| 04시 정기 새로고침 | `reloadIgnoringCache()` 제거 → `loadURL()`(서비스워커 유지). 서버에 닿지 않으면 1시간씩 연기, 영상 경계에서 실행 |
| HTTPS 강제 | 서버/플레이어 주소 https 만 허용, 1.2.1에 저장된 http 주소는 https 로 자동 변환, 플레이어 주소 표준화(`/player.html?key=` 외 파라미터 제거), https 외 이동 차단 |
| CSP | jsDelivr 전체 허용 → `https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/` 경로만. `frame-src 'none'`, `worker-src 'self'`, `form-action 'self'`, `upgrade-insecure-requests`, HSTS 추가 |
| 외부 스크립트 무결성 | Supabase JS 2.118.0 을 `/vendor/` 에 동봉(npm 레지스트리 sha512 확인) + 모든 로드에 SRI(sha384). 관리자/로그인 화면은 동봉본 우선, TV 화면은 기존 서비스워커 캐시와 호환되도록 CDN 주소 + SRI, 실패 시 동봉본 |
| building-image API | 서명 URL·파일 제공을 **현재 등록된 건물 이미지 키**로만 제한(같은 병원 폴더의 이전/삭제 대기 파일 거부), 키 형식(uuid) 검증, mode 값 검증 |
| GitHub Actions | `.github/workflows/desktop-player.yml`: 테스트(기존+단위+Electron) → Windows/macOS 빌드 → 서명 매니페스트 → Release/R2 → (선택) 매니페스트 배포 |

## 2. 프로그램 자동 업데이트 (신규)
`desktop-player/src/lib/updater.js`, `update-manifest.js`, `installers.js`, `build/installer.nsi`, `build/make-update-manifest.js`, `build/keygen.js`
- Ed25519 서명 매니페스트(배포 권한) + 설치파일 sha512/크기(무결성), 만료일, 하위 버전·차단 버전 무시, 단계적 배포 비율, 키 교체
- 이어받기(Range)·속도 제한·디스크 여유 확인·설치 직전 재검증
- 설치 시점: 관리자 명령 / 영업시간 외·일시정지 / 설치 시각(03~05시) + 영상 경계
- Windows NSIS: 새 폴더 → `.prev` 교체(실패 시 원복 후 기존 버전 재실행), `/ROLLBACK` 복구 모드
- macOS: 미리 풀기·ad-hoc 서명 → 스크립트로 .app 교체/복구, App Translocation·쓰기 권한 확인
- 새 버전 검증(2분 정상 송출) → 성공 시 정리 / 부팅 반복·15분 실패 시 자동 복구(인터넷 끊김 중에는 판단 보류)
- 웹 콘텐츠 업데이트(player-release.json)와 분리

## 3. 24시간 무인 운영 (신규·변경)
- 자동 실행: Windows Run 키 + 작업 스케줄러 감시(5분, 사용자 종료/업데이트 중 제외), macOS LaunchAgent(KeepAlive)
- 실제 재생 감시: `<video>` 재생 시간 증가 확인 → nudge → 다시 열기 → 창 재생성 → 재시작(1시간 1회). 서버 기준(일시정지·운영시간 외)은 `/api/native-playlist` 로 확인
- 오프라인: 서비스워커 캐시 재생 유지, 복구 시 online 이벤트로 즉시 동기화
- 모니터: id/이름/위치로 송출 대상 기억, 빠지면 숨김·다시 꽂히면 복원, 2대 이상이면 포커스를 가져가지 않는 모드
- 로그 4MB 상한·반복 묶음, 설정 파일 원자 저장 + .bak 복구, 렌더러 메모리 상한, GPU 반복 오류 시 하드웨어 가속 끄기, Windows 종료/재부팅 방해 안 함

## 4. 중앙 관리자 연동 (신규)
- DB: `desktop_player_status`(RLS, anon 직접 접근 불가), `desktop_player_report`(TV 키 인증·크기 제한·10초 보고 제한·같은 키 다른 PC 표시), `hospital_desktop_players`, `hospital_desktop_command`(감사 로그), `app_db_version` 기능 `desktop_status_v1` (버전 표기 2.36.9 유지)
- 관리자 화면(TV 상태 확인 카드): 버전, 마지막 연결, 실제 재생, 업데이트 필요/진행/실패/복구, 원격 새로고침·재시작·업데이트 확인·지금 업데이트
- 설치형 PC에는 "포커스 없음" 경고를 띄우지 않음. 브라우저 송출 TV는 변화 없음

## 5. 검증

### 실제로 실행해 확인한 것
| 범위 | 방법 | 결과 |
|---|---|---|
| 기존 자동화 테스트 10개 + 배포 검사 | `node scripts/test-*.js`, `check-release.js` | 통과 (`test-video-delete-scoped.js` 는 schema.sql 끝에 새 마이그레이션이 붙어 기대값을 "2.36.9 + 설치형 SQL" 로 갱신) |
| 신규 웹/API 테스트 | `test-building-image-api.js`(기존 구현은 실패함을 확인), `test-desktop-admin-ui.js`(hospital.js 실제 코드) | 통과 |
| PostgreSQL 15 실제 실행 | 빈 DB에 schema.sql 전체 / 원본 2.36.9 DB에 마이그레이션 2회(멱등) → `db-check.sql` 0행, `test-desktop-player-db.sql`, 기존 `test-video-delete-db.sql`·`test-site-catalog-db.sql` | 통과 (Supabase 전용 스키마 auth/realtime 은 최소 대체물 사용) |
| 설치형 단위 테스트 35개 | `npm test` | 통과 |
| 실제 Electron 33 (리눅스, Xvfb) | `npm run test:e2e` — 실제 player.html/js·서비스워커·Cache Storage·H.264 재생, Supabase/R2/CDN/다운로드 서버는 모의 | 아래 9개 시나리오 통과 |
| macOS 업데이트 스크립트 | 실제 bash 로 .app 교체·원복·복구 (launchctl/open 대체) | 통과 |
| 패키징 | Windows 설치파일, macOS zip(arm64/x64), 리눅스 패키지 실행(isPackaged 경로) | 생성·실행 확인 |

Electron 시나리오: ① 서비스워커 제어·재생·오프라인 캐시·상태 보고·정기 새로고침 후 서비스워커 유지 ② 오프라인 중 재생·정기 새로고침 연기·오프라인 새로고침 후 캐시 재생·복구 시 새 재생목록 반영 ③ 렌더러 무한 루프 → 창 재생성 ④ 디코더 멈춤(playbackRate 0) → 단계적 복구 ⑤ 원격 새로고침 명령·확인 보고 ⑥ 서명 확인→다운로드→sha512→설치→새 버전 검증 성공·정리 ⑦ 다운로드 중 강제 종료 → Range 이어받기 → 설치 ⑧ 새 버전 부팅 반복 → 복구 → 7일 차단 ⑨ 오프라인 중 복구 보류 → 연결 후 송출 실패 → 복구

### 검증하지 못한 것 (실제 환경 확인 필요)
- **Windows 실기기**: NSIS 설치/업데이트(/UPDATE)·복구(/ROLLBACK)·폴더 교체·잠긴 파일 재시도, 작업 스케줄러 등록(관리자 권한 없는 계정), watchdog.vbs, Run 키 자동 실행, SmartScreen 동작(내려받은 설치파일은 Mark-of-the-Web 이 없어 경고가 없을 것으로 예상), 백신 반응. 설치파일은 makensis 로 컴파일만 확인 (샌드박스에서 Wine 실행 불가)
- **macOS 실기기**: LaunchAgent 등록·재실행, ditto/codesign 기반 업데이트·복구, Gatekeeper, App Translocation 판별
- **듀얼 모니터·모니터 분리/재연결**: 대상 모니터 선택 로직은 단위 테스트만, 실제 Windows/macOS 다중 모니터·포커스 비탈취 동작은 미확인
- 실제 Supabase/Vercel/R2 연동 (모의 서버로만 확인), jsDelivr 가 내려주는 파일과 SRI 해시 일치 (npm 원본으로 계산·동봉본과 일치 확인, CDN 직접 접근 불가). TV 화면은 실패 시 동봉본으로 재시도
- GitHub Actions 워크플로 실제 실행 (YAML 문법만 확인)
- 장시간(수일) 메모리·디스크 추세, 저사양 PC 실측
- 리눅스 빌드 macOS zip 은 서명되지 않음(위 터미널 명령 필요). ad-hoc 서명 도구(rcodesign) 다운로드가 이 환경에서 허용되지 않음

## 별도 준비 필요
Windows 코드서명 인증서, Apple Developer ID·공증, 설치파일 공개 다운로드 위치(R2), 업데이트 서명 비밀키 보관(GitHub Secret), PC 자동 로그인·전원 설정 — 자세한 내용 desktop-player/OPERATIONS.md 6장

## 웹 버전 표기에 대해
요청대로 웹 버전 표기(2.36.9)는 그대로 두었다. 바뀐 웹 파일(js/boot.js, js/supabase-loader.js, js/hospital.js, css/admin-console.css, vercel.json, api/building-image.js, vendor/)은 기존 동작과 호환되는 추가·보안 변경이다.
TV 화면은 서비스워커가 `boot.js?v=2.36.9` 를 캐시에서 먼저 쓰므로 **이미 운영 중인 TV는 다음 웹 버전 번호 변경 전까지 기존 boot.js(SRI 없음)를 계속 쓴다** — 새 CSP는 그 주소를 허용하므로 송출에는 영향 없음. 관리자·로그인 화면은 배포 즉시 적용된다.
