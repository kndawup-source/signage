# Clinic Signage Player 설치 · 업데이트 운영 매뉴얼 (1.2.12)

대상: 병원 PC에 설치형 플레이어를 **한 번 설치하고 방문 없이 운영**하는 운영자.
웹 관리자/웹 플레이어 버전 표기는 **2.36.9** 이다. TV 화면 리소스 리비전은 `node scripts/asset-rev.js bump` 로만 올린다.

> 이 문서에서 **[미검증]** 표시는 실제 Windows/macOS 장비에서 아직 확인하지 못한 동작이다. 첫 배포 전에 시험 PC 1대로 확인한다 (§7).

---

## 0. 한 번만 준비할 것 (운영 서버 쪽)

| 순서 | 할 일 | 비고 |
|---|---|---|
| 1 | 운영 DB 확인 | `scripts/db-check.sql` 결과 0행, `scripts/check-stability-129.sql` 전부 true. 1.2.12 는 **SQL 변경 없음** |
| 2 | 웹 배포 (Vercel) | `node scripts/check-release.js` OK 후 배포 → `node scripts/check-live.js`. 웹 `/desktop-update/manifest.json` 은 `/api/desktop-manifest` 가 R2 에서 읽어 전달한다 |
| 3 | **업데이트 서명 비밀키 보관** | §5. 분실하면 설치된 PC에 새 버전을 보낼 수 없다(현장 재설치) |
| 4 | R2 버킷 공개 주소 | 설치파일 다운로드용. GitHub `vars.UPDATE_DOWNLOAD_BASE_URL` |
| 5 | GitHub Secrets | `CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` — **웹(Vercel)과 같은 버킷** |
| 6 | (권장) 승인 절차 | Settings → Environments → `desktop-release` → Required reviewers. 게시·배포 조정 전에 승인 요청이 온다 |

---

## 1. Windows PC 설치

### 1-1. 설치 전 PC 설정 (무인 운영 필수)
- **자동 로그인**(`netplwiz` 또는 Sysinternals *Autologon*): 정전·Windows 업데이트 재부팅 후 로그인해야 플레이어와 복구 에이전트가 동작한다
- 전원 옵션: 절전·디스플레이 끄기 "안 함", 화면 잠금/화면 보호기 끄기, Windows 업데이트 사용 시간 = 진료 시간
- 백신 예외(권장): `%LOCALAPPDATA%\Programs\ClinicSignagePlayer*` (설치 폴더와 `.new`/`.prev`), `%APPDATA%\Clinic Signage Player`
- **Windows Script Host 가 켜져 있어야 한다** (복구 에이전트 = `wscript.exe` 로 실행하는 JScript). 기업 보안 정책으로 WSH 를 막은 PC는 자동 복구가 동작하지 않는다 → 관리자 화면에 `복구 에이전트 없음` 표시
- 표준 사용자 계정으로 충분 (관리자 권한 불필요)

### 1-2. 설치
- `ClinicSignageSetup-<버전>.exe` 실행 → 설치 → 마침
- 코드서명이 없어 "Windows의 PC 보호" 창이 뜨면 **추가 정보 → 실행** (최초 1회)
- 무인/대량 설치: `ClinicSignageSetup-<버전>.exe /S /KEY=TV키` 또는 `/S /URL=https://signage-lake.vercel.app/player.html?key=TV키`
- 설치가 하는 일: 프로그램 폴더 교체, `%APPDATA%\Clinic Signage Player\agent\csp-agent.js` 복구 에이전트 배치, 로그인 실행(HKCU Run → 에이전트 `logon`), 작업 스케줄러 `ClinicSignagePlayerWatchdog` (5분마다 에이전트 `watch`)

### 1-3. 연결
1. TV 화면에 6자리 연결 코드가 나온다
2. 병원 관리자 화면 → 디스플레이 → **설치형 플레이어 연결**에 코드 입력
3. 몇 초 뒤 송출 시작. 이 PC가 그 TV의 **관리 기기**가 되고, 원격 명령은 이 기기에만 전달된다

