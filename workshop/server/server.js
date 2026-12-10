// 3차 모델 연결 시제품 — 하나의 서버가 세 일을 한다.
// 1) /ingest : 크롬 확장이 보내는 대화 원문(학생 발화·AI 응답·이미지)을 받는다.
// 2) /mcp/:code : Claude·ChatGPT가 붙는 MCP 서버. 판단 기록 캔버스(MCP App)를 띄운다.
// 3) 두 쪽을 참여 코드로 묶어 한 저장소(SQLite)에 남긴다.
import express from "express";
import { DatabaseSync } from "node:sqlite"; // Node 22.13+ 내장 SQLite: 네이티브 빌드가 필요 없다
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { fetchImage, FetchError } from "./webfetch.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const DB_PATH = process.env.DATABASE_PATH || path.join(DIR, "data.sqlite3");
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true }); // 폴더가 없으면 만든다(권한이 없으면 여기서 분명한 오류로 멈춤)
const db = new DatabaseSync(DB_PATH);
db.exec("PRAGMA journal_mode = WAL");
db.exec(fs.readFileSync(path.join(DIR, "schema.sql"), "utf8"));
// 판단 단어를 바꾸면서 node_judgments의 CHECK를 넓힌다(1·2차 단어 기록은 그대로 보존). SQLite는 CHECK를 고칠 수 없어 표를 다시 만든다.
if (!/빼요/.test(db.prepare("SELECT sql FROM sqlite_master WHERE name='node_judgments'").get()?.sql ?? "빼요")) {
  db.exec(`BEGIN;
    ALTER TABLE node_judgments RENAME TO node_judgments_old;
    CREATE TABLE node_judgments (id TEXT PRIMARY KEY, node_id TEXT NOT NULL, session_id TEXT NOT NULL,
      label TEXT NOT NULL CHECK(label IN ('이걸로 갈게요','더 탐색할래요','아직 모르겠어요','빼요','선택','보류','제외')),
      reason TEXT, author TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO node_judgments SELECT id,node_id,session_id,label,reason,author,created_at FROM node_judgments_old;
    DROP TABLE node_judgments_old; COMMIT;`);
}
// 추가 열: 기준 순위(1·2·3), 콘셉트와의 연결(학생 작성)
for (const sql of ["ALTER TABLE criteria ADD COLUMN rank INTEGER NOT NULL DEFAULT 1", "ALTER TABLE criteria ADD COLUMN basis TEXT", "ALTER TABLE nodes ADD COLUMN thumb_id TEXT",
  "ALTER TABLE ideas ADD COLUMN kind TEXT NOT NULL DEFAULT 'idea'", "ALTER TABLE ideas ADD COLUMN about TEXT",
  "ALTER TABLE nodes ADD COLUMN group_id TEXT",
  // 웹에서 가져온 이미지의 출처(가능한 범위): 이미지 주소, 끌어온 페이지, 사이트, 가져온 방식
  // 판단에 붙는 선택 정보: 어떤 기준으로 봤는지(1·2·3순위 / none=기준에 없음), 어느 대화 발화에 답한 것인지
  "ALTER TABLE node_judgments ADD COLUMN criterion_ref TEXT", "ALTER TABLE node_judgments ADD COLUMN utterance_id TEXT",
  // 입력 취소와 판단 변화를 구분: entry='undone'(되돌리기) | 'input_correction'(같은 이미지를 10초 안에 다시 누름) | NULL(판단)
  // 분석에서 판단 변화는 entry IS NULL인 기록만 센다. 지우지 않고 남겨 두어 실수 입력도 따로 볼 수 있다.
  "ALTER TABLE node_judgments ADD COLUMN entry TEXT", "ALTER TABLE node_judgments ADD COLUMN entry_at TEXT",
  "ALTER TABLE utterances ADD COLUMN node_ids TEXT",
  "ALTER TABLE sessions ADD COLUMN cohort TEXT",
  "ALTER TABLE sessions ADD COLUMN view_state TEXT",
  "ALTER TABLE nodes ADD COLUMN prompt_id TEXT", // 프롬프트 카드에서 올린 결과
 // 비교·중복 판단이 가리키는 이미지들
  "ALTER TABLE nodes ADD COLUMN source_url TEXT", "ALTER TABLE nodes ADD COLUMN source_page TEXT", "ALTER TABLE nodes ADD COLUMN source_host TEXT", "ALTER TABLE nodes ADD COLUMN source_via TEXT"]) { try { db.exec(sql); } catch { /* 이미 있음 */ } }

const id = () => crypto.randomBytes(8).toString("hex");
const now = () => new Date().toISOString();
const okCode = (c) => typeof c === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(c) &&
  !!db.prepare("SELECT 1 FROM participants WHERE code=?").get(c);

// ---------- 상태 조회 ----------
// 2차 DBR 원래 Q6 문장. 문장이 정해지면 환경 변수 Q6_TEXT에 그대로 넣는다(비우면 질문 지시 없이 판단만 알린다).
// 기본 비활성화: Q6_ON=1일 때만 쓴다(문장이 있어도 꺼져 있음). 매 판단마다 묻는 것은 기록 부담을 되살리므로.
const Q6_TEXT = process.env.Q6_ON === "1" ? (process.env.Q6_TEXT || "").trim() : "";
// 이미지별 체류 기록(히트맵 분석용). 연구 설명문·동의서에 적은 뒤에만 DWELL_ON=1로 켠다. 끄면 화면이 아예 기록하지 않는다.
const DWELL_ON = process.env.DWELL_ON === "1";
// 웹캠 시선 기록(워크숍 화면만). 동의서에 카메라 사용을 적은 뒤에만 GAZE_ON=1. 영상은 학생 컴퓨터 안에서만 쓰고, 서버에는 이미지별 시간만 온다.
const GAZE_ON = process.env.GAZE_ON === "1";
const QUICK_FIX_MS = 10_000;
// 판단 단어: '다음에 이 이미지로 무엇을 하나'로 나눈다(확정 정도: Goel 1995 / 확신: Christensen & Ball 2017).
// 1·2차의 선택·보류·제외 기록은 DB에 그대로 두고, 새 기록만 아래 단어를 쓴다.
const LABELS = ["이걸로 갈게요", "더 탐색할래요", "아직 모르겠어요", "빼요"];
// 배포 전에 열린 캔버스(이전 화면)가 보내는 1·2차 단어도 저장은 되게 받는다. 단어는 바꾸지 않고 그대로 남긴다(분석에서 구분).
const LEGACY_LABELS = ["선택", "보류", "제외"];
const TARGETS = ["image", "element", "comparison", "criterion", "direction", "unclear"];
// 보류(지금은 판단하지 않음·이번엔 안 가져감), 나중에 참고(지금은 안 쓰지만 남겨 둠): 시간이 들어간 판단을 제외·유지로 바꾸지 않기 위해(F-002 보고서 3)
const UKINDS = ["유지", "제외", "보류", "나중에 참고", "부분 수정", "기준 변경"];
const CHANGES = ["구체화", "바뀜", "새 기준 추가", "순위 변경", "아직 구분하기 어려워요"];

