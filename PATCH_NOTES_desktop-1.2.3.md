# 설치형 플레이어 1.2.3 — 자동 업데이트·장기 무인 운영 실패 경로 안정화

- 웹 관리자/웹 플레이어 버전 표기: **2.36.9 유지** (내부 리소스 캐시 리비전만 `r=2`)
- 설치형 플레이어: 1.2.2 → **1.2.3**
- DB: `supabase/v2.36.9-desktop-player-1.2.3.sql` (추가 전용, 1.2.2 SQL 다음, `schema.sql` 끝부분에 동일 반영, 기능 `desktop_status_v2`)
- 신규 기능 추가가 아닌 실패 경로 수정. 기존 검증 조건은 약화하지 않았다
- 운영 절차: `desktop-player/OPERATIONS.md`, 검증 기록: `VERIFICATION_desktop-1.2.3.txt`

검증 표기: **E2E** = 실제 Electron(리눅스+Xvfb)·실제 웹 플레이어, **단위** = Node 단위 테스트(에이전트는 가짜 Windows 호스트 / 실제 bash), **DB** = 실제 PostgreSQL 15, **미검증** = 실제 Windows/macOS 장비에서 확인 못 함.

---

## P0

| # | 요구 | 구현 | 검증 |
|---|---|---|---|
| 1 | 전원 차단·강제 종료 시 독립 복구 | 프로그램 폴더 밖 복구 에이전트 신설: Windows `csp-agent.js`(WSH JScript, 로그인 `logon` + 작업 스케줄러 5분 `watch`), macOS `csp-agent.sh`(LaunchAgent `run`). 설치 폴더·`.prev`·`.new`·`.failed`·트랜잭션(`txn.ini`/`txn.conf`)을 보고 정상 버전 복원, 결과를 `recovery.ini` 로 남겨 관리자 화면에 표시 | 단위: Windows 단계별 전원 차단 행렬 7종(extracting·swap_old 2종·swap_new·restoring·반쯤 지워진 폴더·정상 버전 없음), macOS 실제 bash로 apply/rollback 단계별 SIGKILL 4종. **실제 Windows/macOS 미검증** |
| 2 | 모든 실패 경로에서 복원 결과 검증 | NSIS 교체 후·원복 후 파일 크기 검증(`integrity.ini`), 원복 검증 실패 시 종료 코드 4. 에이전트도 복원 뒤 동일 검증, 손상된 `.prev` 는 복원에 쓰지 않음 | 단위(원복 검증·손상 감지·폴더 잠금 재시도). NSIS 는 컴파일만 확인, **실행 미검증** |
| 3 | 설치 동시 실행 방지·종료 코드 | 뮤텍스 `Local\ClinicSignagePlayerSetup` + `installer.lock`(PID·시각, 죽은 잠금 정리). 종료 코드 0/2/3/4/5/6 표준화, 플레이어가 코드별 사유 기록 | 단위(잠금 보유 시 5), E2E(`installer_busy` → 재시도). NSIS 뮤텍스 **미검증** |
| 4 | 설치 실행 확인 후에만 플레이어 종료 | 설치기/에이전트가 nonce 를 `installer.started` 에 쓴 것을 확인한 뒤 종료. 시간 초과·조기 종료 코드면 계속 송출하고 재시도(최대 3회) | 단위, E2E(시작 안 됨 → 계속 송출 → 정상 시작 후 종료) |
| 5 | 명령 ID·결과 영속, 재시작 반복 방지 | `commands.json`(최근 50개): received → running → done/failed, 서버 확인(ack)까지 결과 재전송. 같은 ID 재전달 시 재실행 없이 결과만 재보고. 서버도 재시작 명령은 1회만 전달(1.2.2 PC 보호) | 단위, E2E(같은 ID 3회 이상 전달 → 1회 실행, 재시작 후에도 재실행 안 함), DB |
| 6 | 영상 미재생 오류 상태를 성공 처리 안 함 | 성공 조건: ① 실제 재생 2분 ② 웹 플레이어가 "재생 기대 없음" 명시 + 로컬 디코딩 자가 시험 ③ 연결 코드 화면 + 자가 시험. 오류·멈춤·무응답 화면은 기한(15분) 후 복구 | 단위, E2E(깨진 플레이어 → 성공 아님 → 복구 / 진료 종료 화면 + 자가 시험 → 성공) |
| 7 | 이전 정상 버전 72시간 보존·안전한 자동 복구 | 성공 후 `prevKeepUntil` 72시간, 복구 전 이전 버전 SHA-256 설치 기록 대조, 손상 시 복구하지 않고 현재 버전 유지 | 단위, E2E(72시간 보존 확인, 손상 시 `rollback_unavailable:previous_damaged`) |