### 1-4. 모니터가 2대(업무용 + TV)인 PC
- 트레이 아이콘 → 설정 열기 → 고급 설정 → **출력 화면**에서 TV 선택
- 송출 창은 포커스를 가져가지 않고 작업표시줄에 나타나지 않는다 → **트레이 메뉴** 사용
- TV 케이블이 빠지면 창을 숨기고, 다시 꽂히면 원래 TV에 복원

### 1-5. 설치 후 확인
- 관리자 화면 TV 상태 → **설치형 플레이어**: `v1.2.12 · Windows`, `마지막 성공 n초 전`, `영상 재생 확인`, `관리 기기`
- 작업 스케줄러에 `ClinicSignagePlayerWatchdog` (5분) 등록, `%APPDATA%\Clinic Signage Player\agent\csp-agent.js` 존재

---

## 2. macOS 설치

- zip을 풀어 앱을 **/Applications**(송출 계정이 관리자가 아니면 `~/Applications`)로 옮긴 뒤 실행. 다운로드 폴더에서 바로 실행하면 자동 업데이트가 꺼진다(`app_translocated_move_to_applications`)
- 애플 실리콘: `mac-arm64`, 인텔: `mac-x64`
- **이번 zip은 리눅스에서 빌드되어 서명이 없다.** 처음 한 번 터미널에서:
  ```
  xattr -dr com.apple.quarantine "/Applications/Clinic Signage Player.app"
  codesign --force --deep -s - "/Applications/Clinic Signage Player.app"
  ```
- 자동 실행: `~/Library/LaunchAgents/com.dasaft.clinicsignage.player.plist` → 앱 밖의 복구 에이전트 `~/Library/Application Support/Clinic Signage Player/agent/csp-agent.sh run` 을 실행(설치 상태 복구 후 앱 실행, 비정상 종료 시 재실행). 설정 화면의 자동 실행 켜기/끄기·앱 위치 변경은 `agent.conf` 와 LaunchAgent 에 **즉시** 반영된다
- 시스템 설정: 자동 로그인, 디스플레이 잠자기 "안 함", 잠금 화면 해제

---

## 3. 새 버전 배포 (프로그램 자동 업데이트)

게시 경로는 **하나**다. 설치파일은 태그 또는 main 수동 실행에서 게시 선택 시에만 게시되고, 배포 범위 조정은 재빌드 없이 다시 서명만 한다.

| 워크플로 | 언제 | 하는 일 |
|---|---|---|
| `desktop-player` | push·PR (TV 화면·설치형 소스 변경 시) | 단위 + Electron E2E 테스트 |
| `desktop-player` | 태그 `desktop-vX.Y.Z` | 테스트 → Windows·macOS 빌드 → 게시 검사 → R2 업로드·대조 → 서명 매니페스트 게시 → 웹 주소 확인 → GitHub Release(기록) |
| `desktop-promote` | 수동 (main) | 게시된 매니페스트 검증 → 배포 비율·병원·중지·철회·만료만 바꿔 다시 서명 → R2 게시 → 웹 주소 확인 |
| `web-checks` | 웹·SQL 변경 시 | 배포 일관성·웹 테스트 + 실제 PostgreSQL(빈 DB·업그레이드·구조 점검·DB 테스트) |

### 3-1. 새 버전 게시
1. `desktop-player/package.json`(+ lock), `build/installer.nsi`, `src/main.js` 머리말 버전을 올린다 (`node scripts/check-desktop-source.js` 가 일치 확인)
2. main 에 병합해 `desktop-player` 테스트 통과 확인
3. 시험 PC 에 수동 실행(Actions → desktop-player → Run workflow → Artifacts)으로 §7 점검
4. Actions → desktop-player → Run workflow → 자동 업데이트 게시 체크 → 실행 (배포 비율 0%, 태그 불필요). 태그 게시도 지원한다.

