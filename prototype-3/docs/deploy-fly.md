# Fly.io로 옮기기 (Render → Fly.io)

서버 설정은 `prototype-3/server/fly.toml`에 있다. 도쿄(nrt), 256MB 서버 1대, 잠들지 않음, 5GB 디스크(`/data`)에 DB 저장.
예상 비용은 월 약 $2.9(서버 $2.19 + 디스크 5GB $0.75)로, 카드를 등록한 Free 플랜의 월 $5 사용료 안에 든다(2026-11 가격 기준).

## 연구자가 직접 할 일 (결제·비밀값)
1. https://fly.io 가입 → 결제 수단(카드) 등록. 등록해야 월 $5 사용료가 적용된다.
2. Mac 터미널에서 flyctl 설치 후 로그인: `brew install flyctl` → `fly auth login`(브라우저에서 로그인)
3. 비밀값 넣기(이 폴더에서): 아래 명령의 `…`를 Google Cloud 콘솔의 값으로 바꿔 실행
   ```
   cd prototype-3/server
   fly secrets set GOOGLE_CLIENT_ID=… GOOGLE_CLIENT_SECRET=… \
     SESSION_SECRET=$(openssl rand -hex 32) ADMIN_KEY=$(openssl rand -hex 24) --stage
   ```
   ADMIN_KEY는 기수 내려받기·삭제에 쓰니 따로 안전하게 적어 둔다(`fly secrets list`로는 값이 안 보임).
4. Google Cloud 콘솔 → OAuth 클라이언트 → 승인된 리디렉션 URI에 `https://judgment-recorder-3.fly.dev/auth/google/callback` 추가
5. (자동 배포를 원하면) `fly tokens create deploy` 로 만든 토큰을 GitHub 저장소 Settings → Secrets → Actions에 `FLY_API_TOKEN`으로 저장

## Claude가 도와서 할 일
```
cd prototype-3/server
fly apps create judgment-recorder-3          # 이름이 이미 있으면 다른 이름 + fly.toml의 app·PUBLIC_URL 수정
fly volumes create data --region nrt --size 5
fly deploy
```
그 뒤: `/health` 확인 → 실제 앱 연결 시험(`tools/host-test`) → Claude 커넥터를 새 주소 `https://judgment-recorder-3.fly.dev/mcp`로 다시 추가·로그인.

## 옮긴 뒤
- Render 서비스는 일시 중지(Suspend)하거나 삭제한다. 그대로 두면 두 서버가 따로 기록을 받는다.
- 기수 정하기: `curl -X POST https://…/admin/cohort -H "authorization: Bearer $ADMIN_KEY" -H "content-type: application/json" -d '{"name":"2026-예비"}'`
- 백업: Fly 볼륨은 하루 한 번 자동 스냅숏(기본 5일 보관, 매달 10GB까지 무료). 기수가 끝나면 `tools/export-cohort.mjs`로 이미지까지 내려받아 연구실에 보관한 뒤 `/admin/purge-cohort`로 지운다.
- 사용량은 Fly 대시보드에서 한 달에 한 번 확인(월 $5를 넘으면 넘은 만큼 청구).
