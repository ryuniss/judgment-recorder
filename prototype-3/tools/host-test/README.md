# 실제 앱 연결로 캔버스 시험하기
데모 모드(`?demo=1`)는 서버를 부르지 않으므로, 서버와 실제로 주고받는 흐름은 이 시험으로 확인한다.
MCP Apps의 호스트 쪽 연결(AppBridge)을 브라우저에 띄우고, 캔버스 화면(서버의 `ui://` 자원)을 그 안에 넣어 실제 서버 도구를 부른다.

1. `npx esbuild hostsrc.js --bundle --format=iife --outfile=host.bundle.js` (node_modules에 @modelcontextprotocol 필요)
2. 로컬 서버 실행 후 참여 코드를 `code` 파일에 저장
3. `node run.mjs` — 이미지 2장을 올리고 판단 버튼을 눌러 서버에 저장되는지 확인