게시 단계가 거부하는 경우: 태그 커밋이 main 에 없음 / 태그와 package.json 버전 불일치 / **이미 게시된 버전 이하** / R2 `desktop/X.Y.Z/` 에 파일이 이미 있음 / 테스트·Windows 빌드 실패.
첫 게시 배포 비율은 `vars.DESKTOP_INITIAL_ROLLOUT` (기본 **0** = 아무 PC도 설치하지 않음). macOS 빌드가 실패하면 Windows 만 게시하고 Mac PC 는 현재 버전을 유지한다.

> 같은 버전을 다시 빌드해 올리지 않는다. 빌드할 때마다 설치파일 해시가 달라져 같은 버전 번호에 다른 프로그램이 섞인다. 고칠 것이 있으면 버전을 올린다.

### 3-2. 단계적 배포 (desktop-promote)
Actions → **desktop-promote** → Run workflow (main). 지정하지 않은 항목(`keep`)은 유지된다.

| 단계 | rollout | sites | 확인 |
|---|---|---|---|
| 1. 시험 병원 | `100` | `<시험병원 id>` | 관리자 화면에서 그 병원 PC 가 새 버전·영상 재생 확인·업데이트 `성공(재생 확인)` 인지 24시간 |
| 2. 소수 병원 | `100` | `<id>,<id>,<id>` | 같음 |
| 3. 전체 일부 | `10` → `50` | `all` | 실패·복구 보고 없는지 |
| 4. 전체 | `100` | `keep` | |

- 문제 발생: `halt: on` (설치 대기 중인 PC 도 취소) 또는 `revoke: X.Y.Z` → 원인 수정 후 **더 높은 버전**을 새로 게시
- 매니페스트 유효 기간 기본 365일. 만료되면 PC 는 업데이트만 멈추고 송출은 계속한다 (promote 를 한 번 실행하면 갱신)
- 모든 매니페스트는 R2 `desktop-update/history/` 에 보관된다

### 3-3. 옵션 의미 (참고)
| 항목 | 의미 |
|---|---|
| `release_sequence` | 게시·조정마다 자동으로 이전보다 큰 값. PC 는 받은 최고 값보다 낮은 매니페스트를 `manifest_replay` 로 거부 |
| rollout | 0~100. PC별 고정 값으로 나눈다 (같은 PC 는 항상 같은 쪽) |
| sites | 이 병원들에만 배포 (병원 id = `sites.id`). `all` 이면 해제 |
| revoke | 철회. 아직 설치 안 한 PC 는 받아 둔 파일을 지우고 설치하지 않는다 |
| halt | 전체 긴급 중지 |

### 3-4. PC가 업데이트하는 방식
| 단계 | 동작 |
|---|---|
| 확인 | 시작 3~15분 뒤, 이후 6시간(±30분)마다. 관리자 **업데이트 확인** 으로 즉시 |
| 검증 | Ed25519 서명, `key_epoch`, `release_sequence`(역행 거부), 만료일, 철회·중지, 병원 목록, 배포 비율, 서버 정책(§3-5) |
| 다운로드 | 2.5MB/s 제한, 끊기면 이어받기(Range), 크기 초과·sha512 불일치 시 폐기, 디스크 여유 1GB(또는 파일 4배) 미만이면 받지 않음, 내려받은 뒤 백신이 지우거나 바꾸면 `file_removed_after_download` |
| 설치 시점 | ① 관리자 **지금 업데이트** ② 영업시간 외·일시정지·연결 코드 화면 ③ 설치 시각(기본 03~05시) — 모두 **재생 중인 영상이 끝나는 순간**(최대 10분 대기). **긴급 영상 송출 중에는 설치하지 않는다** |
| 설치 직전 | 매니페스트를 다시 받아 만료·철회·중지·배포 비율·파일 변경 확인, 받은 파일 sha512 재확인. 서버에 닿지 않으면 설치를 미룬다 |
| 설치 시작 | 설치 프로그램을 실행하고 **시작 신호(nonce)를 확인한 뒤에만** 플레이어를 종료한다. 이미 다른 설치가 실행 중(`installer_busy`)이거나 30초 안에 시작하지 않으면(`installer_start_timeout`) 플레이어는 계속 송출하고 10분 뒤 다시 시도(최대 3회) |
| 교체 | Windows: `INST.new` 에 풀기 → 기존 `INST` → `INST.prev` → `INST.new` → `INST` → 파일 크기 검증 → 실행. 각 단계를 `updates\txn.ini` 에 기록. macOS: 미리 풀어 검증한 `.update.app` 을 에이전트가 교체 |
| 새 버전 검증 | 아래 중 하나여야 성공: ① 실제 영상 재생 시간이 2분 연속 증가 ② 플레이어가 "재생 기대 없음"(진료 종료·일시정지·영상 없음)을 명시 + 로컬 디코딩 자가 시험 성공 ③ 연결 코드 화면 + 자가 시험 성공. **오류 화면·멈춘 영상·응답 없는 화면은 성공이 아니다** |
| 오프라인 | 서버에 닿지 않는 동안 검증 기한을 연장하되 **최대 24시간**. 그때까지 재생이 확인되지 않으면 자가 시험 성공 시 `로컬 검증만 성공`(관리자 화면 경고), 실패 시 이전 버전 복구 |
| 복구 | 새 버전이 3번 넘게 재시작되거나 검증 기한(15분)을 넘기면 이전 버전으로 복구. 복구 전에 이전 버전 파일 무결성을 확인하고, 손상됐으면 복구하지 않고 현재 버전 유지(`rollback_unavailable`). 복구한 버전은 7일간 재설치 안 함 |
| 보존 | 성공 후에도 이전 정상 버전(`.prev`)을 **최소 72시간** 보존한 뒤 정리 |
| 설치 실패 | 교체 중 실패하면 기존 폴더를 되돌리고 검증 후 기존 버전 재실행, 그 버전은 24시간 재시도 안 함 |