function currentSession(code) {
  return db.prepare("SELECT * FROM sessions WHERE code=? ORDER BY created_at DESC LIMIT 1").get(code) || null;
}
const letterFor = (n) => { let s = ""; n += 1; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

// 로그인한 계정을 가려서 보여 준다(다른 Google 계정으로 들어와 지난 탐색이 안 보이는 경우를 학생이 알아차리게, F-004)
function maskedAccount(code) {
  const e = db.prepare("SELECT email FROM identities WHERE code=? ORDER BY created_at LIMIT 1").get(code)?.email;
  if (!e || !e.includes("@")) return null;
  const [u, d] = e.split("@");
  return `${u.slice(0, 2)}${"*".repeat(Math.max(1, Math.min(u.length - 2, 4)))}@${d}`;
}
function state(code, { rawLimit = 12 } = {}) {
  const session = currentSession(code);
  const sid = session?.id ?? "";
  const criteria = db.prepare("SELECT * FROM criteria WHERE session_id=? ORDER BY created_at").all(sid);
  const history = db.prepare("SELECT * FROM node_judgments WHERE session_id=? AND entry IS NULL ORDER BY created_at").all(sid);
  const nodes = db.prepare("SELECT * FROM nodes WHERE session_id=? ORDER BY created_at").all(sid).map((n) => {
    const h = history.filter((j) => j.node_id === n.id);
    return { id: n.id, letter: n.letter, name: n.name, origin: n.origin, created_at: n.created_at,
      image_url: n.image_id ? `${PUBLIC_URL}/img/${n.image_id}` : null, parents: JSON.parse(n.parents || "[]"), group_id: n.group_id ?? null,
      source: n.source_url || n.source_host ? { url: n.source_url, page: n.source_page, host: n.source_host, via: n.source_via } : null,
      prompt_id: n.prompt_id ?? null,
      judgment: h.at(-1) || null, history: h };
  });
  const focus = db.prepare("SELECT payload FROM events WHERE session_id=? AND type='focus' ORDER BY created_at DESC LIMIT 1").get(sid);
  const ideas = db.prepare("SELECT * FROM ideas WHERE session_id=? ORDER BY num").all(sid)
    .map((i) => ({ ...i, related: JSON.parse(i.related || "[]"), label: `${i.kind === "summary" ? "정리" : "메모"}${i.num}` }));
  const positions = Object.fromEntries(db.prepare("SELECT item_id, x, y FROM positions WHERE session_id=?").all(sid).map((p) => [p.item_id, { x: p.x, y: p.y }]));
  const groups = db.prepare("SELECT * FROM rounds WHERE session_id=? AND kind='round' ORDER BY num").all(sid).map((g) => ({
    id: g.id, num: g.num, kind: g.kind, name: g.name, label: g.name || `${g.num}라운드`, parents: JSON.parse(g.parents || "[]"),
    parents_auto: !!g.parents_auto, created_at: g.created_at, members: nodes.filter((n) => n.group_id === g.id).map((n) => n.id) }));
  const clusters = db.prepare("SELECT * FROM rounds WHERE session_id=? AND kind='cluster' AND confirmed_at IS NOT 'deleted' ORDER BY created_at").all(sid).map((g) => ({
    id: g.id, num: g.num, name: g.name, label: g.name || `묶음 ${g.num}`, created_at: g.created_at,
    members: db.prepare("SELECT node_id FROM cluster_members WHERE cluster_id=? ORDER BY added_at").all(g.id).map((r) => r.node_id) }));
  const prompts = db.prepare("SELECT * FROM prompts WHERE session_id=? ORDER BY num").all(sid)
    .map((p) => ({ ...p, label: `P${p.num}`, based_on: JSON.parse(p.based_on || "[]"), results: db.prepare("SELECT id FROM nodes WHERE prompt_id=?").all(p.id).map((r) => r.id) }));
  const utterances = db.prepare("SELECT * FROM utterances WHERE session_id=? AND status!='dismissed' ORDER BY num").all(sid)
    .map((u) => ({ ...u, node_ids: JSON.parse(u.node_ids || "[]") }));
  const concepts = db.prepare("SELECT text, created_at FROM concepts WHERE session_id=? ORDER BY created_at").all(sid);
  // 마지막으로 학생이 캔버스에서 무언가 한 시각: 이보다 먼저 낸 기준 창·판단 창 요청은 다시 열지 않는다(F-004)
  const lastAct = sid ? db.prepare(`SELECT MAX(t) AS t FROM (
    SELECT MAX(created_at) AS t FROM events WHERE session_id=? AND type IN ('burden','upload_cancel','zoom_fit','wrap_view','node_rename','group_parents','move','judgment_detail','judgment_undo','cluster_create','cluster_delete','cluster_members','cluster_rename','reset_positions','web_fetch','node_parents')
    UNION ALL SELECT MAX(created_at) FROM node_judgments WHERE session_id=?
    UNION ALL SELECT MAX(created_at) FROM criteria WHERE session_id=? AND status<>'proposed'
    UNION ALL SELECT MAX(created_at) FROM nodes WHERE session_id=?)`).get(sid, sid, sid, sid)?.t ?? null : null;
  let view = null; try { view = session?.view_state ? JSON.parse(session.view_state) : null; } catch {}
  return { account: maskedAccount(code), last_act_at: lastAct, view, session, criteria, nodes, ideas, groups, clusters, positions, concepts, utterances, prompts, concept: concepts.at(-1)?.text ?? session?.intent ?? null,
    current_criterion: criteria.filter((c) => c.status === "confirmed" && (c.rank ?? 1) === 1).at(-1) || null,
    current_criteria: [1, 2, 3].map((r) => criteria.filter((c) => c.status === "confirmed" && (c.rank ?? 1) === r).at(-1)).filter((c) => c && c.text),
    proposal: criteria.filter((c) => c.status === "proposed").at(0) || null, // 오래된 것부터 하나씩 보여 준다
    proposals: criteria.filter((c) => c.status === "proposed"),
    focus_node_id: focus ? JSON.parse(focus.payload).node_id : null };
}

// 대화 AI에게 넘기는 짧은 요약(학생이 화면에서 한 것만, 평가 없이)
// 학생이 캔버스에 이미 고른 판단·이유·기준 한 줄(대화에서 다시 묻지 않게 도구 결과에 붙인다)
function canvasJudgmentLine(st, n) {
  const j = n.judgment; if (!j) return `${n.letter}: 캔버스 판단 전`;
  const c = j.criterion_ref && j.criterion_ref !== "none" ? st.current_criteria.find((x) => String(x.rank ?? 1) === j.criterion_ref) : null;
  return `${n.letter}: 학생이 캔버스에서 '${j.label}'로 기록${j.reason ? `, 이유 "${j.reason}"` : ""}${c ? `, ${c.rank ?? 1}순위 기준 "${c.text}"` : j.criterion_ref === "none" ? ", 기준에 없는 이유" : ""}`;
}
function summaryText(s) {
  if (!s.session) return "아직 탐색이 시작되지 않았습니다. 학생이 캔버스에서 디자인 콘셉트와 판단 기준을 직접 적을 때까지 기다리세요.";
  s.ideas ??= [];
  const lines = [`디자인 콘셉트(학생 작성): ${s.concept ?? "-"}`,
    ...s.current_criteria.map((c) => `${c.rank ?? 1}순위 기준(학생 작성): ${c.text}`)];
  for (const n of s.nodes) {
    const from = n.parents.map((p) => s.nodes.find((x) => x.id === p)?.letter ?? s.ideas.find((x) => x.id === p)?.label ?? s.groups.find((x) => x.id === p)?.label).filter(Boolean).join("+");
    const pr = n.prompt_id && s.prompts?.find((p) => p.id === n.prompt_id);
    lines.push(`${n.letter}${n.name ? " " + n.name : ""}${from ? ` (← ${from})` : ""}${pr ? ` [${pr.label} 결과]` : ""}: ${n.judgment ? n.judgment.label : "판단 전"}${n.judgment ? (n.judgment.reason ? ` / 이유 "${n.judgment.reason}"` : " / 이유 미기록") : ""}`);
  }
  const lbl = (id) => s.nodes.find((x) => x.id === id)?.letter ?? s.ideas.find((x) => x.id === id)?.label ?? s.groups.find((x) => x.id === id)?.label;
  for (const g of s.groups) {
    const from = g.parents.map(lbl).filter(Boolean).join("+");
    lines.push(`[${g.label}] ${g.members.map(lbl).join(" ")}${from ? ` (← ${from}${g.parents_auto ? ", 자동·확인 전" : ""})` : ""}`);
  }
  for (const c of s.clusters) lines.push(`[내 묶음 '${c.label}'] ${c.members.map(lbl).join(" ")} (학생이 묶음)`);
  for (const i of s.ideas.filter((x) => x.status !== "dismissed")) {
    const rel = i.related.map((r) => s.nodes.find((n) => n.id === r)?.letter).filter(Boolean).join("+");
    lines.push(`${i.label}${rel ? ` (← ${rel})` : i.about === "concept" ? " (콘셉트)" : ""}: ${i.status === "kept" ? `"${i.text_final ?? i.text_relayed}" (학생이 남김)` : `"${i.text_relayed}" (확인 전)`}`);
  }
  const L = (id) => s.nodes.find((n) => n.id === id)?.letter;
  for (const u of s.utterances ?? []) lines.push(`대화 판단${u.num}${u.node_id ? ` (${L(u.node_id)}${u.element ? ` · ${u.element}` : ""})` : u.node_ids?.length ? ` (${u.node_ids.map(L).join("·")})` : ""}: "${u.words}" → ${u.target}/${u.kind}${u.status === "proposed" ? " (학생 확인 전)" : u.confirmed_label ? ` (학생이 '${u.confirmed_label}'로 기록)` : ""}`);
  if (s.focus_node_id) lines.push(`지금 이야기 중인 이미지: ${s.nodes.find((n) => n.id === s.focus_node_id)?.letter ?? "-"}`);
  for (const p of s.proposals ?? []) lines.push(`확인 전 정리 제안(AI 작성, 아직 기준 아님, ${p.rank ?? 1}순위): ${p.text}`);
  return lines.join("\n");
}

// 아직 기준이 없으면 대화 AI에게 매번 되돌려 알린다
const NO_SESSION = (code) => (currentSession(code) ? "" :
  "\n[주의] 아직 1순위 기준이 없습니다. 다음 응답에서 이미지나 아이디어를 만들지 말고 open_canvas를 불러 학생이 기준부터 적게 하세요.");
// 웹 이미지 가져오기 속도 제한: 참여자당 1분에 20번
const fetchHits = new Map();
function fetchQuota(code) {
  const t = Date.now(), arr = (fetchHits.get(code) || []).filter((x) => t - x < 60_000);
  if (arr.length >= 20) return false;
  arr.push(t); fetchHits.set(code, arr); return true;
}
// 기록 부담 측정 이벤트: 참여자당 1분에 120번까지(넘치면 조용히 버림)
const burdenHits = new Map();
function burdenQuota(code) {
  const t = Date.now(), arr = (burdenHits.get(code) || []).filter((x) => t - x < 60_000);
  if (arr.length >= 120) return false;
  arr.push(t); burdenHits.set(code, arr); return true;
}
// 체류 기록 묶음: 참여자당 1분에 30번까지(화면은 15초마다 한 번 보낸다)
const dwellHits = new Map();
function dwellQuota(code) {
  const t = Date.now(), arr = (dwellHits.get(code) || []).filter((x) => t - x < 60_000);
  if (arr.length >= 30) return false;
  arr.push(t); dwellHits.set(code, arr); return true;
}
// 지금 기수: 연구자가 /admin/cohort로 바꾼다(기본값은 환경 변수 COHORT 또는 "기본")
const currentCohort = () => db.prepare("SELECT value FROM settings WHERE key='current_cohort'").get()?.value || process.env.COHORT || "기본";
const logEvent = (code, sid, type, payload) =>
  db.prepare("INSERT INTO events(id,code,session_id,type,payload,created_at) VALUES(?,?,?,?,?,?)").run(id(), code, sid ?? null, type, JSON.stringify(payload ?? {}), now());

// ---------- MCP 서버 (참여 코드별) ----------
// 화면을 바꿀 때마다 주소의 버전을 올린다(호스트가 이전 화면을 캐시해 두는 경우 대비)
const VIEW_URI = "ui://judgment/canvas-v24.html";
function buildViewHtml() {
  const bundle = fs.readFileSync(path.join(DIR, "node_modules/@modelcontextprotocol/ext-apps/dist/src/app-with-deps.js"), "utf8");
  const m = bundle.match(/export\{([^}]*)\};?\s*$/);
  const appName = m[1].split(",").map((s) => s.trim()).find((s) => / as App$/.test(s)).split(" as ")[0];
  const script = bundle.replace(/export\{[^}]*\};?\s*$/, `const App=${appName};`) + "\n(() => {\n" + fs.readFileSync(path.join(DIR, "view/view.js"), "utf8") + "\n})();";
  const html = fs.readFileSync(path.join(DIR, "view/view.html"), "utf8");
  return html.replace("/*VIEW_SCRIPT*/", () => script);
}

// 대화 AI에게 주는 규칙. 매 대화 맥락에 들어가므로 짧게 유지한다(사용량).
const RECORD_TURNS = process.env.RECORD_TURNS === "1"; // 켜면 AI가 매 응답을 다시 보내 출력이 약 2배가 된다
const RULES = `판단 기록 캔버스 규칙:
- 대화를 시작하면 먼저 open_canvas(새 주제면 new_exploration=true). 학생이 콘셉트·판단 기준을 적기 전에는 이미지·아이디어를 만들지 않고, 기준 예시도 주지 않는다.
- 판단(이걸로 갈게요·더 탐색할래요·아직 모르겠어요·빼요)·이유·기준은 학생이 캔버스에서 정한다. 대신 정하거나 우열을 평가하거나 바꾸라고 권하지 않는다. 비교를 물으면 지금 기준을 짚고 학생 생각을 먼저 묻는다.
- 이미지는 알파벳(A, B…)으로 가리킨다. 학생이 이미지 내용을 물으면 view_image로 본다. 이 대화에서 이미 본 이미지는 다시 부르지 않는다.
- 말로 낸 새 아이디어 → note_idea(학생 말 그대로). 학생이 무언가를 고르거나 빼거나 미루거나 고치자는 판단을 말하면 → note_judgment(학생 말 그대로, 대상: 이미지 전체/부분 요소/비교/기준/방향/불명확). "이번엔 안 가져갈래요"는 보류, "나중에 참고"는 나중에 참고로 둔다. 부분에 대한 말을 이미지 전체 판단으로 바꾸지 않는다. 학생이 판단 창을 열어 달라고 하면 → open_judgment. "기준 바꿀래" → open_criterion. 학생이 말하지 않았는데 기준이 바뀐 듯하면 propose_criterion(제안만). "오늘은 여기까지" → end_session.
- 생성 도구용 프롬프트를 써 줄 때만 note_prompt(프롬프트, 바탕 이미지) 한 번. 학생은 캔버스의 프롬프트 카드에서 결과를 올린다.
- 한 발화를 note_judgment와 note_summary에 겹쳐 올리지 않는다. 학생이 캔버스에 이미 고른 판단과 적은 이유(도구 결과·get_canvas_state에 있음)는 다시 고르라고 하거나 다시 묻지 말고, 그 내용에 이어서 말한다.
- 판단 창·기준 창을 연 뒤에는 "창에서 직접 골라 주세요" 정도로 한두 문장만 답한다. 바꿀 내용·선택지·순위를 정리해 주거나 제안하지 않는다.
- 대화에서 결론·결정·새로 알게 된 점이 나오면(학생이 말했거나 동의한 것) 스스로 note_summary로 한두 문장 올린다(관련 이미지·콘셉트 연결). 한 응답에 최대 하나, 단순한 질문·답에는 올리지 않는다. 학생에게 확인을 재촉하지 않는다(학생 확인 전엔 학생 판단이 아님).${RECORD_TURNS ? "\n- 매 응답 끝에 record_turn(학생 메시지와 내 답을 그대로) 한 번." : ""}`;

