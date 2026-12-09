# Clinic Signage Player 1.2.12 (Windows / macOS 설치형)

웹 플레이어(`player.html?key=TV키`)를 전체화면으로 띄우는 설치형 앱. 병원 PC에 **한 번 설치한 뒤 방문 없이 장기간 무인 운영**하는 것이 목표다.
설치·업데이트·복구·서명 키 운영 절차는 [OPERATIONS.md](OPERATIONS.md) 를 본다. 설치파일은 GitHub Actions 태그 게시로만 배포한다 (§3).

## 역할 분담

| 구분 | 담당 | 갱신 방법 |
|---|---|---|
| 웹 콘텐츠 (player.html/js, 영상 목록, 오프라인 캐시) | 웹 플레이어 + 서비스워커 | Vercel 배포 → TV가 `player-release.json`(버전·리소스 리비전) 확인 후 영상 경계에서 새로고침 |
| 프로그램 (Electron 실행 파일) | 이 앱의 자동 업데이트 | 서명된 매니페스트를 R2 에 게시 → 웹 `/desktop-update/manifest.json` 으로 전달 → PC가 내려받아 설치 |
| 설치 상태 복구 | 프로그램 폴더 밖의 복구 에이전트 | 설치 프로그램이 배치 (Windows JScript / macOS bash) |

## 기능

| 기능 | 내용 |
|---|---|
| 자동 실행 | Windows: 로그인 시 에이전트 `logon`(HKCU Run) + 작업 스케줄러 5분 `watch`. macOS: LaunchAgent → 에이전트 `run`. 자동 실행 설정·앱 위치 변경 즉시 반영 |
| 설치 트랜잭션 복구 | 설치 중 전원 차단·강제 종료 시 에이전트가 설치 폴더·`.prev`·`.new`·트랜잭션 상태를 보고 정상 버전을 복원하고 검증 |
| 실제 재생 감시 | 웹 플레이어의 명시적 상태(재생·긴급·진료 종료·일시정지·영상 없음·전환·오류) + `<video>` 재생 시간 증가 확인. 멈춤 → play/ended 재전송 → 다시 열기 → 창 재생성 → 프로그램 재시작(1시간 1회) |
| 정기 새로고침 | 매일 04:00~04:30. 서비스워커 유지, 서버에 닿지 않거나 **긴급 영상 송출 중이면 연기**, 영상 경계에서 실행 |
| 오프라인 | 끊긴 동안 캐시 영상 계속 재생, 복구 즉시 동기화. Supabase 라이브러리도 오프라인 캐시에 포함 |
| 모니터 | 송출 모니터 기억, 빠지면 창 숨김·다시 꽂히면 복원, 2대 이상이면 포커스 비탈취 모드 |
| 자동 업데이트 | Ed25519 서명 + `release_sequence`(리플레이 방지) + `key_epoch`(키 교체, 서명 키가 빠진 키 목록은 저장 거부), 병원 단위 배포·철회·긴급 중지·서버 정책, sha512 이어받기, 설치 직전 재검증, 설치 시작 확인 후에만 종료, 실제 재생 확인 후 성공, 이전 버전 72시간 보존, 무결성 확인 후 자동 복구 |
| 중앙 관리자 연동 | 5분마다 버전·마지막 요청/성공·재생 상태·업데이트 단계·복구 결과 보고. 명령은 관리 기기에만, ID별 1회 실행, 수신·실행·완료·실패 보고 |
| 저사양 보호 | 로그 회전(플레이어 1MB×4, 에이전트 256KB×2, 설치 512KB×2), 렌더러 메모리 1.2GB 초과 시 다시 열기, GPU 반복 오류 시 가속 끄기, 다운로드 2.5MB/s |
| 보안 | HTTPS만, 외부 이동·팝업 차단, 로컬 화면 전용 IPC |

## 처음 연결 (연결 코드)
1. 설치 후 실행하면 TV 화면에 **6자리 연결 코드** (10분마다 갱신)
2. 병원 관리자 화면 → 디스플레이 → **설치형 플레이어 연결**에 코드 입력
3. "연결되었습니다" 후 송출 시작. 이 PC가 그 TV의 관리 기기가 된다