## P1

| # | 요구 | 구현 | 검증 |
|---|---|---|---|
| 8 | 설치 직전 매니페스트 재검증 | 설치 직전 다시 받아 만료·철회·중지·배포 비율·병원 목록·정책·파일 sha512/크기 변경 확인. 서버 연결 안 되면 설치 보류 | 단위, E2E(다운로드 후 철회 → 설치 취소) |
| 9 | release_sequence·key_epoch | PC가 본 최고 sequence 저장, 낮으면 `manifest_replay`. 키 목록에 epoch, `min_key_epoch` 로 예전 키 폐기. `make-update-manifest.js --sequence/--min-key-epoch`, `keygen.js` epoch 인자 | 단위, E2E(예전 서명본 재전송 거부·다운로드 안 함) |
| 10 | 복구용 설치파일·macOS staged 앱 재검증 | 설치 직전 내려받은 파일 sha512 재계산. macOS `.update.app` 은 준비 표시 + 파일 기록과 대조 후에만 교체, 이전 버전도 기록과 대조 | 단위 |
| 11 | 오프라인 연장 최대 기한·로컬 검증 분리 | 오프라인 연장 최대 24시간. 기한 도달 시 자가 시험 성공이면 `local_only` 성공(관리자 화면 경고), 아니면 복구 | 단위, E2E |
| 12 | Windows 감시: 사용자 SID·세션·경로 | 에이전트가 WMI `GetOwnerSid`·`SessionId`·`ExecutablePath`로 같은 사용자·같은 세션·설치 경로만 인정 | 단위(가짜 WMI). **실제 WMI 미검증** |
| 13 | macOS LaunchAgent 즉시 반영 | `agent.conf`(AUTOSTART, APP_PATH)를 에이전트가 실행 때마다 읽음. 설정 변경 시 plist 갱신 + `launchctl bootout/bootstrap` | 단위(실제 bash). **실제 launchctl 미검증** |
| 14 | 비밀키·배포 매니페스트 절차 문서화 | OPERATIONS.md §3·§5 (보관, 배포 기록, sequence 규칙, 키 교체·유출 대응) | 문서 |
| 15 | 다운로드 스트림 오류·디스크 부족·백신 차단 | 스트림 오류 → `download_interrupted`·이어받기, 크기 초과 차단, ENOSPC → `disk_full`, EPERM/EACCES/EBUSY → `file_blocked_by_security_software`, 다운로드 후 파일 삭제·변경 감지 | 단위, E2E(다운로드 중 연결 끊김 → 재생 지속 → 이어받기 완료 / 설치 차단 → 실패 기록·재생 지속) |

## P2