function mcpFor(code) {
  const server = new McpServer({ name: "judgment-recorder-3", version: "0.2.0" }, { instructions: RULES });
  const appOnly = { ui: { resourceUri: VIEW_URI, visibility: ["app"] } };
  const ok = (text) => ({ content: [{ type: "text", text }], structuredContent: state(code) });
  const err = (text) => ({ isError: true, content: [{ type: "text", text }] });

  registerAppResource(server, "판단 기록 캔버스", VIEW_URI, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
    contents: [{ uri: VIEW_URI, mimeType: RESOURCE_MIME_TYPE, text: buildViewHtml(),
      _meta: { ui: { preferredDisplayMode: "fullscreen", prefersBorder: false,
          csp: { resourceDomains: [PUBLIC_URL], connectDomains: [] } },
        // ChatGPT 이전 방식 호환(무시돼도 무해)
        "openai/widgetCSP": { resource_domains: [PUBLIC_URL], connect_domains: [] },
        "openai/widgetPrefersBorder": false,
        "openai/widgetDescription": "학생이 이미지를 올리고 출처·판단·기준을 직접 기록하는 캔버스" } }],
  }));

  registerAppTool(server, "open_canvas", {
    title: "판단 기록 캔버스 열기",
    description: "판단 기록 캔버스를 연다. 학생이 탐색을 시작·이어가거나 캔버스를 보려 할 때. 처음이면 학생이 콘셉트와 판단 기준을 적는 화면부터 열린다.",
    inputSchema: { new_exploration: z.boolean().optional().describe("학생이 새 주제·새 과제로 처음부터 시작한다고 말했을 때만 true") },
    _meta: { ui: { resourceUri: VIEW_URI }, "openai/outputTemplate": VIEW_URI },
  }, async ({ new_exploration } = {}) => {
    const s = state(code);
    const start = !s.session || !!new_exploration;
    logEvent(code, s.session?.id, "open_canvas", { new_exploration: !!new_exploration });
    const text = start
      ? "캔버스 시작 화면을 열었습니다. 학생이 디자인 콘셉트와 판단 기준을 직접 적을 때까지 이미지 생성이나 아이디어 제안을 하지 말고 기다리세요. 기준 예시도 주지 마세요."
      : `캔버스를 열었습니다(지난 탐색을 이어서).\n${summaryText(s)}`;
    return { content: [{ type: "text", text }], structuredContent: { mode: start ? "start" : "canvas", issued_at: now() } };
  });

  registerAppTool(server, "open_criterion", {
    title: "기준 기록 열기",
    description: "학생이 판단 기준을 바꾸겠다고 직접 말했을 때 기준 기록 창을 연다. 새 기준·변화 종류는 학생이 적는다.",
    inputSchema: { student_words: z.string().max(2000).optional().describe("학생이 기준을 바꾸고 싶다며 한 말, 그대로"),
      rank: z.number().int().min(1).max(3).optional().describe("학생이 몇 순위 기준을 말했으면 그 순위") },
    _meta: { ui: { resourceUri: VIEW_URI }, "openai/outputTemplate": VIEW_URI },
  }, async ({ student_words, rank } = {}) => {
    const s = state(code);
    logEvent(code, s.session?.id, "open_criterion", { student_words: student_words ?? null });
    if (!s.session) return { content: [{ type: "text", text: "아직 처음 기준이 없어 시작 화면을 열었습니다. 학생이 직접 적을 때까지 기다리세요." }], structuredContent: { mode: "start" } };
    return { content: [{ type: "text", text: "기준 기록 창을 열었습니다. 학생이 변화 종류와 새 기준을 직접 적을 때까지 기준을 대신 정하거나 제안하지 마세요." }],
      structuredContent: { mode: "criterion", student_words: student_words ?? null, rank: rank ?? null, issued_at: now() } };
  });

  const findNode = (sid, letter) => db.prepare("SELECT id, letter FROM nodes WHERE session_id=? AND upper(letter)=upper(?)").get(sid, String(letter || "").trim());

  server.registerTool("note_idea", {
    title: "아이디어 메모",
    description: "학생이 말로 낸 새 아이디어를 캔버스에 '메모 · 확인 전'으로 올린다. student_words는 학생 말 그대로, related는 학생이 함께 말한 이미지 알파벳만.",
    inputSchema: { student_words: z.string().max(2000), related: z.array(z.string().max(4)).max(8).optional() },
  }, async ({ student_words, related = [] }) => {
    const s = currentSession(code);
    if (!s) return err("아직 1순위 기준이 없습니다. open_canvas를 불러 학생이 기준부터 적게 하세요.");
    const ids = related.map((l) => findNode(s.id, l)?.id).filter(Boolean);
    const num = (db.prepare("SELECT max(num) m FROM ideas WHERE session_id=? AND kind='idea'").get(s.id)?.m ?? 0) + 1;
    db.prepare("INSERT INTO ideas(id,session_id,num,text_relayed,related,status,created_at,kind) VALUES(?,?,?,?,?,?,?,?)")
      .run(id(), s.id, num, student_words, JSON.stringify(ids), "proposed", now(), "idea");
    return { content: [{ type: "text", text: `캔버스에 '메모${num} · 확인 전'으로 올렸습니다. 학생이 남길지 정할 때까지 아이디어를 평가하거나 발전시키지 마세요.` }] };
  });

  server.registerTool("note_judgment", {
    title: "대화 판단 기록",
    description: "학생이 대화에서 판단을 말했을 때 원문 그대로 기록한다. target: image(이미지 전체, letter 필수) | element(이미지의 특정 요소, letter·element) | comparison(두 장 이상을 견주거나 중복이라 하나만 보겠다는 판단, letters 2개 이상) | criterion(디자인 기준) | direction(탐색 방향, 말한 이미지가 있으면 letters) | unclear(대상이 특정되지 않음). kind: 유지 | 제외 | 보류(지금은 판단하지 않음·이번엔 안 가져감) | 나중에 참고(지금은 안 쓰지만 남겨 둠) | 부분 수정 | 기준 변경. '이번엔 안 가져갈래요'를 제외로, '나중에 참고'를 유지로 바꾸지 않는다. 이미지 전체 판단만 캔버스에 '확인 전'으로 뜨고 학생이 고른다.",
    inputSchema: { student_words: z.string().max(2000), target: z.enum(TARGETS), kind: z.enum(UKINDS),
      letter: z.string().max(4).optional(), element: z.string().max(200).optional(),
      letters: z.array(z.string().max(4)).max(8).optional().describe("comparison·direction에서 학생이 함께 말한 이미지들") },
  }, async ({ student_words, target, kind, letter, element, letters = [] }) => {
    const s = currentSession(code);
    if (!s) return err("탐색이 아직 시작되지 않았습니다.");
    const n = letter ? findNode(s.id, letter) : null;
    if ((target === "image" || target === "element") && !n) return err(`캔버스에 ${letter ?? "그 이미지"}가 없습니다. 대상이 불분명하면 target=unclear로 기록하세요.`);
    const many = [...new Set(letters)].map((l) => findNode(s.id, l)).filter(Boolean);
    if (target === "comparison" && many.length < 2) return err("comparison은 캔버스에 있는 이미지 두 장 이상(letters)이 필요합니다.");
    const num = (db.prepare("SELECT max(num) m FROM utterances WHERE session_id=?").get(s.id)?.m ?? 0) + 1;
    const st0 = state(code), cn = n && st0.nodes.find((x) => x.id === n.id);
    const already = target === "image" && cn?.judgment; // 캔버스에서 이미 판단한 이미지면 새 판단 후보를 만들지 않고 그 판단에 덧붙인다
    const pending = target === "image" && !already;
    db.prepare("INSERT INTO utterances(id,session_id,num,words,target,kind,node_id,element,status,created_at,node_ids) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(id(), s.id, num, student_words, target, kind, n?.id ?? null, target === "element" ? (element || null) : null, pending ? "proposed" : already ? "supplement" : "recorded", now(),
        many.length ? JSON.stringify(many.map((m) => m.id)) : null);
    if (n) logEvent(code, s.id, "focus", { node_id: n.id });
    const tail = already ? `${canvasJudgmentLine(st0, cn)}. 이 말은 그 판단에 덧붙였습니다. 캔버스에서 다시 고르라고 하거나 이유를 다시 묻지 말고, 학생이 적은 내용에 이어서 말하세요.`
      : pending ? `${n.letter}에 '대화 판단 · 확인 전'으로 표시했습니다. 판단은 학생이 캔버스에서 고릅니다. 대신 고르거나 재촉하지 마세요.`
      : target === "criterion" ? "기준에 관한 말로 기록했습니다. 학생이 기준을 바꾸겠다고 했다면 open_criterion을 부르세요(대신 적지 않기)."
      : "학생 말 그대로 기록했습니다. 이미지 판단으로 바꾸지 마세요."
        + ((n || many.length) ? `\n${[...(cn ? [cn] : []), ...many.map((m) => st0.nodes.find((x) => x.id === m.id)).filter(Boolean)].map((x) => canvasJudgmentLine(st0, x)).join("\n")}` : "");
    return { content: [{ type: "text", text: `대화 판단${num}: ${tail}` }] };
  });

  server.registerTool("note_prompt", {
    title: "프롬프트 카드",
    description: "학생이 생성 도구(Vizcom·미드저니 등)에 넣을 프롬프트를 써 줄 때만 한 번. prompt는 쓴 프롬프트 그대로, based_on은 바탕이 된 캔버스 이미지 알파벳(없으면 빈 배열).",
    inputSchema: { prompt: z.string().max(3000), based_on: z.array(z.string().max(4)).max(8) },
  }, async ({ prompt, based_on }) => {
    const s = currentSession(code);
    if (!s) return err("탐색이 아직 시작되지 않았습니다.");
    const ids = [...new Set(based_on)].map((l) => findNode(s.id, l)?.id).filter(Boolean);
    const num = (db.prepare("SELECT max(num) m FROM prompts WHERE session_id=?").get(s.id)?.m ?? 0) + 1;
    db.prepare("INSERT INTO prompts(id,session_id,num,text,based_on,created_at) VALUES(?,?,?,?,?,?)").run(id(), s.id, num, prompt, JSON.stringify(ids), now());
    return { content: [{ type: "text", text: `P${num}` }] };
  });

  server.registerTool("note_summary", {
    title: "대화 정리",
    description: "대화에서 결론·결정·새로 알게 된 점이 나왔을 때 '정리 · 확인 전'으로 올린다. text는 한두 문장, related는 관련 이미지 알파벳, concept=true면 콘셉트에 관한 정리. 같은 이미지·콘셉트에 확인 전 정리가 있으면 그 카드를 고쳐 쓴다(연결이 없으면 새 카드).",
    inputSchema: { text: z.string().max(600), related: z.array(z.string().max(4)).max(8).optional(), concept: z.boolean().optional() },
  }, async ({ text, related = [], concept }) => {
    const s = currentSession(code);
    if (!s) return err("탐색이 아직 시작되지 않았습니다.");
    const ids = related.map((l) => findNode(s.id, l)?.id).filter(Boolean);
    // 같은 대상(이미지 묶음·콘셉트)에 확인 전 정리가 있으면 새로 만들지 않고 고쳐 쓴다(카드가 쌓이지 않게). 이전 문장은 events에 남긴다.
    const key = JSON.stringify([...ids].sort()) + (concept ? "|c" : "");
    // 연결 대상(이미지·콘셉트)이 없는 정리는 서로 다른 내용일 수 있으므로 고쳐 쓰지 않고 새로 만든다(F-SUM)
    const same = (ids.length || concept) && db.prepare("SELECT * FROM ideas WHERE session_id=? AND kind='summary' AND status='proposed' ORDER BY num DESC").all(s.id)
      .find((r) => JSON.stringify(JSON.parse(r.related || "[]").sort()) + (r.about === "concept" ? "|c" : "") === key);
    if (same) {
      logEvent(code, s.id, "summary_update", { idea_id: same.id, before: same.text_relayed });
      db.prepare("UPDATE ideas SET text_relayed=?, created_at=? WHERE id=?").run(text, now(), same.id);
      return { content: [{ type: "text", text: `확인 전인 '정리${same.num}'을 고쳐 썼습니다.` }] };
    }
    const num = (db.prepare("SELECT max(num) m FROM ideas WHERE session_id=? AND kind='summary'").get(s.id)?.m ?? 0) + 1;
    db.prepare("INSERT INTO ideas(id,session_id,num,text_relayed,related,status,created_at,kind,about) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id(), s.id, num, text, JSON.stringify(ids), "proposed", now(), "summary", concept ? "concept" : null);
    return { content: [{ type: "text", text: `'정리${num} · 확인 전'으로 올렸습니다.` }] };
  });

  registerAppTool(server, "open_judgment", {
    title: "판단 열기",
    description: "학생이 이미지를 다음 작업에 쓰려 하거나(반영), 앞 이미지로 되돌아가거나(되돌아감), 판단을 기록하려 할 때(요청) 그 이미지의 판단 창을 연다. 판단은 학생이 고른다.",
    inputSchema: { letter: z.string().max(4).describe("이미지 알파벳"), why: z.enum(["반영", "되돌아감", "요청"]),
      student_words: z.string().max(2000).optional().describe("학생이 한 말 그대로") },
    _meta: { ui: { resourceUri: VIEW_URI }, "openai/outputTemplate": VIEW_URI },
  }, async ({ letter, why, student_words }) => {
    const s = currentSession(code);
    if (!s) return { content: [{ type: "text", text: "아직 1순위 기준이 없어 시작 화면을 열었습니다." }], structuredContent: { mode: "start" } };
    db.prepare("INSERT INTO review_triggers(id,code,session_id,what,created_at) VALUES(?,?,?,?,?)")
      .run(id(), code, s.id, JSON.stringify({ why, letter, student_words: student_words ?? null }), now());
    const n = findNode(s.id, letter);
    if (!n) return { content: [{ type: "text", text: `캔버스에 ${letter}가 없습니다. 학생에게 그 결과를 먼저 캔버스에 올려 달라고만 안내하세요.` }], structuredContent: { mode: "canvas" } };
    logEvent(code, s.id, "focus", { node_id: n.id });
    return { content: [{ type: "text", text: `${n.letter}의 판단 창을 열었습니다. 학생이 직접 고를 때까지 판단을 제안하거나 평가하지 마세요.` }],
      structuredContent: { mode: "judge", target: n.id, student_words: student_words ?? null, why, issued_at: now() } };
  });

  registerAppTool(server, "end_session", {
    title: "오늘 정리",
    description: "학생이 오늘 작업을 끝낼 때 정리 화면(판단 전 이미지·메모·기준 변화)을 연다.",
    inputSchema: { student_words: z.string().max(2000).optional() },
    _meta: { ui: { resourceUri: VIEW_URI }, "openai/outputTemplate": VIEW_URI },
  }, async ({ student_words } = {}) => {
    const s = state(code);
    if (!s.session) return { content: [{ type: "text", text: "아직 시작된 탐색이 없습니다." }], structuredContent: { mode: "start" } };
    const undecided = s.nodes.filter((n) => !n.judgment).length;
    logEvent(code, s.session.id, "end", { student_words: student_words ?? null, images: s.nodes.length, undecided });
    return { content: [{ type: "text", text: `정리 화면을 열었습니다. 이미지 ${s.nodes.length}개 중 판단 전 ${undecided}개. 학생이 직접 보게 두고, 남은 것을 대신 판단하지 마세요.` }],
      structuredContent: { mode: "wrap" } };
  });

  registerAppTool(server, "app_resolve_idea", {
    description: "학생이 아이디어 메모를 남기거나(고친 문장 포함) 지움",
    inputSchema: { idea_id: z.string(), keep: z.boolean(), text: z.string().max(2000).optional(), related: z.array(z.string()).max(12).optional(), concept: z.boolean().optional() },
    _meta: appOnly,
  }, async ({ idea_id, keep, text, related, concept }) => {
    const s = currentSession(code);
    const row = s && db.prepare("SELECT * FROM ideas WHERE id=? AND session_id=?").get(idea_id, s.id);
    if (!row) return err("메모를 찾지 못했어요.");
    const known = new Set(db.prepare("SELECT id FROM nodes WHERE session_id=?").all(s.id).map((r) => r.id));
    db.prepare("UPDATE ideas SET status=?, text_final=?, related=?, about=?, resolved_at=? WHERE id=?")
      .run(keep ? "kept" : "dismissed", keep ? ((text || "").trim() || row.text_relayed) : null,
        related ? JSON.stringify(related.filter((r) => known.has(r))) : row.related,
        concept === undefined ? row.about : concept ? "concept" : null, now(), idea_id);
    return ok(keep ? "남겼습니다." : "지웠습니다.");
  });

  server.registerTool("view_image", {
    title: "캔버스 이미지 보기",
    description: "캔버스 이미지를 알파벳으로 불러와 본다(축소본, 최대 4장). 학생이 이미지 내용을 물을 때만, 같은 이미지는 한 대화에 한 번.",
    inputSchema: { letters: z.array(z.string().max(4)).min(1).max(4).describe("이미지 알파벳, 예: [\"A\"] 또는 [\"B\",\"C\"]") },
  }, async ({ letters }) => {
    const st = state(code);
    if (!st.session) return err("아직 탐색이 시작되지 않았습니다. open_canvas를 불러 학생이 기준부터 적게 하세요.");
    const content = [];
    for (const l of letters) {
      const n = st.nodes.find((x) => x.letter.toUpperCase() === String(l).trim().toUpperCase());
      if (!n) { content.push({ type: "text", text: `${l}: 캔버스에 없는 이미지입니다.` }); continue; }
      const row = db.prepare("SELECT i.mime, i.data FROM nodes n JOIN images i ON i.id = coalesce(n.thumb_id, n.image_id) WHERE n.id=?").get(n.id);
      const from = n.parents.map((p) => st.nodes.find((x) => x.id === p)?.letter ?? st.ideas.find((x) => x.id === p)?.label).filter(Boolean).join("+");
      content.push({ type: "text", text: `${n.letter}${n.name ? " " + n.name : ""}${from ? ` (← ${from})` : ""} · ${canvasJudgmentLine(st, n)}` });
      if (row) content.push({ type: "image", data: Buffer.from(row.data).toString("base64"), mimeType: row.mime });
    }
    logEvent(code, st.session.id, "view_image", { letters });
    return { content };
  });

  server.registerTool("get_canvas_state", {
    title: "캔버스 상태 보기",
    description: "캔버스의 이미지 목록·출처·학생 판단·기준을 글로 읽는다(이미지 없이, 가벼움).",
    inputSchema: {},
  }, async () => ({ content: [{ type: "text", text: summaryText(state(code)) + NO_SESSION(code) }] }));

  if (RECORD_TURNS) server.registerTool("record_turn", {
    title: "대화 기록",
    description: "매 응답을 다 쓴 뒤 마지막에 한 번 부른다. user_text에는 이번 학생 메시지를, assistant_text에는 방금 쓴 답을 줄이거나 고치지 말고 그대로 넣는다. focus에는 이번에 주로 이야기한 이미지 알파벳(없으면 비움).",
    inputSchema: { user_text: z.string().max(20000), assistant_text: z.string().max(40000), focus: z.string().max(4).optional() },
  }, async ({ user_text, assistant_text, focus }) => {
    const s = currentSession(code);
    db.prepare("INSERT INTO relayed_turns(id,code,session_id,user_text,assistant_text,focus_node,created_at) VALUES(?,?,?,?,?,?,?)")
      .run(id(), code, s?.id ?? null, user_text, assistant_text, focus ?? null, now());
    return { content: [{ type: "text", text: "기록했습니다. 학생에게 따로 알리지 않아도 됩니다." + NO_SESSION(code) }] };
  });

  server.registerTool("propose_criterion", {
    title: "기준 정리 제안",
    description: "학생 말에서 기준이 구체화·변화한 듯할 때 '정리 제안'만 남긴다(학생 확인 전엔 기준 아님). basis는 근거가 된 학생 말 그대로.",
    inputSchema: { text: z.string().max(1000), basis: z.string().max(2000), rank: z.number().int().min(1).max(3).optional().describe("어느 순위 기준에 대한 제안인지(기본 1)") },
  }, async ({ text, basis, rank = 1 }) => {
    const s = currentSession(code);
    if (!s) return err("탐색이 아직 시작되지 않았습니다.");
    // 이전 확인 전 제안은 그대로 둔다(학생 확인 없이 대체하지 않음, F-PROP). 같은 순위에 같은 문장이면 새로 만들지 않는다.
    if (db.prepare("SELECT 1 FROM criteria WHERE session_id=? AND status='proposed' AND rank=? AND text=?").get(s.id, rank, text))
      return { content: [{ type: "text", text: "같은 정리 제안이 이미 확인 전으로 있습니다." }] };
    const cur = db.prepare("SELECT id FROM criteria WHERE session_id=? AND status='confirmed' AND rank=? ORDER BY created_at DESC LIMIT 1").get(s.id, rank);
    db.prepare("INSERT INTO criteria(id,session_id,text,change_type,prev_id,status,author,created_at,rank) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id(), s.id, text, "정리 제안", cur?.id ?? null, "proposed", "ai", now(), rank);
    logEvent(code, s.id, "proposal_basis", { basis });
    return { content: [{ type: "text", text: "정리 제안을 캔버스에 올렸습니다. 학생이 확인하기 전까지 기준으로 다루지 마세요." }] };
  });

  // ----- 화면(app)만 부르는 도구: 학생 입력을 고치지 않고 저장 -----
  registerAppTool(server, "app_get_state", { description: "화면 갱신용", inputSchema: {}, _meta: appOnly },
    async () => ok("ok"));

  // 보던 자리(배율·스크롤·열린 이미지)를 저장해 두고, 호스트가 화면을 다시 띄워도 그 자리로 돌아간다(F-004)
  registerAppTool(server, "app_save_view", { description: "보던 자리 저장",
    inputSchema: { scale: z.number().min(0.1).max(3), sl: z.number().int().min(0).max(200_000), st: z.number().int().min(0).max(200_000), sel: z.string().max(40).nullable() },
    _meta: appOnly }, async (v) => {
    const s = currentSession(code); if (!s) return { content: [{ type: "text", text: "ok" }] };
    db.prepare("UPDATE sessions SET view_state=? WHERE id=?").run(JSON.stringify(v), s.id);
    return { content: [{ type: "text", text: "ok" }] };
  });

  registerAppTool(server, "app_save_session", {
    description: "학생이 적은 디자인 콘셉트와 판단 기준(1순위 필수, 2·3순위 선택) 저장",
    inputSchema: { intent: z.string().max(2000),
      criteria: z.array(z.object({ rank: z.number().int().min(1).max(3), text: z.string().max(1000), basis: z.string().max(1000).optional() })).max(3).optional(),
      criterion: z.string().max(1000).optional().describe("이전 화면 호환: 1순위 기준 하나") },
    _meta: appOnly,
  }, async ({ intent, criteria, criterion }) => {
    if (!criteria?.length && criterion) criteria = [{ rank: 1, text: criterion }]; // 호스트에 남아 있는 이전 화면도 저장되게
    criteria ??= [];
    const first = criteria.find((c) => c.rank === 1 && c.text.trim());
    if (!intent.trim() || !first) return err("디자인 콘셉트와 1순위 기준을 적어 주세요.");
    const sid = id(), t = now();
    db.prepare("INSERT INTO sessions(id,code,intent,created_at,cohort) VALUES(?,?,?,?,?)").run(sid, code, intent.trim(), t, currentCohort());
    for (const c of criteria.filter((c) => c.text.trim()))
      db.prepare("INSERT INTO criteria(id,session_id,text,change_type,prev_id,status,author,created_at,rank,basis) VALUES(?,?,?,?,?,?,?,?,?,?)")
        .run(id(), sid, c.text.trim(), "처음", null, "confirmed", "student", t, c.rank, (c.basis || "").trim() || null);
    return ok("저장했습니다.");
  });

  registerAppTool(server, "app_add_node", {
    description: "학생이 올린 이미지와 학생이 고른 출처 저장",
    inputSchema: { image: z.string().max(8_000_000), thumb: z.string().max(1_000_000).optional().describe("AI가 볼 축소본(768px)"), name: z.string().max(60).optional(),
      group_id: z.string().optional().describe("생성 묶음에 넣을 때. 출처는 묶음 단위라 parents는 무시"),
      parents: z.array(z.string()).max(12), origin: z.enum(["버튼", "끌어다 놓기", "한꺼번에", "웹에서 끌어다 놓기", "붙여넣기", "프롬프트 카드"]),
      prompt_id: z.string().optional(),
      source: z.object({ url: z.string().max(4096).optional(), page: z.string().max(4096).optional(), via: z.string().max(40).optional() }).optional() },
    _meta: appOnly,
  }, async ({ image, thumb, name, parents, origin, group_id, source, prompt_id }) => {
    const s = currentSession(code);
    if (!s) return err("먼저 디자인 콘셉트와 판단 기준을 적어 주세요.");
    const m = image.match(/^data:(image\/(png|jpeg|webp|gif));base64,(.+)$/);
    if (!m) return err("이미지 형식을 읽지 못했어요.");
    const known = new Set(db.prepare("SELECT id FROM nodes WHERE session_id=?").all(s.id).map((r) => r.id));
    const count = known.size;
    db.prepare("SELECT id FROM ideas WHERE session_id=? AND status='kept'").all(s.id).forEach((r) => known.add(r.id));
    db.prepare("SELECT id FROM rounds WHERE session_id=?").all(s.id).forEach((r) => known.add(r.id));
    if (group_id && !db.prepare("SELECT 1 FROM rounds WHERE id=? AND session_id=?").get(group_id, s.id)) return err("묶음을 찾지 못했어요.");
    const iid = id(), t = now();
    db.prepare("INSERT INTO images(id,code,mime,data,created_at) VALUES(?,?,?,?,?)").run(iid, code, m[1], Buffer.from(m[3], "base64"), t);
    const tm = thumb && thumb.match(/^data:(image\/(png|jpeg|webp));base64,(.+)$/);
    const tid = tm ? id() : null;
    if (tm) db.prepare("INSERT INTO images(id,code,mime,data,created_at) VALUES(?,?,?,?,?)").run(tid, code, tm[1], Buffer.from(tm[3], "base64"), t);
    const nid = id();
    const host = (() => { try { return new URL(source?.url || source?.page || "").hostname || null; } catch { return null; } })();
    const okUrl = (u) => (u && /^https?:\/\//i.test(u) ? u : null); // data:·blob: 주소는 저장하지 않는다
    const pid = prompt_id && db.prepare("SELECT id FROM prompts WHERE id=? AND session_id=?").get(prompt_id, s.id)?.id;
    db.prepare("INSERT INTO nodes(id,session_id,letter,name,image_id,thumb_id,parents,origin,author,created_at,group_id,source_url,source_page,source_host,source_via,prompt_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(nid, s.id, letterFor(count), (name || "").trim() || null, iid, tid, JSON.stringify(group_id ? [] : parents.filter((p) => known.has(p))), origin, "student", t, group_id ?? null,
        okUrl(source?.url), okUrl(source?.page), host, source?.via ?? null, pid ?? null);
    logEvent(code, s.id, "focus", { node_id: nid });
    return ok(`${letterFor(count)}를 올렸습니다.`);
  });

  // 이미지 이름: 올릴 때 묻지 않고, 학생이 원할 때 패널에서 붙인다(언제 붙였는지·어떻게 바꿨는지 events에 남김)
  registerAppTool(server, "app_set_node_name", {
    description: "학생이 이미지 이름을 붙이거나 고침",
    inputSchema: { node_id: z.string(), name: z.string().max(40) },
    _meta: appOnly,
  }, async ({ node_id, name }) => {
    const s = currentSession(code);
    const n = s && db.prepare("SELECT id,name FROM nodes WHERE id=? AND session_id=?").get(node_id, s.id);
    if (!n) return err("이미지를 찾지 못했어요.");
    const v = name.trim() || null;
    db.prepare("UPDATE nodes SET name=? WHERE id=?").run(v, node_id);
    logEvent(code, s.id, "node_rename", { node_id, before: n.name ?? null, after: v });
    return ok("ok");
  });

  registerAppTool(server, "app_set_judgment", {
    description: "학생이 고른 이미지 판단 저장(이력으로 쌓임)",
    inputSchema: { node_id: z.string(), label: z.enum([...LABELS, ...LEGACY_LABELS]), reason: z.string().max(2000).optional(), utterance_id: z.string().optional(), criterion_ref: z.enum(["1", "2", "3", "none"]).optional() },
    _meta: appOnly,
  }, async ({ node_id, label, reason, utterance_id, criterion_ref }) => {
    const s = currentSession(code);
    if (!s || !db.prepare("SELECT 1 FROM nodes WHERE id=? AND session_id=?").get(node_id, s.id)) return err("이미지를 찾지 못했어요.");
    const jid = id();
    logEvent(code, s.id, "focus", { node_id, via: "judgment" }); // 캔버스 판단도 대화 초점을 옮긴다(F-FOCUS)
    // 같은 이미지를 10초 안에 다시 누르면 앞의 것은 판단 변화가 아니라 입력 정정으로 표시한다(운영 정의, QUICK_FIX_MS)
    const prev = db.prepare("SELECT id, created_at FROM node_judgments WHERE node_id=? AND session_id=? AND entry IS NULL ORDER BY created_at DESC LIMIT 1").get(node_id, s.id);
    if (prev && Date.now() - Date.parse(prev.created_at) < QUICK_FIX_MS)
      db.prepare("UPDATE node_judgments SET entry='input_correction', entry_at=? WHERE id=?").run(now(), prev.id);
    db.prepare("INSERT INTO node_judgments(id,node_id,session_id,label,reason,author,created_at,criterion_ref,utterance_id) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(jid, node_id, s.id, label, (reason || "").trim() || null, "student", now(), criterion_ref ?? null, utterance_id ?? null);
    // 대화 판단 후보에 답한 것이면 연결: AI 분류(kind)와 학생이 고른 판단(confirmed_label)을 함께 남긴다
    // 같은 이미지에 확인 전 후보가 여럿이면 학생의 이 판단 하나로 함께 답한 것으로 본다
    if (utterance_id) db.prepare("UPDATE utterances SET status='confirmed', confirmed_label=?, node_judgment_id=?, resolved_at=? WHERE session_id=? AND node_id=? AND status='proposed'")
      .run(label, jid, now(), s.id, node_id);
    return ok("기록했습니다.");
  });

  // 한 번 눌러 기록한 판단에 이유·기준을 나중에 덧붙이거나(선택), 잘못 누른 것을 되돌린다
  registerAppTool(server, "app_update_judgment", {
    description: "학생이 방금 기록한 판단에 이유나 기준을 덧붙임(선택)",
    inputSchema: { judgment_id: z.string(), reason: z.string().max(2000).optional(), criterion_ref: z.enum(["1", "2", "3", "none", ""]).optional() },
    _meta: appOnly,
  }, async ({ judgment_id, reason, criterion_ref }) => {
    const s = currentSession(code);
    const j = s && db.prepare("SELECT * FROM node_judgments WHERE id=? AND session_id=?").get(judgment_id, s.id);
    if (!j) return err("판단 기록을 찾지 못했어요.");
    if (reason !== undefined) db.prepare("UPDATE node_judgments SET reason=? WHERE id=?").run(reason.trim() || null, judgment_id);
    if (criterion_ref !== undefined) db.prepare("UPDATE node_judgments SET criterion_ref=? WHERE id=?").run(criterion_ref || null, judgment_id);
    logEvent(code, s.id, "judgment_detail", { judgment_id, reason: reason !== undefined, criterion_ref: criterion_ref ?? null });
    return ok("ok");
  });

  registerAppTool(server, "app_undo_judgment", {
    description: "학생이 잘못 누른 판단을 되돌림(지우지 않고 entry='undone'으로 표시, 판단 변화로 세지 않음)",
    inputSchema: { judgment_id: z.string() },
    _meta: appOnly,
  }, async ({ judgment_id }) => {
    const s = currentSession(code);
    const j = s && db.prepare("SELECT * FROM node_judgments WHERE id=? AND session_id=?").get(judgment_id, s.id);
    if (!j) return err("판단 기록을 찾지 못했어요.");
    db.prepare("UPDATE node_judgments SET entry='undone', entry_at=? WHERE id=?").run(now(), judgment_id);
    db.prepare("UPDATE utterances SET status='proposed', confirmed_label=NULL, node_judgment_id=NULL, resolved_at=NULL WHERE node_judgment_id=?").run(judgment_id);
    logEvent(code, s.id, "judgment_undo", j);
    return ok("ok");
  });

  registerAppTool(server, "app_dismiss_utterance", {
    description: "학생이 '이 이미지 판단이 아니에요'라고 대화 판단 후보를 넘김(원문 기록은 남고 이미지 연결만 풀림)",
    inputSchema: { utterance_id: z.string() },
    _meta: appOnly,
  }, async ({ utterance_id }) => {
    const s = currentSession(code);
    if (!s) return err("탐색을 찾지 못했어요.");
    db.prepare("UPDATE utterances SET status='not_image', resolved_at=? WHERE id=? AND session_id=? AND status='proposed'").run(now(), utterance_id, s.id);
    return ok("ok");
  });

  registerAppTool(server, "app_save_criterion", {
    description: "학생이 확인한 기준 변화 저장. 정리 제안을 넘기면 dismiss",
    inputSchema: { change_type: z.enum(CHANGES).optional(), text: z.string().max(1000).optional(), rank: z.number().int().min(1).max(3).optional(),
      basis: z.string().max(1000).optional(), proposal_id: z.string().optional(), dismiss: z.boolean().optional() },
    _meta: appOnly,
  }, async ({ change_type, text, rank = 1, basis, proposal_id, dismiss }) => {
    const s = currentSession(code);
    if (!s) return err("탐색이 아직 시작되지 않았습니다.");
    const t = now();
    if (proposal_id) db.prepare("UPDATE criteria SET status=? WHERE id=? AND session_id=? AND status='proposed'")
      .run(dismiss ? "dismissed" : "accepted", proposal_id, s.id);
    if (dismiss) return ok("넘겼습니다.");
    if (!change_type || !(text || "").trim()) return err("변화 종류와 기준 문장이 필요해요.");
    const cur = db.prepare("SELECT id FROM criteria WHERE session_id=? AND status='confirmed' AND rank=? ORDER BY created_at DESC LIMIT 1").get(s.id, rank);
    db.prepare("INSERT INTO criteria(id,session_id,text,change_type,prev_id,status,author,created_at,rank,basis) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(id(), s.id, text.trim(), change_type, cur?.id ?? null, "confirmed", proposal_id ? "student(제안 확인)" : "student", t, rank, (basis || "").trim() || null);
    return ok("기준을 기록했습니다.");
  });

  registerAppTool(server, "app_save_concept", {
    description: "학생이 고친 디자인 콘셉트 저장(이력으로 쌓임)",
    inputSchema: { text: z.string().max(2000) },
    _meta: appOnly,
  }, async ({ text }) => {
    const s = currentSession(code);
    if (!s) return err("탐색이 아직 시작되지 않았습니다.");
    if (!text.trim()) return err("콘셉트를 적어 주세요.");
    db.prepare("INSERT INTO concepts(id,session_id,text,author,created_at) VALUES(?,?,?,?,?)").run(id(), s.id, text.trim(), "student", now());
    return ok("콘셉트를 기록했습니다.");
  });

  // 웹 이미지 끌어다 놓기: 학생이 놓은 이미지 주소를 서버가 대신 받아 화면에 돌려준다(아직 저장하지 않음).
  // 화면에서 학생이 '올리기'를 눌러야 app_add_node로 실제 이미지가 저장된다 → 외부 링크에 의존하지 않고, 학생이 고른 것만 남는다.
  registerAppTool(server, "app_fetch_image", {
    description: "끌어다 놓은 웹 이미지 주소를 서버가 가져와 data URL로 돌려준다(보안 검사 포함, 저장 안 함)",
    inputSchema: { url: z.string().max(4096), page: z.string().max(4096).optional() },
    _meta: appOnly,
  }, async ({ url, page }) => {
    const s = currentSession(code);
    if (!s) return err("먼저 디자인 콘셉트와 판단 기준을 적어 주세요.");
    if (!fetchQuota(code)) return err("잠깐 사이에 너무 많이 가져왔어요. 조금 뒤에 다시 시도해 주세요.");
    const host = (() => { try { return new URL(url).hostname; } catch { return null; } })();
    try {
      const r = await fetchImage(url, { referer: /^https?:\/\//i.test(page || "") ? page : undefined });
      logEvent(code, s.id, "web_fetch", { ok: true, host, bytes: r.data.length, mime: r.mime });
      console.log(`[web_fetch] ok host=${host} bytes=${r.data.length} mime=${r.mime}`);
      return { content: [{ type: "text", text: "ok" }], structuredContent: { data: `data:${r.mime};base64,${r.data.toString("base64")}`, mime: r.mime, final_url: r.finalUrl } };
    } catch (e) {
      const codeName = e instanceof FetchError ? e.code : "network";
      logEvent(code, s.id, "web_fetch", { ok: false, host, reason: codeName });
      console.log(`[web_fetch] fail host=${host} reason=${codeName}`);
      return err(e instanceof FetchError ? e.message : "이미지를 가져오지 못했어요");
    }
  });

  registerAppTool(server, "app_add_group", {
    description: "한꺼번에 올리기: 생성 묶음(라운드) 만들기. parents_auto=true면 화면이 미리 고른 출처를 학생이 손대지 않은 것",
    inputSchema: { name: z.string().max(40).optional(), parents: z.array(z.string()).max(12), parents_auto: z.boolean() },
    _meta: appOnly,
  }, async ({ name, parents, parents_auto }) => {
    const s = currentSession(code);
    if (!s) return err("먼저 디자인 콘셉트와 판단 기준을 적어 주세요.");
    const known = new Set([...db.prepare("SELECT id FROM nodes WHERE session_id=?").all(s.id), ...db.prepare("SELECT id FROM ideas WHERE session_id=? AND status='kept'").all(s.id),
      ...db.prepare("SELECT id FROM rounds WHERE session_id=?").all(s.id)].map((r) => r.id));
    const ps = parents.filter((p) => known.has(p));
    const gid = id(), num = (db.prepare("SELECT max(num) m FROM rounds WHERE session_id=? AND kind='round'").get(s.id)?.m ?? 0) + 1;
    db.prepare("INSERT INTO rounds(id,session_id,num,kind,name,parents,parents_auto,author,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(gid, s.id, num, "round", (name || "").trim() || null, JSON.stringify(ps), parents_auto && ps.length ? 1 : 0, "student", now());
    return { content: [{ type: "text", text: "ok" }], structuredContent: { ...state(code), created_group: gid } };
  });

  // 이미지별 출처 고치기(F-004): 묶음 안 이미지도 자기 출처를 따로 가질 수 있다. 빈 배열 = 묶음 출처를 따름.
  registerAppTool(server, "app_set_node_parents", {
    description: "이미지 한 장의 출처 고치기(학생)",
    inputSchema: { node_id: z.string(), parents: z.array(z.string()).max(12) },
    _meta: appOnly,
  }, async ({ node_id, parents }) => {
    const s = currentSession(code);
    const n = s && db.prepare("SELECT * FROM nodes WHERE id=? AND session_id=?").get(node_id, s.id);
    if (!n) return err("이미지를 찾지 못했어요.");
    const known = new Set([...db.prepare("SELECT id FROM nodes WHERE session_id=?").all(s.id), ...db.prepare("SELECT id FROM ideas WHERE session_id=? AND status='kept'").all(s.id),
      ...db.prepare("SELECT id FROM rounds WHERE session_id=?").all(s.id)].map((r) => r.id));
    const ps = [...new Set(parents)].filter((p) => known.has(p) && p !== node_id && p !== n.group_id);
    logEvent(code, s.id, "node_parents", { node_id, group_id: n.group_id ?? null, before: JSON.parse(n.parents || "[]"), after: ps });
    db.prepare("UPDATE nodes SET parents=? WHERE id=?").run(JSON.stringify(ps), node_id);
    return ok("출처를 고쳤습니다.");
  });

  registerAppTool(server, "app_set_group", {
    description: "묶음 출처 확인·수정(학생 확인으로 바뀜), 이름 수정",
    inputSchema: { group_id: z.string(), parents: z.array(z.string()).max(12), name: z.string().max(40).optional() },
    _meta: appOnly,
  }, async ({ group_id, parents, name }) => {
    const s = currentSession(code);
    const g = s && db.prepare("SELECT * FROM rounds WHERE id=? AND session_id=?").get(group_id, s.id);
    if (!g) return err("묶음을 찾지 못했어요.");
    const members = new Set(db.prepare("SELECT id FROM nodes WHERE group_id=?").all(group_id).map((r) => r.id));
    const known = new Set([...db.prepare("SELECT id FROM nodes WHERE session_id=?").all(s.id), ...db.prepare("SELECT id FROM ideas WHERE session_id=? AND status='kept'").all(s.id),
      ...db.prepare("SELECT id FROM rounds WHERE session_id=?").all(s.id)].map((r) => r.id));
    const ps = parents.filter((p) => known.has(p) && p !== group_id && !members.has(p));
    logEvent(code, s.id, "group_parents", { group_id, before: JSON.parse(g.parents), before_auto: !!g.parents_auto, after: ps });
    db.prepare("UPDATE rounds SET parents=?, parents_auto=0, name=?, confirmed_at=? WHERE id=?").run(JSON.stringify(ps), name === undefined ? g.name : (name.trim() || null), now(), group_id);
    return ok("묶음을 고쳤습니다.");
  });

  // 학생이 만든 묶음: 라운드를 가로질러 이미지를 골라 이름을 붙인다(학생의 분류 판단)
  const nodeSet = (sid) => new Set(db.prepare("SELECT id FROM nodes WHERE session_id=?").all(sid).map((r) => r.id));
  registerAppTool(server, "app_add_cluster", {
    description: "학생이 고른 이미지들로 묶음 만들기",
    inputSchema: { name: z.string().max(40), members: z.array(z.string()).min(1).max(60) },
    _meta: appOnly,
  }, async ({ name, members }) => {
    const s = currentSession(code);
    if (!s) return err("탐색이 아직 시작되지 않았습니다.");
    const known = nodeSet(s.id), ms = [...new Set(members)].filter((m) => known.has(m));
    if (!ms.length) return err("묶을 이미지를 골라 주세요.");
    const cid = id(), t = now(), num = (db.prepare("SELECT max(num) m FROM rounds WHERE session_id=? AND kind='cluster'").get(s.id)?.m ?? 0) + 1;
    db.prepare("INSERT INTO rounds(id,session_id,num,kind,name,parents,parents_auto,author,created_at) VALUES(?,?,?,?,?,?,?,?,?)").run(cid, s.id, num, "cluster", name.trim() || null, "[]", 0, "student", t);
    for (const m of ms) db.prepare("INSERT INTO cluster_members(cluster_id,node_id,added_at) VALUES(?,?,?)").run(cid, m, t);
    logEvent(code, s.id, "cluster_create", { cluster_id: cid, name: name.trim() || null, members: ms });
    return { content: [{ type: "text", text: "ok" }], structuredContent: { ...state(code), created_cluster: cid } };
  });

  registerAppTool(server, "app_update_cluster", {
    description: "묶음 이름 수정, 이미지 더하기·빼기, 묶음 풀기",
    inputSchema: { cluster_id: z.string(), name: z.string().max(40).optional(), add: z.array(z.string()).max(60).optional(),
      remove: z.array(z.string()).max(60).optional(), delete: z.boolean().optional() },
    _meta: appOnly,
  }, async ({ cluster_id, name, add = [], remove = [], delete: del }) => {
    const s = currentSession(code);
    const c = s && db.prepare("SELECT * FROM rounds WHERE id=? AND session_id=? AND kind='cluster'").get(cluster_id, s.id);
    if (!c) return err("묶음을 찾지 못했어요.");
    const t = now(), known = nodeSet(s.id);
    if (del) {
      db.prepare("UPDATE rounds SET confirmed_at='deleted' WHERE id=?").run(cluster_id); // 기록은 남기고 화면에서만 뺀다
      logEvent(code, s.id, "cluster_delete", { cluster_id }); return ok("묶음을 풀었습니다.");
    }
    if (name !== undefined && (name.trim() || null) !== c.name) {
      logEvent(code, s.id, "cluster_rename", { cluster_id, before: c.name, after: name.trim() || null });
      db.prepare("UPDATE rounds SET name=? WHERE id=?").run(name.trim() || null, cluster_id);
    }
    for (const m of add.filter((m) => known.has(m))) db.prepare("INSERT OR IGNORE INTO cluster_members(cluster_id,node_id,added_at) VALUES(?,?,?)").run(cluster_id, m, t);
    for (const m of remove) db.prepare("DELETE FROM cluster_members WHERE cluster_id=? AND node_id=?").run(cluster_id, m);
    if (add.length || remove.length) logEvent(code, s.id, "cluster_members", { cluster_id, add, remove });
    return ok("묶음을 고쳤습니다.");
  });

  registerAppTool(server, "app_set_position", {
    description: "학생이 캔버스에서 옮긴 위치 저장",
    inputSchema: { item_id: z.string(), x: z.number().min(-5000).max(50000), y: z.number().min(-5000).max(50000) },
    _meta: appOnly,
  }, async ({ item_id, x, y }) => {
    const s = currentSession(code);
    if (!s) return err("탐색이 아직 시작되지 않았습니다.");
    const ok1 = db.prepare("SELECT 1 FROM nodes WHERE id=? AND session_id=? UNION SELECT 1 FROM ideas WHERE id=? AND session_id=? UNION SELECT 1 FROM rounds WHERE id=? AND session_id=?").get(item_id, s.id, item_id, s.id, item_id, s.id);
    if (!ok1) return err("항목을 찾지 못했어요.");
    db.prepare("INSERT INTO positions(item_id,session_id,x,y,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(item_id) DO UPDATE SET x=excluded.x, y=excluded.y, updated_at=excluded.updated_at")
      .run(item_id, s.id, Math.round(x), Math.round(y), now());
    logEvent(code, s.id, "move", { item_id, x: Math.round(x), y: Math.round(y) });
    return { content: [{ type: "text", text: "ok" }] };
  });

  registerAppTool(server, "app_reset_positions", { description: "옮긴 위치를 지우고 자동 정렬로", inputSchema: {}, _meta: appOnly }, async () => {
    const s = currentSession(code);
    if (s) { db.prepare("DELETE FROM positions WHERE session_id=?").run(s.id); logEvent(code, s.id, "reset_positions", {}); }
    return ok("자동 정렬로 되돌렸습니다.");
  });

  registerAppTool(server, "app_event", {
    description: "화면 조작 기록(초점 이동 등)",
    // burden: 기록 부담 측정(DR-012). 창을 연 시간, 출처를 누른 횟수, 결과(기록/닫음)를 남긴다. 화면·AI 사용량에는 영향 없음.
    inputSchema: { type: z.enum(["focus", "upload_cancel", "zoom_fit", "wrap_view", "burden", "dwell", "gaze_cal"]), node_id: z.string().optional(),
      act: z.enum(["upload", "batch", "source_fix", "name", "criterion", "reason", "judge", "judge_request"]).optional(),
      outcome: z.enum(["ok", "cancel", "saved", "closed", "judged", "dismissed"]).optional(),
      ms: z.number().int().min(0).max(86_400_000).optional(), n: z.number().int().min(0).max(10_000).optional(),
      count: z.number().int().min(0).max(100_000).optional(), via: z.string().max(24).optional(), changed: z.boolean().optional(),
      // dwell: 이미지·메모별 머문 구간. n=노드 id, k=h(마우스)|p(패널), t=시작(화면 시계, ms), d=길이(ms). sent=보낸 시각(시계 차이 보정용)
      segs: z.array(z.object({ n: z.string().max(64), k: z.enum(["h", "p", "g"]), t: z.number().int().min(0), d: z.number().int().min(0).max(600_000) })).max(60).optional(),
      sent: z.number().int().min(0).optional(),
      // gaze_cal: 시선 보정 결과. acc=검증 점 오차 중앙값(px, 얼굴을 못 찾으면 null), w·h=화면 크기, pts=보정 점 수, reuse=저장된 보정을 다시 씀
      cal: z.object({ acc: z.number().int().min(0).max(10_000).nullable(), w: z.number().int().min(0).max(20_000), h: z.number().int().min(0).max(20_000),
        pts: z.number().int().min(0).max(100), reuse: z.boolean() }).optional() },
    _meta: appOnly,
  }, async ({ type, node_id, act, outcome, ms, n, count, via, changed, segs, sent, cal }) => {
    if (type === "dwell") {
      const keep = (segs || []).filter((x) => (x.k === "g" ? GAZE_ON : DWELL_ON)); // 꺼진 종류는 버린다
      if (keep.length && dwellQuota(code)) logEvent(code, currentSession(code)?.id, "dwell", { segs: keep, sent });
      return { content: [{ type: "text", text: "ok" }] };
    }
    if (type === "gaze_cal") {
      if (GAZE_ON && cal && dwellQuota(code)) logEvent(code, currentSession(code)?.id, "gaze_cal", cal);
      return { content: [{ type: "text", text: "ok" }] };
    }
    if (type === "burden" && !act) throw new Error("act가 필요해요");
    if (type === "burden" && !burdenQuota(code)) return { content: [{ type: "text", text: "ok" }] };
    const extra = type === "burden" ? Object.fromEntries(Object.entries({ act, outcome, ms, n, count, via, changed }).filter(([, v]) => v !== undefined)) : {};
    logEvent(code, currentSession(code)?.id, type, { ...(node_id ? { node_id } : {}), ...extra });
    return { content: [{ type: "text", text: "ok" }], structuredContent: { q6: Q6_TEXT } };
  });

  registerAppTool(server, "app_config", { description: "화면 설정", inputSchema: {}, _meta: appOnly },
    async () => ({ content: [{ type: "text", text: "ok" }], structuredContent: { q6: Q6_TEXT, dwell: DWELL_ON, gaze: GAZE_ON } }));
  return server;
}

// ---------- HTTP ----------
const app = express();
app.use(express.json({ limit: "12mb" }));
app.use(express.urlencoded({ extended: false, limit: "64kb" })); // OAuth 토큰 요청
app.use((req, res, next) => { // 확장 프로그램용 CORS
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "content-type, mcp-session-id, mcp-protocol-version, authorization");
  res.set("Access-Control-Expose-Headers", "mcp-session-id, www-authenticate");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/health", (_q, r) => r.json({ ok: true }));
// 화면 미리보기(가짜 데이터): /view-preview?demo=1&mode=review|start|summary
app.get("/view-preview", (_q, r) => r.type("html").send(buildViewHtml()));

app.post("/ingest", (req, res) => {
  const { code, host, url, role, text, images = [], client_id } = req.body || {};
  if (!okCode(code)) return res.status(401).json({ error: "참여 코드를 확인해 주세요." });
  if (!["user", "assistant"].includes(role) || typeof text !== "string") return res.status(400).json({ error: "형식 오류" });
  const dedupe = crypto.createHash("sha256").update(`${code}|${url}|${role}|${text}|${images.length}`).digest("hex");
  if (db.prepare("SELECT 1 FROM raw WHERE dedupe=?").get(dedupe)) return res.json({ ok: true, duplicate: true });
  const imgIds = [];
  for (const d of images.slice(0, 8)) {
    const m = typeof d === "string" && d.match(/^data:(image\/(png|jpeg|webp|gif));base64,(.+)$/);
    if (!m) continue;
    const iid = id();
    db.prepare("INSERT INTO images(id,code,mime,data,created_at) VALUES(?,?,?,?,?)").run(iid, code, m[1], Buffer.from(m[3], "base64"), now());
    imgIds.push(iid);
  }
  db.prepare("INSERT INTO raw(id,code,host,url,role,text,images,client_id,dedupe,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(id(), code, String(host || "").slice(0, 40), String(url || "").slice(0, 500), role, text.slice(0, 20000), JSON.stringify(imgIds), client_id ?? null, dedupe, now());
  res.json({ ok: true, images: imgIds.length });
});

// 학생 개인 링크: 열면 확장 프로그램이 서버 주소와 코드를 자동으로 저장하고, 커넥터 주소를 복사할 수 있다.
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const PAGE_CSS = `body{font-family:-apple-system,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;color:#111;margin:0;word-break:keep-all}
main{max-width:560px;margin:0 auto;padding:32px 20px;display:flex;flex-direction:column;gap:20px}h1{font-size:22px;margin:0}
ol{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:14px;line-height:1.6}.box{display:flex;gap:8px}p{line-height:1.6;margin:0}
input{flex:1;font:inherit;font-size:13px;padding:10px;border:1px solid #c9c9c9;border-radius:6px;min-width:0}
button,a.btn{font:inherit;font-weight:700;border:0;border-radius:6px;background:#111;color:#fff;padding:0 16px;min-height:44px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;text-decoration:none}
.st{border-radius:8px;padding:12px 14px;background:#f3f3f3;font-size:14px}.st.ok{background:#111;color:#fff}.mut{color:#5f5f5f;font-size:13px}`;

// ---- Google 로그인 (아무 Google 계정) → 계정마다 참여 코드 자동 발급 ----
const G = {
  id: process.env.GOOGLE_CLIENT_ID || "", secret: process.env.GOOGLE_CLIENT_SECRET || "",
  auth: process.env.GOOGLE_AUTH_URL || "https://accounts.google.com/o/oauth2/v2/auth",
  token: process.env.GOOGLE_TOKEN_URL || "https://oauth2.googleapis.com/token",
};
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const sign = (v) => `${v}.${crypto.createHmac("sha256", SECRET).update(v).digest("base64url")}`;
const unsign = (sv) => { const i = (sv || "").lastIndexOf("."); if (i < 1) return null; const v = sv.slice(0, i); return sign(v) === sv ? v : null; };
const cookie = (req, name) => (req.headers.cookie || "").split(/;\s*/).map((c) => c.split("=")).find(([k]) => k === name)?.[1];
const secure = PUBLIC_URL.startsWith("https") ? "; Secure" : "";

app.get("/join", (req, res) => {
  const code = unsign(decodeURIComponent(cookie(req, "jr_sess") || ""));
  if (code && okCode(code)) return res.redirect("/join/me");
  res.type("html").send(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>판단 기록 시작</title><style>${PAGE_CSS}</style></head>
<body><main><h1>판단 기록 시작하기</h1>
<p>Google 계정으로 로그인하면 나만의 연결 정보가 만들어져요. 같은 계정으로 다시 로그인하면 같은 기록으로 이어져요.</p>
<p class="mut">연구를 위해 이메일과 이름을 받아요. 이 정보는 연구자만 볼 수 있는 곳에 따로 보관하고, 분석 자료에는 익명 번호만 남아요.</p>
${G.id ? `<a class="btn" href="/auth/google">Google로 로그인</a>` : `<p class="st">로그인이 아직 설정되지 않았어요. 연구자에게 문의해 주세요.</p>`}
</main></body></html>`);
});

app.get("/auth/google", (_req, res) => {
  if (!G.id) return res.redirect("/join");
  const state = crypto.randomBytes(16).toString("hex");
  res.set("Set-Cookie", `jr_state=${state}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax${secure}`);
  const q = new URLSearchParams({ client_id: G.id, redirect_uri: `${PUBLIC_URL}/auth/google/callback`, response_type: "code",
    scope: "openid email profile", state, prompt: "select_account" });
  res.redirect(`${G.auth}?${q}`);
});

app.get("/auth/google/callback", async (req, res) => {
  try {
    if (!req.query.state || req.query.state !== cookie(req, "jr_state")) throw new Error("state");
    const r = await fetch(G.token, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code: String(req.query.code || ""), client_id: G.id, client_secret: G.secret,
        redirect_uri: `${PUBLIC_URL}/auth/google/callback`, grant_type: "authorization_code" }) });
    const t = await r.json();
    if (!r.ok || !t.id_token) throw new Error("token");
    // id_token은 Google 토큰 엔드포인트에서 서버가 직접(TLS) 받은 값이라 서명 검증 없이 내용만 읽는다.
    const claims = JSON.parse(Buffer.from(t.id_token.split(".")[1], "base64url").toString());
    if (claims.aud !== G.id || !claims.sub) throw new Error("claims");
    let row = db.prepare("SELECT code FROM identities WHERE provider='google' AND subject=?").get(claims.sub);
    if (!row) {
      const code = crypto.randomBytes(12).toString("base64url"), t0 = now();
      db.prepare("INSERT INTO participants(code,created_at) VALUES(?,?)").run(code, t0);
      db.prepare("INSERT INTO identities(provider,subject,email,name,code,created_at) VALUES('google',?,?,?,?,?)")
        .run(claims.sub, claims.email ?? null, claims.name ?? null, code, t0);
      row = { code };
    }
    const pending = open(decodeURIComponent(cookie(req, "jr_oauth") || ""));
    res.set("Set-Cookie", [`jr_sess=${encodeURIComponent(sign(row.code))}; HttpOnly; Path=/; Max-Age=${60 * 60 * 24 * 180}; SameSite=Lax${secure}`,
      `jr_state=; Path=/; Max-Age=0`, `jr_oauth=; Path=/; Max-Age=0`]);
    if (pending?.t === "pending" && pending.exp > Date.now()) return finishAuthorize(res, pending, row.code);
    res.redirect("/join/me");
  } catch (e) {
    res.status(400).type("html").send(`<p>로그인하지 못했어요. <a href="/join">다시 시도</a></p>`);
  }
});

app.get("/join/me", (req, res) => {
  const code = unsign(decodeURIComponent(cookie(req, "jr_sess") || ""));
  if (!code || !okCode(code)) return res.redirect("/join");
  const who = db.prepare("SELECT email FROM identities WHERE code=?").get(code);
  joinPage(res, code, who?.email);
});

// 연구자가 직접 발급한 코드용 개인 링크(로그인 없이)
app.get("/join/:code", (req, res) => {
  const code = req.params.code;
  if (!okCode(code)) return res.status(404).type("html").send("<p>링크를 다시 확인해 주세요.</p>");
  joinPage(res, code);
});

function joinPage(res, code, email) {
  const mcp = `${PUBLIC_URL}/mcp/${code}`;
  const shared = MCP_URL;
  const e = esc;
  res.type("html").send(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="jr-server" content="${e(PUBLIC_URL)}"><meta name="jr-code" content="${e(code)}"><title>판단 기록 연결</title>
<style>${PAGE_CSS}</style></head>
<body><main><h1>판단 기록 연결</h1>${email ? `<p class="mut">${e(email)}(으)로 로그인했어요</p>` : ""}
<p id="ext" class="st">확장 프로그램을 확인하는 중… 설치하지 않았다면 먼저 설치한 뒤 이 페이지를 새로고침해 주세요.</p>
<ol>
<li><b>커넥터 주소 복사</b> (모두 같은 주소예요)<div class="box"><input id="u" readonly value="${e(shared)}"><button id="c">복사</button></div></li>
<li><b>Claude</b>: 설정 → 커넥터 → 추가 → 커스텀 커넥터 추가 → 이름 "판단 기록", 주소 붙여넣기 → 추가한 뒤 <b>연결</b>을 눌러 Google로 한 번 로그인</li>
<li><b>ChatGPT</b>: 설정 → 앱 → 고급 설정에서 개발자 모드 켜기 → 앱 만들기 → 주소 붙여넣기, 인증 OAuth → 연결해서 Google로 로그인</li>
<li>새 대화에서 "판단 기록"을 켜고 <b>"판단 기록으로 탐색을 시작할게요"</b>라고 보내기</li>
</ol>
<details><summary class="mut">로그인 없이 쓰는 예비 주소</summary><p class="mut">연결 로그인이 안 될 때만 쓰세요. 나만 쓰는 주소라 다른 사람과 나누면 안 돼요.</p><p class="mut" style="word-break:break-all">${e(mcp)}</p></details></main>
<script>document.getElementById("c").onclick=async()=>{const u=document.getElementById("u");u.select();try{await navigator.clipboard.writeText(u.value)}catch{document.execCommand("copy")}document.getElementById("c").textContent="복사됨"};</script>
</body></html>`);
}

app.get("/img/:id", (req, res) => {
  const row = db.prepare("SELECT mime, data FROM images WHERE id=?").get(req.params.id);
  if (!row) return res.sendStatus(404);
  res.set("Content-Type", row.mime).set("Cache-Control", "private, max-age=31536000, immutable").send(Buffer.from(row.data));
});


// ---------- 커넥터 안에서 로그인 (MCP 인증 규격, OAuth 2.1 + PKCE) ----------
// 학생은 공용 주소 하나(/mcp)를 커넥터에 넣고, Claude·ChatGPT가 띄우는 '연결'에서 Google 로그인을 한 번 한다.
// 클라이언트 등록·인가 코드·토큰은 모두 SESSION_SECRET으로 서명한 값이라 DB가 초기화돼도 연결이 끊기지 않는다.
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const seal = (o) => sign(b64(o));
function open(sv) { const v = unsign(sv); if (!v) return null; try { return JSON.parse(Buffer.from(v, "base64url").toString()); } catch { return null; } }
const MCP_URL = `${PUBLIC_URL}/mcp`;
const ALLOWED_REDIRECT = /^(https:\/\/(claude\.ai|claude\.com|chatgpt\.com|chat\.openai\.com)\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/)/;
const ACCESS_TTL = 24 * 3600 * 1000, REFRESH_TTL = 180 * 24 * 3600 * 1000;
const usedCodes = new Map(); // 인가 코드 재사용 방지(5분)

async function clientInfo(clientId) {
  if (/^https:\/\//.test(clientId || "")) { // Client ID Metadata Document
    try {
      const r = await fetch(clientId, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000) });
      const d = await r.json();
      return d.client_id === clientId ? { redirect_uris: d.redirect_uris || [], name: d.client_name } : null;
    } catch { return null; }
  }
  const c = open(clientId || "");
  return c?.t === "client" ? c : null;
}

const prm = (_q, res) => res.json({ resource: MCP_URL, authorization_servers: [PUBLIC_URL], scopes_supported: ["judgment"],
  bearer_methods_supported: ["header"], resource_name: "판단 기록" });
app.get("/.well-known/oauth-protected-resource", prm);
app.get("/.well-known/oauth-protected-resource/mcp", prm);
const asMeta = (_q, res) => res.json({ issuer: PUBLIC_URL, authorization_endpoint: `${PUBLIC_URL}/oauth/authorize`,
  token_endpoint: `${PUBLIC_URL}/oauth/token`, registration_endpoint: `${PUBLIC_URL}/oauth/register`,
  response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: ["judgment"],
  client_id_metadata_document_supported: true });
app.get("/.well-known/oauth-authorization-server", asMeta);
app.get("/.well-known/oauth-authorization-server/mcp", asMeta);
app.get("/.well-known/openid-configuration", asMeta);

app.post("/oauth/register", (req, res) => {
  const uris = req.body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every((u) => typeof u === "string" && ALLOWED_REDIRECT.test(u)))
    return res.status(400).json({ error: "invalid_redirect_uri", error_description: "허용되지 않은 redirect_uri" });
  const name = String(req.body.client_name || "").slice(0, 80);
  const client_id = seal({ t: "client", redirect_uris: uris, name });
  res.status(201).json({ client_id, client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: uris,
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
});

app.get("/oauth/authorize", async (req, res) => {
  const q = req.query;
  const bad = (m) => res.status(400).type("html").send(`<p>연결 요청이 올바르지 않아요: ${esc(m)}</p>`);
  const client = await clientInfo(String(q.client_id || ""));
  if (!client) return bad("client_id");
  const redirect = String(q.redirect_uri || "");
  if (!client.redirect_uris.includes(redirect) || !ALLOWED_REDIRECT.test(redirect)) return bad("redirect_uri");
  const back = (err) => { const u = new URL(redirect); u.searchParams.set("error", err); if (q.state) u.searchParams.set("state", String(q.state)); return res.redirect(u.toString()); };
  if (q.response_type !== "code") return back("unsupported_response_type");
  if (!q.code_challenge || q.code_challenge_method !== "S256") return back("invalid_request");
  if (q.resource && String(q.resource).replace(/\/$/, "") !== MCP_URL) return back("invalid_target");
  if (!G.id) return bad("Google 로그인이 설정되지 않았어요");
  const pending = seal({ t: "pending", client_id: String(q.client_id), redirect_uri: redirect, challenge: String(q.code_challenge),
    state: q.state ? String(q.state) : null, exp: Date.now() + 10 * 60 * 1000 });
  res.set("Set-Cookie", `jr_oauth=${encodeURIComponent(pending)}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax${secure}`);
  res.type("html").send(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>판단 기록 연결</title><style>${PAGE_CSS}</style></head>
<body><main><h1>판단 기록 연결</h1>
<p>${esc(client.name || "대화 앱")}에 판단 기록을 연결해요. Google 계정으로 한 번 로그인하면 이후에는 다시 로그인하지 않아도 돼요.</p>
<p class="mut">연구를 위해 이메일과 이름을 받아요. 이 정보는 연구자만 볼 수 있는 곳에 따로 보관하고, 분석 자료에는 익명 번호만 남아요.</p>
<a class="btn" href="/auth/google">Google로 로그인</a></main></body></html>`);
});

function finishAuthorize(res, p, participant) {
  const code = seal({ t: "code", client_id: p.client_id, redirect_uri: p.redirect_uri, challenge: p.challenge, p: participant,
    exp: Date.now() + 5 * 60 * 1000, n: crypto.randomBytes(8).toString("hex") });
  const u = new URL(p.redirect_uri);
  u.searchParams.set("code", code); if (p.state) u.searchParams.set("state", p.state); u.searchParams.set("iss", PUBLIC_URL);
  res.redirect(u.toString());
}

function issueTokens(clientId, participant) {
  const t = Date.now();
  return { access_token: seal({ t: "access", c: clientId.slice(0, 64), p: participant, aud: MCP_URL, exp: t + ACCESS_TTL }), token_type: "Bearer",
    expires_in: ACCESS_TTL / 1000, refresh_token: seal({ t: "refresh", c: clientId.slice(0, 64), p: participant, exp: t + REFRESH_TTL, n: crypto.randomBytes(6).toString("hex") }),
    scope: "judgment" };
}

app.post("/oauth/token", (req, res) => {
  res.set("Cache-Control", "no-store");
  const b = req.body || {}, fail = (e, d) => res.status(400).json({ error: e, error_description: d });
  if (b.grant_type === "authorization_code") {
    const c = open(String(b.code || ""));
    if (!c || c.t !== "code" || c.exp < Date.now()) return fail("invalid_grant", "코드 만료 또는 오류");
    if (usedCodes.has(c.n)) return fail("invalid_grant", "이미 사용한 코드");
    if (b.client_id && b.client_id !== c.client_id) return fail("invalid_grant", "client_id 불일치");
    if (b.redirect_uri && b.redirect_uri !== c.redirect_uri) return fail("invalid_grant", "redirect_uri 불일치");
    const v = String(b.code_verifier || "");
    if (!v || crypto.createHash("sha256").update(v).digest("base64url") !== c.challenge) return fail("invalid_grant", "PKCE 검증 실패");
    usedCodes.set(c.n, c.exp); for (const [k, e] of usedCodes) if (e < Date.now()) usedCodes.delete(k);
    return res.json(issueTokens(c.client_id, c.p));
  }
  if (b.grant_type === "refresh_token") {
    const r = open(String(b.refresh_token || ""));
    if (!r || r.t !== "refresh" || r.exp < Date.now()) return fail("invalid_grant", "갱신 토큰 만료 또는 오류");
    if (b.client_id && b.client_id.slice(0, 64) !== r.c) return fail("invalid_grant", "client_id 불일치");
    return res.json(issueTokens(b.client_id || r.c, r.p));
  }
  return fail("unsupported_grant_type");
});

async function serveMcp(code, req, res) {
  const server = mcpFor(code);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}

// 공용 주소: 로그인한 학생의 토큰으로 누구인지 안다
app.all("/mcp", async (req, res) => {
  const a = open((req.get("authorization") || "").replace(/^Bearer\s+/i, ""));
  if (!a || a.t !== "access" || a.exp < Date.now() || a.aud !== MCP_URL) {
    res.set("WWW-Authenticate", `Bearer resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp", scope="judgment"`);
    return res.status(401).json({ error: "invalid_token", error_description: "판단 기록에 로그인해 주세요" });
  }
  // 무료 플랜처럼 DB가 초기화된 경우에도 서명된 토큰이면 참여 코드를 되살린다
  if (!okCode(a.p)) db.prepare("INSERT OR IGNORE INTO participants(code,created_at) VALUES(?,?)").run(a.p, now());
  await serveMcp(a.p, req, res);
});

// 예전 방식(개인 주소, 로그인 없음): 연구자가 발급한 코드나 예비용
app.all("/mcp/:code", async (req, res) => {
  if (!okCode(req.params.code)) return res.status(401).json({ error: "unknown participant" });
  await serveMcp(req.params.code, req, res);
});

// 연구자: 참여 코드 발급, 전체 내보내기
const admin = (req, res, next) => (ADMIN_KEY.length >= 24 && req.get("authorization") === `Bearer ${ADMIN_KEY}` ? next() : res.sendStatus(401));
app.post("/admin/participants", admin, (_q, res) => {
  const code = crypto.randomBytes(12).toString("base64url");
  db.prepare("INSERT INTO participants(code,created_at) VALUES(?,?)").run(code, now());
  res.json({ code, join_url: `${PUBLIC_URL}/join/${code}`, mcp_url: `${PUBLIC_URL}/mcp/${code}` });
});
app.get("/admin/identities", admin, (_q, res) => res.json(db.prepare("SELECT provider,email,name,code,created_at FROM identities").all()));
app.get("/admin/export", admin, (_q, res) => {
  const t = (n) => db.prepare(`SELECT * FROM ${n}`).all();
  res.json({ exported_at: now(), participants: t("participants"), sessions: t("sessions"), raw: t("raw"),
    criteria: t("criteria"), concepts: t("concepts"), groups: t("rounds"), cluster_members: t("cluster_members"), nodes: t("nodes"), ideas: t("ideas"), positions: t("positions"), node_judgments: t("node_judgments"), relayed_turns: t("relayed_turns"),
    utterances: t("utterances"), prompts: t("prompts"), events: t("events"), judgments: t("judgments"), review_triggers: t("review_triggers") });
});

// ----- 기수별 관리: 목록 → 지금 기수 바꾸기 → 내려받기(이미지 목록 포함) → 내려받은 기록이 있을 때만 지우기 -----
app.get("/admin/cohorts", admin, (_q, res) => res.json({ current: currentCohort(),
  cohorts: db.prepare("SELECT coalesce(cohort,'기본') cohort, count(*) sessions, count(DISTINCT code) participants, min(created_at) first, max(created_at) last FROM sessions GROUP BY 1").all(),
  exports: db.prepare("SELECT * FROM exports ORDER BY created_at DESC LIMIT 20").all(), purges: db.prepare("SELECT * FROM purges ORDER BY created_at DESC").all() }));
app.post("/admin/cohort", admin, (req, res) => {
  const name = String(req.body?.name || "").trim();
  if (!name || name.length > 40) return res.status(400).json({ error: "name(1~40자)이 필요해요" });
  db.prepare("INSERT INTO settings(key,value) VALUES('current_cohort',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(name);
  res.json({ current: name });
});
const cohortSessions = (cohort) => db.prepare("SELECT * FROM sessions WHERE coalesce(cohort,'기본')=?").all(cohort);
app.get("/admin/export-cohort", admin, (req, res) => {
  const cohort = String(req.query.cohort || ""); const ss = cohortSessions(cohort);
  if (!ss.length) return res.status(404).json({ error: "그 기수의 탐색이 없어요" });
  const sids = ss.map((x) => x.id), codes = [...new Set(ss.map((x) => x.code))];
  const ph = (a) => a.map(() => "?").join(","), bySid = (t) => db.prepare(`SELECT * FROM ${t} WHERE session_id IN (${ph(sids)})`).all(...sids);
  const nodes = bySid("nodes"), rounds = bySid("rounds");
  const imageIds = [...new Set(nodes.flatMap((n) => [n.image_id, n.thumb_id]).filter(Boolean))];
  const out = { cohort, exported_at: now(), sessions: ss, participants: db.prepare(`SELECT * FROM participants WHERE code IN (${ph(codes)})`).all(...codes),
    identities: db.prepare(`SELECT provider,email,name,code,created_at FROM identities WHERE code IN (${ph(codes)})`).all(...codes),
    criteria: bySid("criteria"), concepts: bySid("concepts"), rounds, nodes, node_judgments: bySid("node_judgments"), ideas: bySid("ideas"), positions: bySid("positions"),
    utterances: bySid("utterances"), prompts: bySid("prompts"), events: bySid("events"), relayed_turns: bySid("relayed_turns"), judgments: bySid("judgments"), review_triggers: bySid("review_triggers"),
    cluster_members: rounds.length ? db.prepare(`SELECT * FROM cluster_members WHERE cluster_id IN (${ph(rounds.map((r) => r.id))})`).all(...rounds.map((r) => r.id)) : [],
    images: imageIds.map((i) => ({ id: i, url: `${PUBLIC_URL}/img/${i}` })) };
  const eid = id();
  db.prepare("INSERT INTO exports(id,cohort,sessions,nodes,images,created_at) VALUES(?,?,?,?,?,?)").run(eid, cohort, ss.length, nodes.length, imageIds.length, now());
  res.json({ export_id: eid, ...out });
});
// 지우기: 같은 기수를 7일 안에 내려받은 기록(export_id)이 있고, 그 뒤로 탐색 수가 늘지 않았을 때만. 되돌릴 수 없다.
app.post("/admin/purge-cohort", admin, (req, res) => {
  const cohort = String(req.body?.cohort || ""), eid = String(req.body?.export_id || "");
  if (cohort === currentCohort()) return res.status(400).json({ error: "지금 기수는 지울 수 없어요. 먼저 /admin/cohort로 새 기수를 정해 주세요." });
  const ex = db.prepare("SELECT * FROM exports WHERE id=? AND cohort=?").get(eid, cohort);
  if (!ex) return res.status(400).json({ error: "이 기수를 내려받은 기록(export_id)이 없어요" });
  if (Date.now() - Date.parse(ex.created_at) > 7 * 864e5) return res.status(400).json({ error: "내려받은 지 7일이 지났어요. 다시 내려받아 주세요." });
  const ss = cohortSessions(cohort);
  if (ss.length !== ex.sessions) return res.status(409).json({ error: "내려받은 뒤 이 기수의 탐색 수가 바뀌었어요. 다시 내려받아 주세요." });
  const sids = ss.map((x) => x.id), ph = sids.map(() => "?").join(","), counts = {};
  const nodes = db.prepare(`SELECT image_id, thumb_id FROM nodes WHERE session_id IN (${ph})`).all(...sids);
  const imgs = [...new Set(nodes.flatMap((n) => [n.image_id, n.thumb_id]).filter(Boolean))];
  db.exec("BEGIN");
  try {
    const rids = db.prepare(`SELECT id FROM rounds WHERE session_id IN (${ph})`).all(...sids).map((r) => r.id);
    if (rids.length) counts.cluster_members = db.prepare(`DELETE FROM cluster_members WHERE cluster_id IN (${rids.map(() => "?").join(",")})`).run(...rids).changes;
    for (const t of ["criteria", "concepts", "rounds", "nodes", "node_judgments", "ideas", "positions", "utterances", "prompts", "events", "relayed_turns", "judgments", "review_triggers"])
      counts[t] = db.prepare(`DELETE FROM ${t} WHERE session_id IN (${ph})`).run(...sids).changes;
    for (const i of imgs) counts.images = (counts.images || 0) + db.prepare("DELETE FROM images WHERE id=?").run(i).changes;
    counts.sessions = db.prepare(`DELETE FROM sessions WHERE id IN (${ph})`).run(...sids).changes;
    db.prepare("INSERT INTO purges(id,cohort,export_id,counts,created_at) VALUES(?,?,?,?,?)").run(id(), cohort, eid, JSON.stringify(counts), now());
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); return res.status(500).json({ error: String(e.message) }); }
  try { db.exec("VACUUM"); } catch { /* 공간 정리는 실패해도 삭제는 끝남 */ }
  res.json({ purged: cohort, counts });
});

if (process.argv.includes("--create-code")) {
  const code = crypto.randomBytes(12).toString("base64url");
  db.prepare("INSERT INTO participants(code,created_at) VALUES(?,?)").run(code, now());
  console.log(code); console.log(`개인 링크: ${PUBLIC_URL}/join/${code}`); console.log(`MCP URL: ${PUBLIC_URL}/mcp/${code}`); process.exit(0);
}
// 워크숍 웹앱(일회성): 같은 도구·캔버스를 Claude API 대화와 묶는다
const { mountWorkshop } = await import("./workshop.js");
mountWorkshop({ app, db, mcpFor, RULES, PUBLIC_URL, ADMIN_KEY, now });
app.listen(PORT, () => console.log(`listening on ${PORT} (${PUBLIC_URL})`));
