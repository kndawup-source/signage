# Clinic Signage 1.2.7 적용 순서
웹 2.36.9 유지 / 설치형 Windows 1.2.7 / 기존 DB 데이터 유지 목적의 추가 마이그레이션.

1. 운영 DB 백업. 테스트 DB에서 supabase/v2.36.9-desktop-player-1.2.7.sql 및 scripts/db-check.sql 검증 후 운영 DB에 새 마이그레이션 하나만 적용한다. app_db_version()에 desktop_control_v1 확인. schema.sql 전체 재실행 금지.
2. ZIP을 풀고 저장소 최상위에 경로 그대로 덮어쓴다. desktop-player 전체 포함. 숨김 .github/workflows/windows-installer.yml도 기존 파일에 덮어쓴다. 웹과 SQL도 함께 변경된다.
3. main에 커밋하면 Windows installer 워크플로가 자동 실행된다. Actions의 win-x64 산출물에서 EXE 확인. Vercel 웹 배포 확인. 자동 배포 설정이 없으면 빌드만 한다.
4. 시험 PC에서 먼저 확인: 기존 TV 연결 유지, 지정 모니터의 배경 송출, 우측 상단 버튼, 트레이 송출 중지/시작, 재부팅 후 중지 유지, 관리자의 일시정지/재개, 기존 기기 해제와 신규 연결 코드. 관리자 일시정지는 현재 영상 정지이며 현장 송출 중지는 창과 소리를 끈다. 현장 중지는 현장 재시작으로 해제한다. 오프라인 기기에는 연결 해제/관리자 명령이 연결 복구 후 반영된다.

## 자동 업데이트 최초 설정 (한 번)
GitHub Settings > Secrets and variables > Actions. 기존 설치본이 신뢰하는 공개키 desktop-player/src/update-keys.json과 짝인 기존 Ed25519 비밀키가 필요하다. 채팅이나 저장소에 비밀키를 올리지 않는다. 분실한 경우 새 키를 안전하게 생성해 공개키만 소스에 넣고 기존 기기에 한 번 재설치해야 한다.

Secrets:
- CLINIC_SIGNAGE_UPDATE_PRIVATE_KEY (기존 PEM 원문)
- R2_ACCOUNT_ID
- R2_BUCKET_NAME (설치파일 배포 전용 버킷)
- R2_ACCESS_KEY_ID
- R2_SECRET_ACCESS_KEY (해당 버킷 한정 쓰기 권한)

Variables:
- UPDATE_DOWNLOAD_BASE_URL (공개 HTTPS 배포 전용 버킷 루트, 예: https://downloads.example.com; 영상 버킷을 공개하지 말 것)
- DESKTOP_TEST_SITES (시험 병원 UUID, 쉼표로 구분)
- DESKTOP_ROLLOUT_PERCENT (시험 병원 지정 후 100; 미지정 기본 0)
- DESKTOP_AUTO_PUBLISH (설정 검증 후 true)
- DESKTOP_MANIFEST_URL (선택, 기본 https://signage-lake.vercel.app/desktop-update/manifest.json)

워크플로는 테스트 성공 후 설치파일에 대한 해시가 포함된 매니페스트를 기존 키로 서명한다. 공개키 불일치 시 중단한다. R2 업로드 및 공개 다운로드 비교 후 매니페스트를 main에 커밋한다. Vercel 운영 URL에서 동일한 매니페스트를 조회할 수 있어야 성공이다. 봇 커밋 배포가 차단되면 Vercel에서 main을 다시 배포한다. 브랜치 보호로 봇 커밋이 불가능하면 관리자 승인 방식으로 배포해야 한다. 원격 배포 성공을 시험 PC에서 실제 검증한 뒤 병원 범위를 확대한다.

## 검증 한계
Node 단위 테스트 및 웹 소스 계약 테스트는 통과. PostgreSQL 실서버, Windows 실제 설치/창 동작, GitHub Actions 빌드 및 R2/Vercel 자동 배포는 이번 환경에서 검증하지 못했다. Windows 설치기는 사용자별 LOCALAPPDATA/HKCU 및 RequestExecutionLevel user를 유지한다. Windows Authenticode 서명은 적용되지 않았으며 SmartScreen 및 병원 실행 정책에 따라 최초 승인이 필요할 수 있다. 업데이트 매니페스트 서명은 Windows 코드서명과 별개다. 보안 기능 해제는 권장하지 않는다.