### 3-5. 긴급 중지 (서버 정책 — 매니페스트 재배포 없이 즉시)
Supabase SQL Editor 에서:
```sql
-- 전체 중지 (설치 대기 중인 PC도 다음 보고(최대 5분) 때 취소)
insert into public.desktop_update_policy(scope, hold, note) values ('global', true, '1.2.10 문제 조사')
  on conflict (scope) do update set hold = excluded.hold, note = excluded.note, updated_at = clock_timestamp();
-- 특정 병원만 중지
insert into public.desktop_update_policy(scope, hold) values ('<병원 id>', true)
  on conflict (scope) do update set hold = true, updated_at = clock_timestamp();
-- 최고 허용 버전 제한 (그보다 높은 버전은 받지 않음)
insert into public.desktop_update_policy(scope, max_version) values ('global', '1.2.9')
  on conflict (scope) do update set max_version = excluded.max_version, updated_at = clock_timestamp();
-- 해제
delete from public.desktop_update_policy where scope = 'global';
-- 현재 정책
select * from public.desktop_update_policy;
```
(관리자 세션에서는 RPC `admin_set_desktop_update_policy(scope, hold, max_version, note)` 로도 같은 일을 한다.)
- 매니페스트로도 중지할 수 있다: GitHub Actions → **desktop-promote** → `halt: on` 또는 `revoke: 1.2.10` (재빌드 없이 다시 서명)
- 이미 설치된 PC를 되돌리려면 문제를 고친 **더 높은 버전**을 배포한다 (낮은 버전은 받지 않는다)
- R2 의 `desktop-update/manifest.json` 을 지워도(404) 설치된 버전은 그대로 동작한다 (관리자 화면: 자동 업데이트 미설정)

---

## 4. 복구 에이전트와 설치 트랜잭션

| 항목 | Windows | macOS |
|---|---|---|
| 에이전트 | `%APPDATA%\Clinic Signage Player\agent\csp-agent.js` (wscript, JScript) | `~/Library/Application Support/Clinic Signage Player/agent/csp-agent.sh` |
| 실행 시점 | 로그인(`logon`) · 작업 스케줄러 5분(`watch`) · 플레이어의 복구 요청(`rollback`) | LaunchAgent(`run`) · 플레이어의 설치/복구 요청(`apply`/`rollback`) |
| 트랜잭션 | `updates\txn.ini` (UTF-16) | `updates/txn.conf` |
| 설정 | `agent\agent.ini` (AUTOSTART, INSTDIR) | `agent/agent.conf` (AUTOSTART, APP_PATH) |
| 잠금 | 뮤텍스 `Local\ClinicSignagePlayerSetup` + `updates\installer.lock` | `updates/installer.lock.d` |
| 로그 | `updates\agent.log` (256KB 회전), `updates\install.log` (512KB 회전) | `updates/agent.log` (256KB 회전) |