| # | 요구 | 구현 | 검증 |
|---|---|---|---|
| 16 | 마지막 요청 / 마지막 성공 분리 | 서버 상태에 두 시각 분리, 관리자 화면 표시 | DB, 관리자 UI 테스트 |
| 17 | 웹 플레이어 명시적 재생 상태 | `window.__CLINIC_SIGNAGE_PLAYER_STATE__`: playing·emergency·idle_closed·paused·no_content·transition·error·loading·revoked + `expects_playback`. 감시 장치는 정상 대기를 장애로 보지 않음 | 단위, E2E(일시정지 → `paused` → 25초간 조치 없음 → 해제 후 재생) |
| 18 | 긴급 영상 중 정기 새로고침·자동 업데이트 방지 | 긴급 송출 중 정기 새로고침 10분씩 연기, 업데이트 설치 보류 | 단위(설치 보류). 정기 새로고침 연기는 코드 반영, 전용 자동 테스트 없음 |
| 19 | 최초 보고 INSERT 경쟁 제거 | `INSERT … ON CONFLICT` | DB(12개 동시 최초 보고 → 오류 0, 행 1. 1.2.2 함수는 같은 시험에서 실패 — 음성 대조) |
| 20 | 유효 명령 결과만 보고 간격 예외 | 대기 중 명령 ID와 일치하는 결과일 때만 10초 제한 예외 | DB |
| 21 | TV 키 ↔ 관리 기기, 명령 대상 지정 | 연결 코드로 연결한 기기(`display_pairing_owner`)만 관리 기기, 명령에 대상 기기 기록, 다른 기기에는 전달 안 함, `device_managed` 반환·표시 | DB, 관리자 UI 테스트 |
| 22 | 명령 상태 구분 | pending → delivered → received → running → done/failed/expired/superseded (+ 오류) | DB, 관리자 UI 테스트 |
| 23 | 브라우저·설치형 호환 | 1.2.2 보고 형식 그대로 수용, 브라우저 플레이어 경로 변경 없음 | DB(1.2.2 테스트 그대로 통과), E2E(실제 player.html) |
| 24 | 버전 표기와 리소스 리비전 분리, Supabase 동봉 파일 오프라인 캐시 | `CLINIC_SIGNAGE_ASSET_REV=2`, `?v=2.36.9&r=2`, 서비스워커 캐시 이름에 리비전, `vendor/supabase-js-2.118.0.umd.js` 셸 캐시 필수 항목, 배포 리비전이 높으면 새로고침 | `check-release.js`, E2E(asset_rev 전달) |

## P3

| # | 요구 | 구현 | 검증 |
|---|---|---|---|
| 25 | 병원 단위 단계 배포·긴급 중지 | 매니페스트 `site_allowlist`(`--sites`), `halt`, `revoked_versions`. 서버 `desktop_update_policy`(전체/병원 hold·max_version) → 보고 응답으로 PC에 즉시 반영, 대기 중 설치 취소 | 단위, DB |
| 26 | 관리자 화면 장애·복구 상태 | 명령 상태·오류, 관리 기기 여부, 에이전트 복구 결과, 이전 버전 보존 기한, 현재 버전 철회, 자가 시험 실패, 정책 중지, local_only 경고, 검증 중 재시작 횟수 | 관리자 UI 테스트 |
| 27 | 로그 회전·리소스 | 에이전트 256KB×2, 설치 512KB×2, 플레이어 1MB×4, 명령 기록 50개 | 단위 |
| 28 | 전체 테스트 | 아래 "테스트 결과" | — |
| 29 | 강제 종료·전원 차단·폴더 잠금·네트워크 장애 회귀 테스트 | 에이전트 단위 테스트(전원 차단 행렬·폴더 잠금·동시 실행), E2E(다운로드 중 강제 종료·네트워크 끊김·설치기 무응답/동시 실행/차단·부팅 반복·오프라인 검증) | — |
| 30 | 미검증 명시 | 아래 "미검증" | — |

---

## 테스트 결과 (2026-12-02, 리눅스 x64)

