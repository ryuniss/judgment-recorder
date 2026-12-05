# Fly.io로 옮기기 (Render → Fly.io)

서버 설정은 `prototype-3/server/fly.toml`에 있다. 도쿄(nrt), 256MB 서버 1대, 잠들지 않음, 5GB 디스크(`/data`)에 DB 저장.
예상 비용은 월 약 $2.9(서버 $2.19 + 디스크 5GB $0.75)로, 카드를 등록한 Free 플랜의 월 $5 사용료 안에 든다(2026-11 가격 기준).

## 연구자가 직접 할 일 (웹 화면만, 터미널 필요 없음)
1. https://fly.io 가입 → 결제 수단(카드) 등록. 등록해야 월 $5 사용료가 적용된다.
2. Fly 대시보드 → **Tokens** → 조직(Organization) 토큰 만들기 → 값 복사
3. GitHub 저장소 → Settings → Secrets and variables → Actions → New repository secret 으로 네 개 추가
   - `FLY_API_TOKEN`: 2번에서 복사한 토큰
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: Google Cloud 콘솔 OAuth 클라이언트의 값(Render 환경 변수에 넣었던 것과 같음)
   - `ADMIN_KEY`: 24자 이상 아무 문자열(비밀번호 관리자에서 생성 권장). 기수 내려받기·삭제에 쓰니 따로 보관
4. Google Cloud 콘솔 → OAuth 클라이언트 → 승인된 리디렉션 URI에 `https://judgment-recorder-3.fly.dev/auth/google/callback` 추가

## 그다음은 자동
`prototype-3` 브랜치에 push하면 GitHub Actions(`.github/workflows/fly-deploy.yml`)가
앱 만들기 → 디스크(5GB, 도쿄) 만들기 → 비밀값 넣기(SESSION_SECRET은 처음 한 번 자동 생성) → 배포(서버 1대) → `/health` 확인까지 한다.
이미 있는 앱·디스크·SESSION_SECRET은 건드리지 않는다. 저장소가 공개라 실행 기록도 공개되므로 비밀값은 출력하지 않는다.
배포 뒤: 실제 앱 연결 시험(`tools/host-test`) → Claude 커넥터를 `https://judgment-recorder-3.fly.dev/mcp`로 다시 추가·로그인.

## 옮긴 뒤
- Render 서비스는 일시 중지(Suspend)하거나 삭제한다. 그대로 두면 두 서버가 따로 기록을 받는다.
- 기수 정하기: `curl -X POST https://…/admin/cohort -H "authorization: Bearer $ADMIN_KEY" -H "content-type: application/json" -d '{"name":"2026-예비"}'`
- 백업: Fly 볼륨은 하루 한 번 자동 스냅숏(기본 5일 보관, 매달 10GB까지 무료). 기수가 끝나면 `tools/export-cohort.mjs`로 이미지까지 내려받아 연구실에 보관한 뒤 `/admin/purge-cohort`로 지운다.
- 사용량은 Fly 대시보드에서 한 달에 한 번 확인(월 $5를 넘으면 넘은 만큼 청구).