에이전트가 보는 것: 설치 폴더 `INST`, `INST.prev`, `INST.new`, `INST.failed` 와 트랜잭션 상태. 설치 도중 전원이 꺼져도 다음 로그인/5분 감시 때
- `INST` 가 온전하면 그대로 두고 남은 임시 폴더만 정리
- `INST` 가 없거나 깨졌으면 `.prev` → 원래 위치 (이동 후 `integrity.ini` 의 파일 크기로 검증)
- 결과를 `updates\recovery.ini`(mac `recovery.conf`) 에 남기고 → 플레이어가 다음 보고에 실어 관리자 화면에 `자동 복구됨` 으로 표시

Windows 감시(`watch`)는 플레이어 프로세스를 **같은 사용자 SID·같은 세션·설치 경로의 실행 파일**로만 판별한다 (다른 계정·다른 경로의 같은 이름 프로세스는 무시).

종료 코드
| 코드 | 설치 프로그램 (NSIS) | 에이전트 |
|---|---|---|
| 0 | 성공 | 정상 |
| 2 | 설치 실패 → 기존 버전 복원·재실행 | (mac apply) 설치 실패, 기존 유지 |
| 3 | — | 복구 불가/실패, 기존 유지 |
| 4 | 복원 검증 실패 | 원복 검증 실패 |
| 5 | 다른 설치/복구 진행 중 | 다른 작업 진행 중 |
| 6 | 인자 오류 | 인자 오류 |

---

## 5. 서명 키 운영

### 5-1. 보관
- 비밀키 `clinic-signage-update-private.pem` 은 **저장소·메일·메신저에 두지 않는다**
- 보관처 2곳: ① 비밀번호 관리자(또는 암호화 USB) ② GitHub Secret `CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY` (PEM 전체). 오프라인 백업 1개 추가 권장
- 키 id·epoch 는 `src/update-keys.json` 에 공개키와 함께 있다 (현재 epoch 1)

### 5-2. 배포 기록
게시·조정한 매니페스트는 R2 `desktop-update/history/<sequence>-<버전|promote>.json` 에 자동 보관된다. GitHub Release 에도 매니페스트가 첨부된다.

### 5-3. 키 교체 (유출 의심·정기 교체)
1. `node desktop-player/build/keygen.js <새-key-id> 새비밀키.pem 2` → 출력된 공개키 항목(epoch 2)
2. `{"keys":[기존키(epoch 1), 새키(epoch 2)]}` 파일을 만들어, 새 버전 게시 때 `make-update-manifest.js --trusted-keys 파일` 로 **기존 키로 서명**해 배포 → PC 들이 새 키를 신뢰
3. 관리자 화면에서 전 PC 가 그 버전 이상이 된 것을 확인
4. `src/update-keys.json` 을 새 키로 바꾼 버전을 **새 키로 서명**하고 `--min-key-epoch 2` 로 배포 → 이후 epoch 1 키 서명은 거부
- **보호 장치 (1.2.10):** 키 목록에 *그 매니페스트를 서명한 키*가 없으면 생성기는 서명을 거부하고, PC 는 목록을 저장하지 않는다. 잘못된 목록 한 번으로 전체 PC 가 업데이트를 못 받게 되는 일을 막는다. 1.2.9 이하 PC 에는 이 보호가 없으므로 **키 교체는 전 PC 가 1.2.10 이상이 된 뒤** 진행한다
- 유출 시: 2~4를 바로 진행하고, 그 사이 `desktop_update_policy` global hold 로 설치를 막아 둔다
- promote 는 키 목록을 다시 내보내지 않는다 (키 교체는 새 버전 게시로만)

---

