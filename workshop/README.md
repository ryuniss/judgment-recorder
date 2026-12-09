# 워크숍용 판단 모델 웹앱 (일회성)

3차 판단 기록 모델(`prototype-3/server`, Fly 앱 `judgment-recorder-3`)은 그대로 두고, 워크숍 하루를 위해 따로 띄우는 웹앱이다.
학생은 **링크 + 접속 코드**만 있으면 되고 Claude 계정이 필요 없다. Claude API 키는 서버에만 있다.

```
학생 브라우저  https://judgment-workshop.fly.dev
┌──────────────────────────────────────┬──────────────────┐
│ 판단 기록 캔버스 (기존 view.js 그대로)   │ 대화 (Claude API)  │
│  /w/tool → app_* 도구                 │  /w/chat          │
└──────────────────────────────────────┴──────────────────┘
                  서버 (workshop/server)
  기존 server.js의 MCP 도구(mcpFor)를 같은 프로세스 안에서 그대로 부른다(InMemoryTransport)
  대화 AI 쪽 도구(open_canvas, note_* 등)는 Claude API의 도구로, 규칙(RULES)은 system으로 넘긴다
```

## 기존 모델과 다른 점
- `server.js`는 기존 것과 같고 끝에 `mountWorkshop(...)` 세 줄만 더했다. 도구·판단 기록 방식·DB 구조는 같다.
- 캔버스 화면은 기존 `view/view.js`를 그대로 쓴다. MCP Apps 호스트 기능(도구 호출, `updateModelContext`, `sendMessage`)은 `view/workshop-shim.js`가 대신한다.
  - 캔버스에서 학생이 한 일(`updateModelContext`)은 다음 대화 메시지 앞에 `[캔버스에서 학생이 한 일]`로 붙는다.
- 로그인은 Google 대신 진행자가 만든 접속 코드(6자리). 쿠키는 서버가 서명.
- 대화 기록은 `ws_messages`, 사용량·비용은 `ws_usage`에 남는다.

## 비용 통제
| 환경 변수 | 기본값 | 뜻 |
|---|---|---|
| `WORKSHOP_MODEL` | `claude-opus-5-5` | `claude-sonnet-5-5`로 바꾸면 약 절반 |
| `WORKSHOP_EFFORT` | `medium` | `low`로 낮추면 출력(생각) 토큰이 줄어듦 |
| `WORKSHOP_MAX_TURNS` | 150 | 학생 1명이 보낼 수 있는 메시지 수 |
| `WORKSHOP_MAX_USD_PER` | 8 | 학생 1명 비용 한도(달러) |
| `WORKSHOP_MAX_USD_ALL` | 50 | 전체 비용 한도(달러). 넘으면 모두 멈춤 |

프롬프트 캐시는 1시간짜리를 쓴다(학생이 Vizcom에 가 있는 5분 넘는 공백에도 캐시가 남게). Anthropic 콘솔에서 키 자체에 월 한도를 걸어 두면 이중 안전장치가 된다.

## 배포 (처음 한 번)
1. GitHub 저장소 Settings → Secrets and variables → Actions
   - **Secrets**에 `ANTHROPIC_API_KEY` 추가 (`FLY_API_TOKEN`, `ADMIN_KEY`는 기존 것 그대로 씀)
   - **Variables**에 `WORKSHOP_DEPLOY` = `1` 추가
2. `workshop` 브랜치에 push가 있거나 마지막 실행을 다시 돌리면 `.github/workflows/workshop-deploy.yml`이 별도 앱 `judgment-workshop`과 1GB 디스크를 만들고 배포한다.

## 워크숍 당일
1. `https://judgment-workshop.fly.dev/w/admin` → `ADMIN_KEY` 입력 → "접속 코드 만들기" 6개
2. 학생에게 `https://judgment-workshop.fly.dev` 와 코드 하나씩
3. 진행자 화면에서 학생별 메시지 수·비용·이미지 수를 30초마다 볼 수 있고, 코드 막기/풀기, 대화 보기가 된다.

## 끝나고
- 기록 내보내기: 기존과 같은 `/admin/export`(Bearer ADMIN_KEY)
- 앱 지우기: Fly 대시보드에서 `judgment-workshop` 삭제(디스크 포함). 기존 `judgment-recorder-3`과 무관하다.
- Anthropic 콘솔에서 워크숍용 키를 폐기.

## 로컬 실행
```
cd workshop/server && npm ci
ANTHROPIC_API_KEY=... ADMIN_KEY=24자이상아무거나 DATABASE_PATH=./ws.sqlite3 node server.js
# http://localhost:8787/w/admin 에서 코드 만들고 http://localhost:8787 로 들어가기
```