| 구분 | 결과 |
|---|---|
| 설치형 단위 테스트 (`npm test`) | **74 / 74 통과** |
| 설치형 E2E (실제 Electron 33 + Xvfb, 실제 player.html·서비스워커·Cache Storage·`<video>`) | **21 / 21 통과** |
| DB 새 설치 (`schema.sql`) | db-check 0행, 1.2.2·1.2.3 DB 테스트, 동시 최초 보고 통과 |
| DB 업그레이드 2.36.9 → 1.2.2 → 1.2.3(2회 실행) | 병원·TV·영상·재생목록·관리자·그룹·설정 8개 표 스냅샷 동일, db-check 0행, DB 테스트·동시 보고 통과 |
| 기존 DB 테스트 (site-catalog, video-delete) | 통과 |
| 저장소 스크립트 테스트 `scripts/test-*.js` 13개 | 통과 (DB 필요 2개는 PostgreSQL 지정 시 실행) |
| `scripts/check-release.js` | Deployment consistency OK: 2.36.9 |
| Windows 설치파일 빌드 (electron-builder + makensis 3) | 성공 — NSIS 스크립트 컴파일·에이전트 포함 확인 |
| macOS zip 빌드 (x64, arm64) | 성공 (서명 없음) |

## 미검증 (실제 장비 필요 — OPERATIONS.md §7 점검표)

- Windows 실제 실행: NSIS 설치기(교체·원복·뮤텍스·종료 코드), JScript 에이전트(WSH·WMI SID/세션 판별·작업 스케줄러 XML 등록·HKCU Run), 실제 전원 차단·폴더 잠금·Defender 격리. 이 환경에서 Wine 이 동작하지 않아 설치기 실행 불가 — 로직은 같은 소스를 가짜 Windows 호스트로 돌린 단위 테스트로만 확인
- macOS 실제 실행: LaunchAgent 등록/해제(`launchctl`), App Translocation, 자동 업데이트 후 Gatekeeper, ad-hoc 재서명
- 1.2.2 → 1.2.3 자동 업데이트 경로 (지원하지 않음 — 수동 설치로 전환)
- 다중 모니터 실제 장비
- 실제 Supabase(RLS·PostgREST)·Vercel·R2, GitHub Actions 워크플로
- 수일 이상 장기 연속 운영(메모리·로그·GPU)
- macOS zip 서명·공증 없음, Windows 코드서명 없음

## 주요 변경 파일 (1.2.3)

- 설치형: `build/installer.nsi`(재작성), `src/agent/csp-agent.js`·`csp-agent.sh`(신규), `src/lib/{updater,update-manifest,installers,integrity,commands,reporter,watchdog,supervisor,kvfile}.js`, `src/main.js`, `src/preload.js`, `src/selftest.{html,js,mp4}`(신규), `src/update-keys.json`(epoch), `build/{make-update-manifest,keygen}.js`, `test/unit/*`, `test/e2e/*`, `OPERATIONS.md`, `README.md`, `package.json`(1.2.3)
- 웹: `js/version.js`, `js/boot.js`, `js/player.js`, `js/hospital.js`, `player.html`, `player-sw.js` (버전 표기 2.36.9 유지)
- DB: `supabase/v2.36.9-desktop-player-1.2.3.sql`(신규), `supabase/schema.sql`(끝에 동일 반영), `scripts/db-check.sql`
- 테스트: `scripts/test-desktop-player-1.2.3-db.sql`, `scripts/test-desktop-player-db-concurrency.js`, `scripts/test-desktop-player-upgrade-db.js`(신규), `scripts/test-desktop-admin-ui.js`, `scripts/test-video-delete-scoped.js`, `scripts/check-release.js`

## 적용 순서

1. 운영 DB 백업
2. `v2.36.9-desktop-player-1.2.2.sql`(미적용 시) → `v2.36.9-desktop-player-1.2.3.sql`
3. 웹 저장소 배포 (`check-release.js` OK 확인)
4. 시험 PC에 `ClinicSignageSetup-1.2.3.exe` / mac zip 설치 → OPERATIONS.md §7 점검
5. 나머지 PC는 1.2.3 설치파일을 원격으로 한 번 실행 (1.2.2 자동 업데이트 대상 아님)
6. 이후 버전(1.2.4~)부터 서명 매니페스트로 단계 배포
