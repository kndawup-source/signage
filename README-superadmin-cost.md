# 슈퍼 관리자 UI 및 운영 비용 개선 (웹 2.36.9 / 설치형 1.2.8 유지)

## 반영
ZIP의 폴더 구조 그대로 기존 GitHub 저장소에 덮어쓰기. Vercel 배포 후 admin.html 새로고침. DB 마이그레이션·설치형 재빌드/재설치 없음.

## Vercel 과금 정보 연동 (최초 1회)
Vercel 계정 Settings → Tokens에서 팀 dasaft-apps에 접근 가능한 토큰을 생성하고, 프로젝트 signage → Settings → Environment Variables의 Production 범위에 다음을 추가한 후 Redeploy.
- SIGNAGE_BILLING_TOKEN: 발급 토큰 (서버 전용, GitHub/채팅에 올리지 않음)
- SIGNAGE_BILLING_TEAM_ID: team_10iPVBAUPhHzvwK7mc4ZTgsQ
- SIGNAGE_BILLING_PROJECT_ID: prj_9gNLeA7h8N9CFmP9egGtzWiF7lVz
권한이 허용되는 최소 범위의 토큰 사용. 토큰을 브라우저에 반환하지 않음. 슈퍼 관리자 PIN 세션으로 인증한 요청만 처리.
관리자 화면 운영 비용 → 비용 확인 클릭. 미연동, 조회 실패, 데이터 없음은 별도 표시. 공식 FOCUS JSONL의 BilledCost를 프로젝트 ID로 필터링, 통화별 합산. 조회는 UTC 월초부터 오늘 00:00 UTC까지(종료일 제외), 공급자가 반환한 실제 과금 기간도 함께 표시. 공통 요금 및 프로젝트 태그 없는 요금은 배분하지 않음. 실제 청구서 전체가 아님. 공급자 데이터 지연 가능.
공식 문서: https://vercel.com/docs/rest-api/billing/list-focus-billing-charges

## 제한 및 검증
- 비용 조회 버튼을 누를 때만 API 호출. 서버 인스턴스 메모리에 날짜별 최대 24시간 캐시, 동시에 동일 인스턴스에서 요청 시 합침. 콜드 스타트 시 캐시 소실. 영속 일간 저장/정기 작업은 이번 범위에 포함하지 않음.
- Supabase/R2/GitHub는 미연동 표시. 전체 비용, 월말 예측, 병원별 비용은 표시하지 않음. 연결 TV 수 기반 송출 부하는 실제 과금과 분리.
- 층은 등록된 floor 그룹과 실제 TV 그룹의 floor_number로 집계, null/0/없는 그룹은 층 미지정. 현재 스키마는 양의 층 번호만 허용하며 건물별 층 연결 열이 없어 건물별 독립 집계는 추가 데이터 모델 필요. 임의 층 생성/추정 없음.
- 관리자 실제 브라우저 및 운영 토큰으로 신규 API 실행은 미검증. 테스트 및 배포 검사 결과는 별도 참조.