## 6. 관리자 화면 (병원 관리자 → TV → TV 상태 확인 → 설치형 플레이어)

| 항목 | 의미 |
|---|---|
| 프로그램 | 버전 · 운영체제 · 관리 기기 여부(그 TV에 연결된 PC인지) |
| 연결 | 마지막 요청 / **마지막 성공** 시각 분리 표시 (12분 넘게 성공 없으면 "응답 없음") |
| 재생 상태 | 재생 중 / 긴급 영상 / 진료 종료 대기 / 일시정지 / 영상 없음 / 전환 중 / 오류 — 웹 플레이어가 직접 알려 준 상태 |
| 업데이트 | 최신 · 내려받는 중 n% · 설치 대기 · 설치 후 확인 중(재시작 n회) · 성공(재생 확인 / 로컬 검증만) · 실패(이유) · 복구 중 · 이전 버전으로 복구됨 · 중지됨(정책) · 현재 버전 철회됨 |
| 복구 | 에이전트 자동 복구 결과, 이전 버전 보존 기한 |
| 명령 | 대기 → 전달됨 → 수신 → 실행 중 → 완료/실패/만료/대체됨 (오류 메시지 포함) |
| 버튼 | 새로고침 · 프로그램 재시작 · 업데이트 확인 · 지금 업데이트 — **관리 기기에만** 다음 보고 때(최대 5분) 전달 |

- 같은 명령 ID 는 PC에서 한 번만 실행된다 (`commands.json` 에 기록 — 재시작 후 다시 받아도 재실행 안 함)
- 브라우저 송출 TV에는 이 칸이 나타나지 않는다. 기존 선택 TV 새로고침(웹 기능)은 그대로 동작

---

## 7. 실제 장비 점검표 (첫 배포 전 시험 PC에서) [미검증 항목]

Windows 10/11 시험 PC 1대
- [ ] 현재 버전 수동 설치 → 송출, 작업 스케줄러·HKCU Run·에이전트 파일 확인
- [ ] 설정 화면 자동 실행 끄기 → 재부팅 후 실행 안 됨 / 켜기 → 실행됨
- [ ] 새 버전 태그 게시(배포 비율 0) → desktop-promote 로 시험 병원만 `sites` 지정 → 자동 업데이트 → 관리자 화면 `성공(재생 확인)`
- [ ] 설치 중 전원 차단: `updates\install.log` 에 `swap_old`/`swap_new` 가 찍히는 순간 전원 버튼 강제 종료 → 재부팅·자동 로그인 후 5분 안에 정상 버전 송출, `자동 복구됨` 표시
- [ ] 설치 중 프로그램 폴더를 탐색기로 열어 둔 상태(폴더 잠금) → 설치 실패 코드 2, 기존 버전 재실행
- [ ] 새 버전 강제 고장(플레이어 주소를 깨진 주소로) → 15분 안에 이전 버전 복구
- [ ] `.prev` 폴더의 파일 하나 삭제 후 고장 유도 → 복구하지 않고 `rollback_unavailable` 표시
- [ ] 다른 Windows 계정으로 같은 PC에 로그인 → 감시가 다른 계정의 플레이어를 자기 것으로 보지 않음
- [ ] 백신(Defender)이 설치파일을 격리할 때 `file_removed_after_download` / `installer_blocked...` 표시

macOS 시험 PC 1대 (서명 없는 zip 기준)
- [ ] /Applications 설치·연결·LaunchAgent 등록, 자동 실행 끄기/켜기 즉시 반영
- [ ] 자동 업데이트(`.update.app` 교체) 성공, 교체 도중 강제 종료(`kill -9` 에이전트) 후 재로그인 시 복구
- [ ] Gatekeeper/서명: 자동 업데이트로 받은 앱이 실행되는지 (ad-hoc 재서명)

---

## 8. 문제 해결

