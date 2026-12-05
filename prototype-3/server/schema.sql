CREATE TABLE IF NOT EXISTS participants (code TEXT PRIMARY KEY, created_at TEXT NOT NULL);
-- 확장 프로그램이 모은 원문. 수정하지 않는다.
CREATE TABLE IF NOT EXISTS raw (
  id TEXT PRIMARY KEY, code TEXT NOT NULL, host TEXT, url TEXT,
  role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL,
  images TEXT, client_id TEXT, dedupe TEXT UNIQUE, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, code TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL, created_at TEXT NOT NULL);
-- 기획 의도. 처음 기준은 criteria에 '처음'으로 들어간다.
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, code TEXT NOT NULL, intent TEXT, created_at TEXT NOT NULL);
-- 기준 이력: 이전 기준(prev_id)을 지우지 않고 이어 붙인다.
CREATE TABLE IF NOT EXISTS criteria (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL,
  change_type TEXT NOT NULL, prev_id TEXT, status TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL);
-- 판단: 학생이 화면에서 고른 값 그대로. raw_ids는 학생이 체크한 관련 원문.
CREATE TABLE IF NOT EXISTS judgments (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, label TEXT NOT NULL CHECK(label IN ('유지','수정','기각','보류')),
  raw_ids TEXT, reason TEXT, what TEXT, author TEXT NOT NULL, created_at TEXT NOT NULL);
-- 대화 쪽 AI가 검토 화면을 연 시점과 이유(반영 시점 감지 정확도 점검용)
CREATE TABLE IF NOT EXISTS review_triggers (id TEXT PRIMARY KEY, code TEXT NOT NULL, session_id TEXT, what TEXT, created_at TEXT NOT NULL);
-- 로그인 계정 ↔ 참여 코드 대응표. 연구 데이터 내보내기(/admin/export)에는 포함하지 않는다.
CREATE TABLE IF NOT EXISTS identities (
  provider TEXT NOT NULL, subject TEXT NOT NULL, email TEXT, name TEXT, code TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL,
  PRIMARY KEY (provider, subject));
-- ===== 캔버스(06) =====
-- 이미지 노드. parents는 학생이 고른 출처 노드(JSON 배열). 지우지 않는다.
CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, letter TEXT NOT NULL, name TEXT, image_id TEXT,
  parents TEXT NOT NULL DEFAULT '[]', origin TEXT, author TEXT NOT NULL, created_at TEXT NOT NULL);
-- 노드 판단 이력. 바꿔도 이전 기록은 남는다. 최신 행이 현재 판단.
CREATE TABLE IF NOT EXISTS node_judgments (
  id TEXT PRIMARY KEY, node_id TEXT NOT NULL, session_id TEXT NOT NULL,
  label TEXT NOT NULL CHECK(label IN ('이걸로 갈게요','더 탐색할래요','아직 모르겠어요','빼요','선택','보류','제외')),
  reason TEXT, author TEXT NOT NULL, created_at TEXT NOT NULL);
-- 대화 AI가 record_turn으로 넘긴 대화(AI 전달본). 확장 프로그램 원문(raw)과 구분한다.
CREATE TABLE IF NOT EXISTS relayed_turns (
  id TEXT PRIMARY KEY, code TEXT NOT NULL, session_id TEXT, user_text TEXT, assistant_text TEXT,
  focus_node TEXT, created_at TEXT NOT NULL);
-- 화면 조작 기록(초점 이동, 올리기 취소 등). 분석용.
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, code TEXT NOT NULL, session_id TEXT, type TEXT NOT NULL, payload TEXT, created_at TEXT NOT NULL);
-- 아이디어 메모: 대화 AI가 학생 말을 옮겨 올린 것(text_relayed)과 학생이 확정한 문장(text_final)을 둘 다 남긴다.
CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, num INTEGER NOT NULL, text_relayed TEXT NOT NULL, text_final TEXT,
  related TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL CHECK(status IN ('proposed','kept','dismissed')),
  created_at TEXT NOT NULL, resolved_at TEXT);
-- 학생이 캔버스에서 직접 옮긴 위치(옮긴 항목만). 자동 정렬로 되돌리면 지운다.
CREATE TABLE IF NOT EXISTS positions (item_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, updated_at TEXT NOT NULL);
-- 디자인 콘셉트 변경 이력(학생 작성). 처음 콘셉트는 sessions.intent.
CREATE TABLE IF NOT EXISTS concepts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, text TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL);
-- 생성 묶음(라운드): 한꺼번에 올린 이미지들. 출처는 묶음 단위. parents_auto=1이면 화면이 미리 고른 출처를 학생이 손대지 않은 것(확인 전).
CREATE TABLE IF NOT EXISTS rounds (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, num INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'round', name TEXT,
  parents TEXT NOT NULL DEFAULT '[]', parents_auto INTEGER NOT NULL DEFAULT 0, author TEXT NOT NULL, created_at TEXT NOT NULL, confirmed_at TEXT);
-- 학생이 만든 묶음(클러스터) 구성원. 묶음 자체는 rounds(kind='cluster'). 한 이미지가 여러 묶음에 들어갈 수 있다.
CREATE TABLE IF NOT EXISTS cluster_members (cluster_id TEXT NOT NULL, node_id TEXT NOT NULL, added_at TEXT NOT NULL, PRIMARY KEY (cluster_id, node_id));

-- 대화에서 나온 판단(발화 기반). 학생 말 원문은 그대로, 판단 대상·유형은 AI의 분류 제안(source='ai_classified')
-- target: image(이미지 전체) | element(부분 요소) | criterion(디자인 기준) | direction(탐색 방향) | unclear(특정 어려움)
-- kind: 유지 | 제외 | 부분 수정 | 기준 변경
-- 이미지 전체에 대한 판단만 캔버스에 '확인 전' 후보로 뜨고, 학생이 판단을 골라야 node_judgments에 들어간다(confirmed_label은 학생이 고른 것).
CREATE TABLE IF NOT EXISTS utterances (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, num INTEGER NOT NULL,
  words TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL,
  node_id TEXT, element TEXT, source TEXT NOT NULL DEFAULT 'ai_classified',
  status TEXT NOT NULL, confirmed_label TEXT, node_judgment_id TEXT,
  created_at TEXT NOT NULL, resolved_at TEXT
);

-- 기수(코호트): 탐색(session)을 만들 때 그때의 기수가 붙는다. 기수 단위로 내려받고, 내려받은 뒤에만 서버에서 지울 수 있다.
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS exports (id TEXT PRIMARY KEY, cohort TEXT NOT NULL, sessions INTEGER NOT NULL, nodes INTEGER NOT NULL, images INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS purges (id TEXT PRIMARY KEY, cohort TEXT NOT NULL, export_id TEXT NOT NULL, counts TEXT NOT NULL, created_at TEXT NOT NULL);

-- 프롬프트 카드: AI가 생성 도구(Vizcom 등)용 프롬프트를 줄 때 그 프롬프트와 바탕 이미지를 남긴다.
-- 학생이 카드에서 결과를 올리면 출처가 바탕 이미지로 정해지고 nodes.prompt_id로 이어진다. 'AI가 제안한 프롬프트'이며 실제로 쓴 프롬프트와 다를 수 있다.
CREATE TABLE IF NOT EXISTS prompts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, num INTEGER NOT NULL, text TEXT NOT NULL, based_on TEXT, created_at TEXT NOT NULL);