## 설정 / 종료
- 기본값: **배경 송출** (전체 화면 크기의 일반 창, 항상 위 해제, 마우스 커서 표시). 다른 업무 창을 위에 띄울 수 있다. 실제 Windows 바탕화면에 영상을 삽입하는 방식은 아니다.
- 트레이 → 송출 모드 → 배경 송출 / 전용 송출 / 일반 창. 선택은 재부팅 후에도 유지된다.
- 트레이 → 송출 화면 숨기기 / 다시 표시. 숨기기는 프로그램을 종료하지 않으며, 현재 실행 세션에만 유지된다. 재부팅 또는 앱 재시작 후에는 송출 화면을 복원한다.
- 우측 상단 48px 영역에 0.3초 동안 커서를 올리면 설정·최소화·창 전환·닫기 버튼이 나타난다. 벗어나면 0.5초 뒤 사라진다. 최소화·닫기는 화면만 숨기며 완전 종료는 트레이 → 종료. Esc/F11은 송출 창에 키보드 포커스가 있을 때 일반 창과 전체 화면을 전환한다.
- 기존 TV 연결 및 모니터 설정을 유지한다. 웹/DB 변경 없음.
- 단축키(모니터 1대): 설정 `Ctrl+Shift+F12` · 새로고침 `Ctrl+Shift+R` · 종료 `Ctrl+Shift+Q` (mac은 Cmd)
- 모니터 2대 이상: **작업표시줄/메뉴 막대 아이콘 메뉴** 사용
- 사용자가 종료하면 감시가 다시 켜지 않는다(다음 로그인 때 자동 실행). 비정상 종료만 자동 재실행

## 명령줄
```
--player-url="https://.../player.html?key=UUID"   (https만)
--key=UUID [--base-url=https://signage-lake.vercel.app]
--display-index=N   --no-autostart   --reset   --update-manifest-url=https://...
```

## 파일 위치
| | Windows | macOS |
|---|---|---|
| 프로그램 | `%LOCALAPPDATA%\Programs\ClinicSignagePlayer` (+ `.prev` 72시간 보존, 설치 중 `.new`) | `/Applications/Clinic Signage Player.app` (+ `.Clinic Signage Player.prev.app`, 설치 중 `.Clinic Signage Player.update.app`) |
| 설정·TV 연결·영상 캐시·로그·업데이트 상태·명령 기록 | `%APPDATA%\Clinic Signage Player` | `~/Library/Application Support/Clinic Signage Player` |
| 복구 에이전트 | `%APPDATA%\Clinic Signage Player\agent\csp-agent.js` | `.../Clinic Signage Player/agent/csp-agent.sh` |
| 설치 기록 | `installed\<버전>-<플랫폼>.json` (파일별 SHA-256), `updates\integrity.ini` | 동일 |

## 개발 · 테스트 · 빌드
```
npm ci
npm test                      # 단위: 설정·로그·모니터·재생 감시·업데이트·매니페스트·키 교체·게시 검사·배포 조정·명령·설치기·에이전트
xvfb-run -a npm run test:e2e  # 실제 Electron 시나리오 (ffmpeg 필요)
npm run dist:win              # electron-builder dir + build/win-finish.js (NSIS 필요)
npm run dist:mac              # macOS에서 dmg / 리눅스는 dist:mac-zip (서명 없음)
```
- 업데이트 서명 공개키: `src/update-keys.json` (epoch 1). 비밀키는 저장소에 두지 않는다
- DB 검증(테스트 전용 PostgreSQL): `PGHOST=... node ../scripts/test-desktop-player-upgrade-db.js`
- 게시: 태그 `desktop-vX.Y.Z` → `.github/workflows/desktop-player.yml` (유일한 게시 경로). 배포 범위 조정: `desktop-promote.yml` (재빌드 없음)
- 매니페스트 수동 생성(`build/make-update-manifest.js`)·게시 검사(`build/release-guard.js`)·조정(`build/promote-manifest.js`)은 워크플로가 호출한다


### 1.2.12 복구 키 전환
- 새 서명 키(dasaft-2026-12-recovery, 세대 2)만 신뢰합니다. 기존 키만 가진 PC는 새 설치파일을 한 번 직접 실행해야 합니다.
- 설정과 TV 키를 보존하려면 기존 앱을 제거하거나 AppData를 삭제하지 말고 덮어 설치합니다.
- GitHub Secret CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY는 복구 키의 비밀키를 사용합니다. 비밀키는 저장소 밖에 보관합니다.
- 운영 DB SQL 변경 없음. 기존 게시 매니페스트가 구 키로 서명되었다면 게시 검사가 안전하게 중단되므로 임의 삭제·검증 우회 금지.