| 증상 | 확인 |
|---|---|
| 설치형 플레이어 칸이 없음 | SQL 1.2.2 미적용, 또는 PC가 1.2.1 이하 |
| 명령 상태·정책 표시가 없음 | SQL 1.2.3 미적용 (`desktop_status_v2`) |
| 응답 없음 | PC 전원·로그인·인터넷. 자동 로그인 미설정이면 재부팅 후 멈춘다 |
| 관리 기기 아님 / 같은 TV 키로 다른 PC 보고 | 한 TV 키를 PC 두 대가 사용. 명령은 연결 코드로 연결한 PC에만 간다 → 다른 PC는 다른 TV로 다시 연결 |
| 자동 업데이트 불가 · not_installed_by_setup | 설치파일 없이 복사한 폴더 → 설치파일로 설치 |
| 업데이트 실패 · manifest_http_404 | 매니페스트 미배포 (정상) |
| · manifest_signature_invalid / key_unknown / key_epoch | 다른 키·폐기된 키로 서명 |
| · manifest_replay | 예전 매니페스트가 게시됨(수동 업로드 등) → desktop-promote 를 한 번 실행해 더 큰 순번으로 다시 서명 |
| · download_http_403/404 | 다운로드 주소가 공개되지 않음 |
| · download_interrupted / download_network | 다운로드 중 연결 끊김 — 다음 확인 때 이어받는다 |
| · disk_space_low / disk_full | 디스크 여유 부족 |
| · file_removed_after_download / file_blocked / installer_blocked_by_security_software | 백신 차단 → 백신 예외(§1-1) |
| · installer_busy / installer_start_timeout | 다른 설치가 진행 중이거나 설치기가 시작되지 않음 → 플레이어는 계속 송출, 자동 재시도 |
| · install_failed:2 / install_interrupted | 교체 실패 → 기존 버전으로 복원됨. `updates\install.log` |
| · rollback_unavailable:previous_damaged | 이전 버전 파일 손상 → 복구하지 않고 현재 버전 유지. 원격으로 최신 설치파일 재설치 |
| 성공(로컬 검증만) | 24시간 동안 서버에 닿지 않아 화면 재생 대신 로컬 디코딩 시험으로 판정. 인터넷 복구 후 재생 확인 |
| 그래픽 가속 오류로 하드웨어 가속을 끄고 실행 중 | GPU 프로세스 반복 종료. 드라이버 업데이트 후 `player-config.json` 의 `disableGpu` 를 false 로 |

로그 (모두 크기 제한·회전)
- 플레이어: `%APPDATA%\Clinic Signage Player\logs\player.log` / `~/Library/Application Support/Clinic Signage Player/logs/player.log` (1MB×4)
- 설치·에이전트: `updates\install.log` (512KB×2), `updates\agent.log` (256KB×2)
- 업데이트 상태: `update-state.json`, 명령 기록: `commands.json` (최근 50개)

---

## 9. 별도 준비가 필요한 사항

| 항목 | 없을 때 | 준비하면 |
|---|---|---|
| Windows 코드서명 인증서 (OV/EV) | 최초 설치 SmartScreen 경고, 일부 백신이 설치파일·에이전트를 차단할 수 있음 (현재 결정: 서명하지 않음) | `win-finish.js` NSIS 단계에 signtool 서명 추가 |
| Apple Developer ID + 공증 | 첫 실행 시 터미널 명령 필요, 자동 업데이트 후 Gatekeeper 동작 [미검증] | macOS 빌드에 서명·공증 Secrets |
| Windows 자동 로그인·전원 설정 | 재부팅 후 송출·복구 안 됨 | PC별 1회 |


### 1.2.12 복구 키 전환
- 새 서명 키(dasaft-2026-12-recovery, 세대 2)만 신뢰합니다. 기존 키만 가진 PC는 새 설치파일을 한 번 직접 실행해야 합니다.
- 설정과 TV 키를 보존하려면 기존 앱을 제거하거나 AppData를 삭제하지 말고 덮어 설치합니다.
- GitHub Secret CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY는 복구 키의 비밀키를 사용합니다. 비밀키는 저장소 밖에 보관합니다.
- 운영 DB SQL 변경 없음. 기존 게시 매니페스트가 구 키로 서명되었다면 게시 검사가 안전하게 중단되므로 임의 삭제·검증 우회 금지.
