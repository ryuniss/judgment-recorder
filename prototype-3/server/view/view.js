// 판단 기록 캔버스 (06 → 3차). 학생 입력은 고치지 않고 서버(app_* 도구)에 그대로 보낸다.
// 대화는 ChatGPT·Claude 본체가 맡고, 이 화면은 이미지·출처·판단·기준만 다룬다.
const root = document.getElementById("root");
const fileInput = document.getElementById("file");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// 판단 단어는 '다음에 이 이미지로 무엇을 하나'로 나눈다
const LABELS = { "이걸로 갈게요": "이 이미지를 구체화할래요", "더 탐색할래요": "다른 것들과 나란히 두고 더 펼쳐 볼래요", "아직 모르겠어요": "판단할 근거가 아직 없어요", "빼요": "이 방향으로는 더 가지 않아요(연결은 남아요)" };
const LB_CLASS = { "이걸로 갈게요": "go", "더 탐색할래요": "more", "아직 모르겠어요": "unsure", "빼요": "out", "선택": "go", "보류": "unsure", "제외": "out" }; // 앞 단어는 1·2차 기록
const isOut = (lb) => lb === "빼요" || lb === "제외";
const pendingUtt = (nid) => (S.utterances || []).filter((u) => u.node_id === nid && u.status === "proposed");
const UT = { image: "이미지 전체", element: "부분 요소", comparison: "비교", criterion: "디자인 기준", direction: "탐색 방향", unclear: "대상 불명확" };
const uttOf = (nid) => (S.utterances || []).filter((u) => u.status !== "proposed" && (u.node_id === nid || (u.node_ids || []).includes(nid)));
const uttTag = (u) => (u.node_ids?.length ? ` (${u.node_ids.map((i) => nodeById(i)?.letter).filter(Boolean).join("·")})` : "");
const CHANGES = ["구체화", "바뀜", "새 기준 추가", "순위 변경", "아직 구분하기 어려워요"];
const NODE_W = 180, NODE_H = 196, X_H = 96, COL = 250, ROW = 24, PAD = 40;

const params = new URLSearchParams(location.search);
const demo = params.has("demo");
let app = null, S = null, mode = "canvas", q6 = "";
let dwellOn = params.has("dwell"); // 체류 기록: 서버가 켜 둔 경우에만(app_config.dwell). 데모는 ?dwell로 확인
let picking = false, picked = new Set(), showCluster = null; // 학생 묶음: 고르기 모드, 고른 이미지, 강조 중인 묶음
let showMore = false, sel = null, scale = 1, toastTimer = null, hostMode = "inline", avail = [], judgeCtx = null;

// ---------- 테마 ----------
// Claude(호스트)가 알려 준 테마를 따른다. 알려 주지 않으면 기기 설정(prefers-color-scheme)을 따른다.
let hostTheme = null;
const sysDark = window.matchMedia?.("(prefers-color-scheme: dark)");
function applyTheme(t) {
  if (t === "light" || t === "dark") hostTheme = t;
  document.documentElement.dataset.theme = hostTheme || (sysDark?.matches ? "dark" : "light");
}
sysDark?.addEventListener?.("change", () => { if (!hostTheme) applyTheme(); });
applyTheme(new URLSearchParams(location.search).get("theme"));

// ---------- 기록 부담 측정(DR-012) ----------
// 창을 연 시각부터 닫을 때까지 걸린 시간, 출처를 누른 횟수, 기록했는지 그냥 닫았는지를 남긴다.
// 서버로만 가고 AI에게는 전하지 않는다(사용량 없음). 실패해도 화면 동작에는 영향 없음.
function track(act, extra = {}) {
  const t0 = performance.now(); let n = 0, sent = false;
  return {
    tick() { n++; },
    done(outcome, more = {}) {
      if (sent) return; sent = true;
      call("app_event", { type: "burden", act, outcome, ms: Math.round(performance.now() - t0), n, ...extra, ...more }).catch(() => {});
    },
  };
}
// ---------- 이미지별 체류 기록(DWELL · 히트맵 분석용) ----------
// 서버가 DWELL_ON=1일 때만 켠다. 마우스가 이미지·메모 위에 머문 구간(h)과 패널에서 연 구간(p)만 남긴다.
// 화면 좌표·이동 경로는 남기지 않는다(학생마다 배치가 달라 좌표는 비교할 수 없음). 서버로만 가고 AI에게는 전하지 않는다.
// 마우스 위치는 시선이 아니다: '마우스 기반 탐색 지표'로만 해석한다. 실패해도 화면 동작에는 영향 없음.
const DW_MIN = 300, DW_MAX = 60000; // 0.3초 미만은 지나가는 움직임, 1분 넘게 안 움직이면 거기서 끊는다
const dw = { buf: [], hover: null, panel: null };
function dwEnd(slot) {
  const s = dw[slot]; if (!s) return; dw[slot] = null;
  const d = Math.min(Date.now() - s.t, DW_MAX);
  if (d >= DW_MIN) { dw.buf.push({ n: s.n, k: slot === "hover" ? "h" : "p", t: s.t, d }); if (dw.buf.length >= 40) dwFlush(); }
}
function dwSet(slot, n) {
  if (!dwellOn || (dw[slot]?.n ?? null) === (n ?? null)) return;
  dwEnd(slot);
  if (n && document.visibilityState === "visible") dw[slot] = { n, t: Date.now() };
}
function dwFlush() {
  if (!dw.buf.length) return;
  const segs = dw.buf.splice(0, 60);
  call("app_event", { type: "dwell", segs, sent: Date.now() }).catch(() => {});
}
function dwInit() {
  const nodeOf = (el) => el?.closest?.(".node[data-node]")?.dataset.node || null;
  root.addEventListener("pointerover", (e) => { if (e.pointerType !== "touch") dwSet("hover", nodeOf(e.target)); });
  root.addEventListener("pointerout", (e) => { if (e.pointerType !== "touch") dwSet("hover", nodeOf(e.relatedTarget)); });
  document.documentElement.addEventListener("pointerleave", () => dwSet("hover", null));
  const stop = () => { dwEnd("hover"); dwEnd("panel"); dwFlush(); };
  document.addEventListener("visibilitychange", () => (document.visibilityState === "visible" ? dwSet("panel", sel) : stop()));
  window.addEventListener("pagehide", stop);
  setInterval(() => { if (dw.hover && Date.now() - dw.hover.t >= DW_MAX) dwEnd("hover"); dwFlush(); }, 15000);
  dwSet("panel", sel);
}
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
let selSince = { id: null, t: 0 }; // 패널에서 이미지를 연 시각(판단까지 걸린 시간)
let judgeReq = null; // AI가 연 판단 창: 판단으로 끝났는지, 그냥 넘어갔는지
function noteSel() {
  if (sel === selSince.id) return;
  dwSet("panel", sel);
  if (judgeReq && judgeCtx && selSince.id === judgeCtx.target) { judgeReq.done("dismissed"); judgeReq = null; judgeCtx = null; }
  selSince = { id: sel, t: performance.now() };
}

// ---------- 서버 호출 ----------
// 서버 오류를 학생용 문구로 바꾼다. 연결·형식 문제는 학생 잘못이 아니므로 화면에 안내를 고정하고 AI에게도 알린다.
const RESTART = "새 대화에서 '판단 기록으로 탐색을 시작할게요'를 보내 다시 시작해 주세요.";
let broken = false;
function markBroken(detail) {
  if (broken) return; broken = true;
  const d = document.createElement("div"); d.className = "broken"; d.setAttribute("role", "alert");
  d.innerHTML = `<b>이 캔버스는 지금 서버에 저장할 수 없어요.</b> ${esc(RESTART)}`;
  document.body.prepend(d);
  tellModel(`[판단 기록 캔버스 오류] 화면이 서버에 저장하지 못했습니다(${detail}). 이것은 연결·버전 문제이며 학생이 입력을 잘못한 것이 아닙니다. 원인을 추측하지 말고 학생에게 "${RESTART}"라고만 안내하세요.`);
}
async function call(name, args = {}) {
  if (demo) return demoCall(name, args);
  let r;
  try { r = await app.callServerTool({ name, arguments: args }); }
  catch (e) { markBroken(String(e?.message || e).slice(0, 120)); throw new Error("저장하지 못했어요. " + RESTART); }
  if (r.isError) {
    const msg = r.content?.[0]?.text || "";
    // 서버가 학생용으로 쓴 한국어 문구는 그대로, 개발용 오류(형식·연결)는 안내로 바꾼다
    if (!msg || /MCP error|-32602|validation|Invalid|unknown participant|invalid_token|Unauthorized/i.test(msg)) { markBroken(msg.slice(0, 120)); throw new Error("저장하지 못했어요. " + RESTART); }
    throw new Error(msg);
  }
  if (broken) clearBroken(); // 다시 저장되면 경고를 바로 내린다(F-004)
  return r.structuredContent;
}
function clearBroken() {
  broken = false; document.querySelector(".broken")?.remove();
  toast("다시 저장되고 있어요");
}
async function tellModel(text) {
  if (demo || !app) return;
  try { await app.updateModelContext({ content: [{ type: "text", text }] }); } catch { /* 지원하지 않는 호스트 */ }
}
async function say(text) { // 대화창에 학생 메시지로 보낸다(버튼에 무엇을 보내는지 적혀 있을 때만)
  if (demo) return toast(`대화창에 보냄: ${text}`);
  try { await app.sendMessage({ role: "user", content: [{ type: "text", text }] }); }
  catch { toast("대화창에 보내지 못했어요. 직접 입력해 주세요."); }
}
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };
function undoToast(text, undo) {
  document.querySelectorAll(".toast.undo").forEach((x) => x.remove());
  const el = document.createElement("div"); el.className = "toast undo"; el.setAttribute("role", "status");
  el.innerHTML = `${esc(text)} 기록했어요 <button type="button">되돌리기</button>`;
  el.querySelector("button").onclick = () => { el.remove(); undo(); };
  document.body.appendChild(el); setTimeout(() => el.remove(), 6000);
}
function toast(t) {
  document.querySelector(".toast")?.remove();
  const d = document.createElement("div"); d.className = "toast"; d.textContent = t; document.body.appendChild(d);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => d.remove(), 2600);
}
// 캔버스 항목 = 이미지 노드 + (지우지 않은) 아이디어 메모
const ideaItems = () => (S?.ideas || []).filter((i) => i.status !== "dismissed")
  .map((i) => ({ ...i, kind: "idea", memo: i.kind === "summary" ? "summary" : "idea", letter: i.label, parents: i.related, text: i.text_final ?? i.text_relayed }));
const items = () => [...(S?.nodes || []), ...ideaItems()];
const clusterItems = () => S?.clusters || [];
const clustersOf = (nid) => clusterItems().filter((c) => c.members.includes(nid));
const groupItems = () => (S?.groups || []).map((g) => ({ ...g, kind: "group", letter: g.label }));
const nodeById = (id) => items().find((n) => n.id === id) || groupItems().find((g) => g.id === id);
const curCrit = () => S?.current_criteria?.length ? S.current_criteria : (S?.current_criterion ? [{ ...S.current_criterion, rank: 1 }] : []);
const tagOf = (n) => n.kind === "idea" || n.kind === "group" ? n.letter : `${n.letter}${n.name ? " " + n.name : ""}`;
// 출처로 고를 수 있는 것: 이미지, 남긴 메모·정리, 묶음
const itemById = (id) => nodeById(id) || ideaItems().find((i) => i.id === id) || groupItems().find((g) => g.id === id) || null;
const sourceChoices = (exclude = new Set()) => [...S.nodes, ...ideaItems().filter((i) => i.status === "kept"), ...groupItems()].filter((x) => !exclude.has(x.id));

function summary() {
  const lines = [`[판단 기록 캔버스 — 학생이 직접 입력한 상태]`, `디자인 콘셉트: ${S.concept ?? S.session?.intent ?? "-"}`,
    ...curCrit().map((c) => `${c.rank ?? 1}순위 기준: ${c.text}`)];
  for (const n of S.nodes) {
    const from = n.parents.map((p) => nodeById(p)?.letter).filter(Boolean).join("+");
    lines.push(`${tagOf(n)}${from ? ` (← ${from})` : ""}: ${n.judgment?.label ?? "판단 전"}${n.judgment ? (n.judgment.reason ? ` / 이유 "${n.judgment.reason}"` : " / 이유 미기록") : ""}`);
  }
  for (const g of groupItems()) {
    const from = g.parents.map((p) => nodeById(p)?.letter).filter(Boolean).join("+");
    lines.push(`[${g.letter}] ${g.members.map((m) => nodeById(m)?.letter).join(" ")}${from ? ` (← ${from}${g.parents_auto ? ", 자동·확인 전" : ""})` : ""}`);
  }
  for (const c of clusterItems()) lines.push(`[내 묶음 '${c.label}'] ${c.members.map((m) => nodeById(m)?.letter).join(" ")} (학생이 묶음)`);
  for (const i of ideaItems()) lines.push(`${i.letter}: "${i.text}" (${i.status === "kept" ? "학생이 남김" : "확인 전"})`);
  lines.push("판단·이유·기준은 학생이 정한 것입니다. 평가하거나 바꾸라고 권하지 마세요.");
  return lines.join("\n");
}

// ---------- 배치 ----------
// 가로: 출처 깊이(열). 세로: 같은 열 안에서 출처 가까이(갈래끼리 모이게). 생성 묶음은 한 상자로, 안의 이미지는 격자로.
// 학생이 옮긴 항목(이미지·메모·묶음)은 그 자리에 고정.
const MW = 120, MH = 148, GAP = 8, GP = 10, HEAD = 34, COLGAP = 70;
function gsize(g) { const k = Math.max(1, g.members.length), cols = Math.min(4, k), rows = Math.ceil(k / cols);
  return { w: GP * 2 + cols * MW + (cols - 1) * GAP, h: HEAD + rows * MH + (rows - 1) * GAP + GP }; }
function layout() {
  const groupOf = {}; for (const g of groupItems()) for (const m of g.members) groupOf[m] = g.id;
  const res = (id) => groupOf[id] ?? id;
  const L = [...items().filter((n) => !groupOf[n.id]), ...groupItems()];
  const byId = Object.fromEntries(L.map((n) => [n.id, n]));
  const depth = {}, out = {}, visiting = new Set();
  const d = (n) => {
    if (depth[n.id] != null) return depth[n.id];
    if (visiting.has(n.id)) return 0; visiting.add(n.id);
    const ps = n.parents.map(res).filter((p) => byId[p] && p !== n.id);
    return (depth[n.id] = ps.length ? 1 + Math.max(...ps.map((p) => d(byId[p]))) : 0);
  };
  const all = L.sort((a, b) => a.created_at.localeCompare(b.created_at));
  all.forEach(d);
  const size = (n) => { if (n.kind === "group") return gsize(n); const small = isOut(n.judgment?.label); return { w: small ? 120 : NODE_W, h: n.kind === "idea" ? 112 : small ? X_H : NODE_H }; };
  const cols = Math.max(0, ...all.map((n) => depth[n.id]));
  const colX = [PAD];
  for (let c = 0; c <= cols; c++) colX[c + 1] = colX[c] + Math.max(NODE_W, ...all.filter((n) => depth[n.id] === c).map((n) => size(n).w)) + COLGAP;
  for (let c = 0; c <= cols; c++) {
    const col = all.filter((n) => depth[n.id] === c).map((n) => {
      const ps = n.parents.map((p) => out[p] ?? out[res(p)]).filter(Boolean);
      return { n, want: ps.length ? ps.reduce((a, p) => a + p.y + p.h / 2, 0) / ps.length : null };
    });
    col.sort((a, b) => (a.want ?? 1e9) - (b.want ?? 1e9) || a.n.created_at.localeCompare(b.n.created_at));
    let next = PAD;
    for (const { n, want } of col) {
      const { w, h } = size(n);
      const y = Math.max(next, want != null ? want - h / 2 : next);
      out[n.id] = { x: colX[c], y, w, h };
      next = y + h + ROW;
      if (n.kind === "group") placeMembers(n, out);
    }
  }
  for (const n of all) { const p = S.positions?.[n.id]; if (p && out[n.id]) { Object.assign(out[n.id], { x: p.x, y: p.y, pinned: true }); if (n.kind === "group") placeMembers(n, out); } }
  const W = Math.max(...Object.values(out).map((p) => p.x + p.w), 400) + PAD;
  const H = Math.max(...Object.values(out).map((p) => p.y + p.h), 300) + PAD;
  return { pos: out, W, H, layoutItems: all };
}
function placeMembers(g, out) {
  const r = out[g.id], cols = Math.min(4, Math.max(1, g.members.length));
  g.members.forEach((m, i) => { out[m] = { x: r.x + GP + (i % cols) * (MW + GAP), y: r.y + HEAD + Math.floor(i / cols) * (MH + GAP), w: MW, h: MH, member: true }; });
}

function groupHtml(g, p) {
  const from = g.parents.map((x) => nodeById(x)).filter(Boolean).map(tagOf).join(" + ");
  return `<div class="group ${g.parents_auto ? "auto" : ""}" data-drag="${g.id}" style="left:${p.x}px;top:${p.y}px;width:${p.w}px;height:${p.h}px">
    <div class="gh"><b>${esc(g.letter)}</b><span class="mut">${from ? `${esc(from)}에서` : "처음 시작"}${g.parents_auto ? " · 자동 · 확인 전" : ""}</span>
      <button class="ghost gbtn" data-gedit="${g.id}">${g.parents_auto ? "출처 확인" : "고치기"}</button></div></div>`;
}

// ---------- 화면 ----------
function render() {
  const pane = root.querySelector(".panel"), keep = pane && pane.dataset.for === String(sel) ? pane.scrollTop : null;
  const winY = window.scrollY;
  const ov = root.querySelector("#vp"), vs = ov ? [ov.scrollLeft, ov.scrollTop] : pendingVp;
  noteSel();
  renderInner();
  const np = root.querySelector(".panel");
  if (np) { np.dataset.for = String(sel); if (keep != null) np.scrollTop = keep; }
  if (keep != null) window.scrollTo(0, winY);
  const nv = root.querySelector("#vp"); // 다시 그려도 캔버스 스크롤 위치 유지
  if (nv && vs) { nv.scrollLeft = vs[0]; nv.scrollTop = vs[1]; if (!ov) pendingVp = null; }
  saveViewSoon();
}
// ---------- 보던 자리 저장(F-004) ----------
// 호스트가 화면을 다시 띄우면(대화 뒤 등) 배율·스크롤·열린 이미지가 처음으로 돌아가므로 서버에 저장해 둔다.
let pendingVp = null, viewTimer = null, lastView = "";
function saveViewSoon() {
  if (demo || !app || mode !== "canvas" || !S?.session) return;
  clearTimeout(viewTimer);
  viewTimer = setTimeout(() => {
    const vp = root.querySelector("#vp"); if (!vp) return;
    const v = { scale, sl: Math.round(vp.scrollLeft), st: Math.round(vp.scrollTop), sel: sel ?? null };
    const k = JSON.stringify(v); if (k === lastView) return; lastView = k;
    app.callServerTool({ name: "app_save_view", arguments: v }).catch(() => {});
  }, 1500);
}
root.addEventListener("scroll", (e) => { if (e.target?.id === "vp") saveViewSoon(); }, true);
function restoreView() {
  const v = S?.view; if (!v || mode !== "canvas") return;
  if (typeof v.scale === "number") scale = Math.min(1.6, Math.max(0.3, v.scale));
  if (v.sel && nodeById(v.sel) && !sel) sel = v.sel;
  pendingVp = [v.sl || 0, v.st || 0];
}
function renderInner() {
  if (!S?.session || mode === "start") return renderStart();
  if (mode === "wrap") return renderWrap();
  const { pos, W, H, layoutItems } = layout();
  const cur = S.current_criterion, prop = S.proposal, n = S.nodes.length, nm = ideaItems().length;
  const focus = S.focus_node_id;
  root.innerHTML = `
  <div class="top">
    <p class="concept"><span class="k">콘셉트</span> ${esc(S.concept ?? S.session.intent ?? "")}</p>
    <div class="crit"><span class="k">1순위 기준</span><b>${esc(cur?.text ?? "-")}</b>
      ${curCrit().length > 1 ? `<button class="ghost" data-act="more">${showMore ? "접기" : `기준 ${curCrit().length - 1}개 더`}</button>` : ""}
      <button class="sec" data-act="crit">기준 변화 기록</button>
      <button class="ghost" data-act="wrap">오늘 정리</button>
      <button class="ghost" data-act="new">새 탐색 시작</button>
      ${S.account ? `<span class="mut acct" title="로그인 계정">${esc(S.account)}</span>` : ""}
      ${avail.includes("fullscreen") && hostMode !== "fullscreen" ? `<button class="sec" data-act="full">크게 보기</button>` : ""}</div>
    ${showMore ? `<div class="more">${curCrit().filter((c) => (c.rank ?? 1) > 1).map((c) => `<p><span class="k">${c.rank}순위</span> ${esc(c.text)}</p>`).join("")}</div>` : ""}
    ${prop ? `<div class="prop"><span class="tag">${prop.rank ?? 1}순위 정리 제안 · 확인 전${(S.proposals?.length ?? 1) > 1 ? ` (1/${S.proposals.length})` : ""}</span><span class="t">${esc(prop.text)}</span>
      <button class="sec" data-act="prop-ok">확인하고 기록</button><button class="ghost" data-act="prop-no">넘기기</button></div>` : ""}
    <div class="tools"><span class="cnt">이미지 ${n}개${nm ? ` · 메모·정리 ${nm}개` : ""}</span>
      <span class="hint">AI로 만든 결과는 버튼으로 올리거나, 웹 페이지에서 바로 끌어다 놓거나, 복사해서 ⌘V로 붙여 넣어요</span>
      <div class="zoom"><button data-act="zout" aria-label="축소">−</button><span>${Math.round(scale * 100)}%</span><button data-act="zin" aria-label="확대">+</button></div>
      <button class="sec" data-act="fit">한눈에 보기</button>
      ${Object.keys(S.positions || {}).length ? `<button class="ghost" data-act="relayout">자동 정렬</button>` : ""}
      <button class="sec" data-act="pick" aria-pressed="${picking}">${picking ? "묶기 그만" : "묶기"}</button>
      <button class="primary" data-act="upload">이미지 올리기</button></div>
    ${promptStrip()}
    ${clusterItems().length ? `<div class="clist"><span class="k">내 묶음</span>${clusterItems().map((c) => `<button type="button" class="cchip" data-cl="${c.id}" aria-pressed="${showCluster === c.id}">${esc(c.label)} <span class="mut">${c.members.length}</span></button>`).join("")}</div>` : ""}
  </div>
  <div class="body">
    <div class="vp" id="vp">
      <div style="width:${W * scale}px;height:${H * scale}px;position:relative">
      <div class="stage${scale < 0.55 ? " zs" : ""}" style="width:${W}px;height:${H}px;transform:scale(${scale})">
        <svg class="edges" width="${W}" height="${H}">${[...layoutItems, ...items().filter((x) => x.group_id && x.parents?.length)].flatMap((c) => c.parents.filter((p) => pos[p] && pos[c.id]).map((p) => {
          const a = pos[p], b = pos[c.id], x1 = a.x + a.w, y1 = a.y + a.h / 2, x2 = b.x, y2 = b.y + Math.min(b.h / 2, 60), m = (x1 + x2) / 2;
          if (c.group_id) { const tx = b.x + b.w / 2, ty = b.y; // 묶음 안 이미지로 가는 선은 위에서 내려와 다른 카드에 가리지 않게
            return `<path class="${sel === c.id || sel === p ? "hot" : ""}" d="M${x1},${y1} C${tx},${y1} ${tx},${ty - 60} ${tx},${ty}"/>`; }
          return `<path class="${sel === c.id || sel === p ? "hot" : ""} ${c.kind === "group" && c.parents_auto ? "auto" : ""}" d="M${x1},${y1} C${m},${y1} ${m},${y2} ${x2},${y2}"/>`;
        })).join("")}</svg>
        ${groupItems().map((g) => groupHtml(g, pos[g.id])).join("")}
        ${items().map((nd) => nodeHtml(nd, pos[nd.id], focus)).join("")}
      </div></div>
      ${n || nm ? "" : `<div class="empty"><div><b style="color:var(--ink)">첫 이미지를 올려 주세요</b>AI로 만든 이미지를 저장해서 여기에 끌어다 놓거나, 위의 [이미지 올리기]를 눌러요.</div></div>`}
    </div>
    ${sel && nodeById(sel) ? (nodeById(sel).kind === "idea" ? ideaPanelHtml(nodeById(sel)) : panelHtml(nodeById(sel)))
      : showCluster && clusterItems().some((c) => c.id === showCluster) ? clusterPanelHtml(clusterItems().find((c) => c.id === showCluster)) : ""}
    ${picking ? `<div class="pickbar" role="status"><span>${picked.size ? `${picked.size}장 고름` : "묶을 이미지를 눌러 고르세요"}${showCluster ? " · 지금 묶음에 더하기" : ""}</span>
      <button class="primary" data-act="pick-done" ${picked.size ? "" : "disabled"}>${showCluster ? "이 묶음에 더하기" : "이름 짓고 묶기"}</button><button class="ghost" data-act="pick">취소</button></div>` : ""}
  </div>`;
  bind();
}

function nodeHtml(nd, p, focus) {
  if (nd.kind === "idea") return `<button class="node idea ${nd.memo} ${nd.status === "proposed" ? "pending" : ""} ${sel === nd.id ? "sel" : ""} ${picking || showCluster ? "dim" : ""}" data-node="${nd.id}"
    style="left:${p.x}px;top:${p.y}px" aria-label="${esc(nd.letter)}, ${nd.status === "kept" ? "남김" : "확인 전"}">
    <span class="nm"><span class="lt">${esc(nd.letter)}</span></span><span class="it">${esc(nd.text)}</span>
    <span class="lb ${nd.status === "kept" ? "" : "none"}">${nd.status === "kept" ? "남김" : "확인 전"}</span></button>`;
  const lb = nd.judgment?.label;
  const x = isOut(lb);
  const cl = clusterItems().find((c) => c.id === showCluster);
  const state2 = picking ? (picked.has(nd.id) ? "picked" : "") : cl ? (cl.members.includes(nd.id) ? "hl" : "dim") : "";
  const tags = clustersOf(nd.id);
  return `<button class="node ${p.member ? "mini" : ""} ${x ? "x" : ""} ${state2} ${sel === nd.id ? "sel" : ""} ${focus === nd.id && !x ? "focus" : ""}" data-node="${nd.id}"
    style="left:${p.x}px;top:${p.y}px" aria-label="${esc(tagOf(nd))}, ${esc(lb ?? "판단 전")}">
    ${nd.image_url ? `<img src="${esc(nd.image_url)}" alt="" draggable="false">` : ""}
    <span class="nm"><span class="lt">${esc(nd.letter)}</span>${x ? "" : esc(nd.name ?? "")}</span>
    <span class="lb ${lb ? LB_CLASS[lb] ?? "" : "none"}">${esc(lb ?? "판단 전")}</span>
    ${pendingUtt(nd.id).length ? `<span class="utag">대화 판단 · 확인 전</span>` : ""}
    ${tags.length && !x ? `<span class="ctags">${tags.slice(0, 2).map((c) => `<span>${esc(c.label)}</span>`).join("")}${tags.length > 2 ? `<span>+${tags.length - 2}</span>` : ""}</span>` : ""}</button>`;
}

function panelHtml(nd) {
  const lb = nd.judgment?.label;
  const grp = groupItems().find((g) => g.members.includes(nd.id));
  const own = nd.parents.length > 0; // 묶음 안 이미지도 자기 출처를 따로 가질 수 있다(F-004)
  const from = (own || !grp ? nd.parents : grp.parents).map((p) => itemById(p)).filter(Boolean);
  return `<aside class="panel" aria-label="${esc(tagOf(nd))}">
    <h2><span class="lt" style="display:inline-flex;align-items:center;justify-content:center;min-width:32px;height:32px;padding:0 6px;border-radius:6px;background:var(--ink);color:var(--paper);font-size:17px">${esc(nd.letter)}</span>${nd.name ? esc(nd.name) : ""}<button class="ghost" data-act="rename" style="font-size:12px;font-weight:400">${nd.name ? "이름 고치기" : "이름 붙이기"}</button>
      <button class="close" data-act="close" aria-label="닫기">×</button></h2>
    ${judgeCtx && judgeCtx.target === nd.id ? `<p class="note">대화에서${judgeCtx.why ? ` (${esc(judgeCtx.why)})` : ""}${judgeCtx.words ? `: "${esc(judgeCtx.words)}"` : ""} — 판단을 직접 골라 주세요.</p>` : ""}
    ${pendingUtt(nd.id).map((u) => `<div class="note">대화에서 이렇게 말했어요: "${esc(u.words)}"<br><span class="mut">AI가 '${esc(nd.letter)} 이미지 전체에 대한 ${esc(u.kind)}'로 분류했어요. 맞으면 아래에서 판단을 골라 기록해 주세요.</span>
      <div><button class="ghost" data-unot="${u.id}">이 이미지 전체에 대한 말이 아니에요</button></div></div>`).join("")}
    ${nd.image_url ? `<img class="big" src="${esc(nd.image_url)}" alt="">` : ""}
    <p class="mut">${grp ? `${esc(grp.letter)} · ` : ""}출처: ${from.length ? from.map((f) => esc(tagOf(f))).join(" + ") : "처음 시작"}${grp && own ? " (이 이미지만 따로)" : grp?.parents_auto ? " (묶음 · 자동 · 확인 전)" : grp ? " (묶음 출처)" : ""} · ${esc(nd.origin ?? "")}로 올림
      <button class="ghost" data-act="nsrc" style="font-size:12px">출처 고치기</button></p>
    ${nd.source?.host ? `<p class="mut">가져온 곳: ${nd.source.url ? `<a href="${esc(nd.source.url)}" target="_blank" rel="noopener noreferrer">${esc(nd.source.host)}</a>` : esc(nd.source.host)}</p>` : ""}
    ${clustersOf(nd.id).length ? `<p class="mut">내 묶음: ${clustersOf(nd.id).map((c) => `<button class="ghost" data-cl="${c.id}">${esc(c.label)}</button>`).join(" ")}</p>` : ""}
    <div class="row"><button class="sec" data-act="talk">대화창에 '${esc(nd.letter)}에 대해 이야기하기' 보내기</button>
      <button class="sec" data-act="child">여기서 이어서 올리기</button></div>
    ${judgeBlock(nd)}
    ${uttOf(nd.id).length ? `<div><p class="mut" style="font-weight:700;margin-bottom:4px">대화에서 나온 판단</p><ul class="hist">${uttOf(nd.id).map((u) =>
      `<li>"${esc(u.words)}" · ${u.element ? `${esc(u.element)} · ` : ""}${esc(UT[u.target] ?? u.target)}${uttTag(u)} · ${esc(u.kind)}${u.status === "supplement" ? " · 캔버스 판단에 덧붙음" : ""}${u.confirmed_label ? ` → <b style="color:var(--ink)">${esc(u.confirmed_label)}</b>로 기록` : ""}</li>`).join("")}</ul></div>` : ""}
    ${nd.history.length ? `<div><p class="mut" style="font-weight:700;margin-bottom:4px">이 이미지의 판단 이력</p><ul class="hist">${nd.history.slice().reverse().map((h) =>
      `<li>${esc(h.created_at.slice(5, 16).replace("T", " "))} · <b style="color:var(--ink)">${esc(h.label)}</b> · ${h.reason ? esc(h.reason) : "이유 없음"}</li>`).join("")}</ul></div>` : ""}
  </aside>`;
}

// 판단: 누르면 바로 기록. 이유·기준은 고르지 않아도 되고, 대화에서 이미 말한 이유는 연결해서 보여 준다
// 프롬프트 카드: 최근 3개. [결과 올리기] 또는 카드 위에 끌어다 놓으면 출처가 바탕 이미지로 정해진다
function promptStrip() {
  const ps = (S.prompts || []).slice(-3).reverse();
  if (!ps.length) return "";
  const L = (ids) => ids.map((i) => nodeById(i)?.letter).filter(Boolean).join("·");
  return `<div class="plist"><span class="k">프롬프트</span>${ps.map((p) => `<div class="pcard" data-prompt="${p.id}">
    <div class="ph"><b>${esc(p.label)}</b> <span class="mut">${p.based_on.length ? `${esc(L(p.based_on))} 바탕` : "바탕 없음"}${p.results.length ? ` · 결과 ${esc(L(p.results))}` : ""}</span></div>
    <div class="pt" title="${esc(p.text)}">${esc(p.text)}</div>
    <div class="pa"><button class="ghost" data-pcopy="${p.id}">복사</button><button class="sec" data-pup="${p.id}">결과 올리기</button></div></div>`).join("")}
    <span class="mut ph2">결과를 카드 위에 끌어다 놓아도 돼요</span></div>`;
}
async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch { /* 앱 화면 안에서는 막힐 수 있음 */ }
  const ta = document.createElement("textarea"); ta.value = t; ta.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(ta); ta.select();
  let ok = false; try { ok = document.execCommand("copy"); } catch { ok = false; } ta.remove(); return ok;
}
function bindPrompts() {
  root.querySelectorAll("[data-pcopy]").forEach((b) => (b.onclick = async () => {
    const p = S.prompts.find((x) => x.id === b.dataset.pcopy);
    toast((await copyText(p.text)) ? `${p.label} 프롬프트를 복사했어요` : "복사가 막혀 있어요. 대화창의 프롬프트를 복사해 주세요");
  }));
  root.querySelectorAll("[data-pup]").forEach((b) => (b.onclick = () => { const p = S.prompts.find((x) => x.id === b.dataset.pup); pickFile(p.based_on, p.id); }));
  root.querySelectorAll(".pcard").forEach((card) => {
    const p = S.prompts.find((x) => x.id === card.dataset.prompt);
    const ok = (e) => [...(e.dataTransfer?.types || [])].some((t) => t === "Files" || t === "text/uri-list" || t === "text/html");
    card.addEventListener("dragover", (e) => { if (!ok(e)) return; e.preventDefault(); e.stopPropagation(); card.classList.add("droptarget"); });
    card.addEventListener("dragleave", () => card.classList.remove("droptarget"));
    card.addEventListener("drop", (e) => {
      e.preventDefault(); e.stopPropagation(); card.classList.remove("droptarget");
      const fs = [...(e.dataTransfer?.files || [])].filter((x) => x.type.startsWith("image/"));
      uploadPrompt = p.id;
      if (fs.length > 1) return openBatch(fs, p.based_on, "한꺼번에", true);
      if (fs.length) return openSource(fs[0], p.based_on, "끌어다 놓기", true);
      const hits = webImagesFrom(e.dataTransfer); // 웹 이미지는 가져온 뒤 같은 흐름으로(uploadPrompt는 그때까지 유지)
      if (hits.length > 1) return importWebMany(hits, p.based_on, true);
      return importWeb(hits[0] || null, p.based_on, true);
    });
  });
}

function judgeBlock(nd) {
  const j = nd.judgment, lb = j?.label;
  const said = (S.utterances || []).find((u) => u.node_judgment_id && u.node_judgment_id === j?.id);
  const crit = (S.current_criteria || []);
  return `<div class="judge" data-jid="${esc(j?.id ?? "")}"><p style="font-weight:700;font-size:14px;margin-bottom:6px">판단 <span class="mut" style="font-weight:400">누르면 바로 기록돼요</span></p>
    <div class="labels" role="group" aria-label="판단">${Object.keys(LABELS).map((k) => `<button type="button" aria-pressed="${lb === k}" data-label="${k}" title="${LABELS[k]}"><b>${k}</b><span>${LABELS[k]}</span></button>`).join("")}</div>
    ${j && LABELS[lb] ? `<div class="jextra">
      ${said ? `<p class="mut">대화에서 한 말: "${esc(said.words)}"</p>` : ""}
      ${crit.length ? `<p class="mut" style="margin:6px 0 4px">어떤 기준으로 봤나요? <span>· 선택</span></p><div class="chips">${crit.map((c) => `<button type="button" class="chip" data-cref="${c.rank ?? 1}" aria-pressed="${j.criterion_ref === String(c.rank ?? 1)}" title="${esc(c.text)}">${c.rank ?? 1}순위 · ${esc(c.text.length > 14 ? c.text.slice(0, 14) + "…" : c.text)}</button>`).join("")}<button type="button" class="chip" data-cref="none" aria-pressed="${j.criterion_ref === "none"}">기준에 없는 이유</button></div>` : ""}
      <label class="f" style="margin-top:8px"><span class="mut" style="font-weight:400">이유 · 선택${said ? " (대화에서 이미 말했다면 안 적어도 돼요)" : ""}</span><textarea id="reason" rows="2" placeholder="내 말로 짧게">${esc(j.reason ?? "")}</textarea></label>
      <p class="mut" id="rsave" aria-live="polite" style="font-size:11px;margin-top:2px">${j.reason ? "저장됨" : "적으면 자동으로 저장돼요"}</p>
    </div>` : ""}</div>`;
}

function ideaPanelHtml(i) {
  const pending = i.status === "proposed", sum = i.memo === "summary";
  const rel = new Set(i.related); if (i.about === "concept") rel.add("concept");
  return `<aside class="panel" aria-label="${esc(i.letter)}">
    <h2><span class="lt" style="display:inline-flex;align-items:center;justify-content:center;padding:0 6px;height:24px;border-radius:5px;background:var(--ink);color:var(--paper);font-size:12px">${esc(i.letter)}</span>${sum ? "대화 정리" : "아이디어 메모"}
      <button class="close" data-act="close" aria-label="닫기">×</button></h2>
    ${pending ? `<p class="note">${sum ? "대화에서 AI가 정리한 내용이에요. 내 생각과 맞게 고쳐서 남기거나, 아니면 지워 주세요." : "대화에서 AI가 옮겨 적은 말이에요. 내 생각과 맞게 고쳐서 남기거나, 아니면 지워 주세요."}</p>
      <label class="f">${sum ? "정리" : "메모"}<textarea id="itext" rows="4">${esc(i.text_relayed)}</textarea></label>
      <div><p style="font-weight:700;font-size:14px;margin-bottom:6px">${sum ? "무엇에 관한 정리인가요?" : "어떤 이미지에서 나온 생각인가요?"} <span class="mut" style="font-weight:400">없으면 비워 둬요</span></p>
        <div class="srcs"><button type="button" class="src" data-rel="concept" aria-pressed="${rel.has("concept")}">콘셉트</button>${S.nodes.map((n) => `<button type="button" class="src" data-rel="${n.id}" aria-pressed="${rel.has(n.id)}">${n.image_url ? `<img src="${esc(n.image_url)}" alt="">` : ""}${esc(tagOf(n))}</button>`).join("") || `<span class="mut">아직 이미지가 없어요.</span>`}</div></div>
      <div class="row"><button class="primary" id="keep">남기기</button><button class="sec" id="drop">지우기</button></div>`
    : `<p style="font-size:15px;line-height:1.6">${esc(i.text_final ?? i.text_relayed)}</p>
      ${i.text_final && i.text_final !== i.text_relayed ? `<p class="mut">${sum ? "AI가 처음 정리한 문장" : "처음 옮겨진 말"}: "${esc(i.text_relayed)}"</p>` : ""}
      ${i.text_final && i.text_final !== i.text_relayed ? "" : `<p class="mut">${sum ? "AI가 정리한 문장 그대로 남겼어요." : ""}</p>`}
      <p class="mut">관련: ${[i.about === "concept" ? "콘셉트" : null, ...i.related.map((r) => nodeById(r)?.letter)].filter(Boolean).join(" + ") || "없음"}</p>
      <button class="sec" data-act="child">여기서 이어서 이미지 올리기</button>`}
  </aside>`;
}

function clusterPanelHtml(c) {
  return `<aside class="panel" aria-label="${esc(c.label)}">
    <h2>${esc(c.label)}<button class="close" data-act="cl-close" aria-label="닫기">×</button></h2>
    <p class="mut">내가 묶은 이미지 ${c.members.length}장 · 라운드와 상관없이 묶을 수 있어요</p>
    <label class="f"><span>묶음 이름</span><input type="text" id="cname" maxlength="40" value="${esc(c.name ?? "")}"></label>
    <div class="srcs">${c.members.map((m) => nodeById(m)).filter(Boolean).map((n) => `<span class="src">${n.image_url ? `<img src="${esc(n.image_url)}" alt="">` : ""}${esc(n.letter)}<button class="ghost" data-crm="${n.id}" aria-label="${esc(n.letter)} 빼기">빼기</button></span>`).join("")}</div>
    <div class="row"><button class="sec" data-act="cl-add">이미지 더 넣기</button><button class="sec" data-act="cl-save">이름 저장</button></div>
    <button class="sec" data-act="cl-crit">이 이름을 판단 기준으로 기록하기</button>
    <p class="mut">묶은 이유가 고를 때 보는 기준이라면 기준으로 남겨 두세요. 누르면 기준 기록 창이 열려요.</p>
    <button class="ghost" data-act="cl-del">묶음 풀기</button>
  </aside>`;
}

function askClusterName(members) {
  const scrim = document.createElement("div"); scrim.className = "scrim";
  scrim.innerHTML = `<div class="sheet" role="dialog" aria-label="묶음 이름"><h2>${members.length}장 묶기</h2>
    <div class="srcs">${members.map((m) => nodeById(m)).filter(Boolean).map((n) => `<span class="src">${n.image_url ? `<img src="${esc(n.image_url)}" alt="">` : ""}${esc(n.letter)}</span>`).join("")}</div>
    <label class="f"><span>이 묶음을 한마디로 하면? <span class="mut" style="font-weight:400">· 선택</span></span><input type="text" id="cn" maxlength="40"></label>
    <div class="row"><button class="primary" id="ok">묶기</button><button class="sec" id="cancel">취소</button></div></div>`;
  document.body.appendChild(scrim);
  scrim.querySelector("#cn").focus();
  scrim.querySelector("#cancel").onclick = () => scrim.remove();
  scrim.querySelector("#ok").onclick = async () => {
    const name = scrim.querySelector("#cn").value;
    let r; try { r = await call("app_add_cluster", { name, members }); } catch (e) { return toast(e.message); }
    S = r; scrim.remove(); picking = false; picked = new Set(); showCluster = r.created_cluster ?? null; sel = null;
    const c = clusterItems().find((x) => x.id === showCluster);
    if (c) await tellModel(`${summary()}\n학생이 ${c.members.map((m) => nodeById(m)?.letter).join(", ")}를 '${c.label}'(으)로 묶었습니다. 묶은 이유를 평가하거나 기준으로 바꾸자고 제안하지 마세요.`);
    render();
  };
}

// 메모·정리를 관련 대상(콘셉트, 이미지별, 연결 없음)으로 묶어 보여 준다
// 메모·정리는 한 번만 보여 주고, 연결된 이미지는 칩으로 붙인다(이전에는 이미지마다 반복, F-004)
function groups(memos) {
  const chips = (i) => [...(i.about === "concept" ? [`<span class="tg">콘셉트</span>`] : []),
    ...i.related.map((r) => nodeById(r)).filter(Boolean).map((n) => `<button class="ghost mini" data-go="${n.id}">${esc(n.letter)}</button>`)].join(" ");
  const line = (i) => `<li><button class="ghost" data-go="${i.id}">${esc(i.letter)}</button> ${esc(i.text)} ${chips(i)}${i.status === "proposed"
    ? ` <span class="mut">(확인 전)</span> <button class="sec mini" data-keep="${i.id}">남기기</button> <button class="ghost" data-drop="${i.id}">지우기</button>` : ""}</li>`;
  return `<ul class="hist" style="font-size:14px;color:var(--ink)">${memos.slice().sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "")).map(line).join("")}</ul>`;
}

function renderWrap() {
  const heldIds = new Set((S.utterances || []).filter((u) => ["보류", "나중에 참고"].includes(u.kind) && u.status !== "not_image").flatMap((u) => [u.node_id, ...(u.node_ids || [])]).filter(Boolean));
  const by = (lb) => S.nodes.filter((n) => (n.judgment?.label ?? null) === lb && !(lb === null && heldIds.has(n.id)));
  const held = S.nodes.filter((n) => !n.judgment && heldIds.has(n.id));
  const said = new Set((S.utterances || []).filter((u) => u.status === "supplement" || u.confirmed_label).map((u) => u.node_id).filter(Boolean));
  const kept = ideaItems().filter((i) => i.status === "kept"), pend = ideaItems().filter((i) => i.status === "proposed");
  const list = (arr) => arr.length ? `<div class="srcs">${arr.map((n) => `<button type="button" class="src" data-go="${n.id}">${n.image_url ? `<img src="${esc(n.image_url)}" alt="">` : ""}${esc(tagOf(n))}${said.has(n.id) ? ' <span class="mut">· 대화에서도 말함</span>' : ""}</button>`).join("")}</div>` : `<p class="mut">없음</p>`;
  // 판단 전이 많으면 썸네일 대신 알파벳만(정리가 길어지지 않게)
  const brief = (arr) => arr.length > 12 ? `<p>${arr.map((n) => `<button class="ghost mini" data-go="${n.id}">${esc(n.letter)}</button>`).join(" ")}</p>` : list(arr);
  const crit = S.criteria.filter((c) => c.status === "confirmed").sort((a, b) => (a.rank ?? 1) - (b.rank ?? 1) || a.created_at.localeCompare(b.created_at));
  root.innerHTML = `<div class="start" style="max-width:760px"><h1>오늘 정리</h1>
    <p><span class="mut">콘셉트</span><br>${esc(S.concept ?? S.session.intent ?? "")}</p>
    ${S.concepts?.length ? `<p class="mut">처음 콘셉트: ${esc(S.session.intent ?? "")} → ${S.concepts.length}번 고침</p>` : ""}
    <div><h2 style="font-size:14px;margin:0 0 8px">판단 기준의 변화 ${crit.some((c) => c.change_type !== "처음") ? `(${crit.filter((c) => c.change_type !== "처음").length}번 바뀜)` : "(처음 그대로)"}</h2>
      <ol class="tl">${crit.map((c) => `<li><span class="tg">${c.rank ?? 1}순위 · ${esc(c.change_type)}</span><span class="mut">${esc(c.created_at.slice(5, 16).replace("T", " "))}</span><p>${esc(c.text)}</p></li>`).join("")}</ol></div>
    <div><h2 style="font-size:14px;margin:0 0 8px">판단 전 ${by(null).length}개 <span class="mut" style="font-weight:400">눌러서 지금 판단하거나, 그대로 두어도 돼요</span></h2>${brief(by(null))}</div>
    ${held.length ? `<div><h2 style="font-size:14px;margin:0 0 8px">대화에서 보류·나중에 참고 ${held.length}개 <span class="mut" style="font-weight:400">캔버스에서는 아직 판단 전</span></h2>${list(held)}</div>` : ""}
    ${Object.keys(LABELS).map((lb) => `<div><h2 style="font-size:14px;margin:0 0 8px">${lb} ${by(lb).length}개</h2>${list(by(lb))}</div>`).join("")}
    ${["선택", "보류", "제외"].some((lb) => by(lb).length) ? `<p class="mut">이전 단어(선택·보류·제외)로 기록된 이미지: ${["선택", "보류", "제외"].map((lb) => by(lb).map((n) => `${n.letter}(${lb})`).join(" ")).join(" ")}</p>` : ""}
    ${S.utterances?.filter((u) => u.status !== "supplement").length ? `<div><h2 style="font-size:14px;margin:0 0 8px">대화에서 나온 판단 ${S.utterances.filter((u) => u.status !== "supplement").length}개 <span class="mut" style="font-weight:400">캔버스 판단과 같은 말은 위 이미지에 '대화에서도 말함'으로</span></h2><ul class="hist">${S.utterances.filter((u) => u.status !== "supplement").map((u) =>
      `<li>"${esc(u.words)}" · ${esc(UT[u.target] ?? u.target)}${u.node_id ? ` (${esc(nodeById(u.node_id)?.letter ?? "")}${u.element ? ` · ${esc(u.element)}` : ""})` : esc(uttTag(u))} · ${esc(u.kind)}${u.status === "proposed" ? " · 캔버스 확인 전" : u.confirmed_label ? ` → ${esc(u.confirmed_label)}` : ""}</li>`).join("")}</ul></div>` : ""}
    ${clusterItems().length ? `<div><h2 style="font-size:14px;margin:0 0 8px">내가 만든 묶음 ${clusterItems().length}개</h2>${clusterItems().map((c) => `<p style="margin:4px 0"><b>${esc(c.label)}</b> <span class="mut">${c.members.map((m) => nodeById(m)?.letter).filter(Boolean).join(" ")}</span></p>`).join("")}</div>` : ""}
    <div><h2 style="font-size:14px;margin:0 0 8px">메모·대화 정리 ${kept.length}개 남김${pend.length ? ` · 확인 전 ${pend.length}개` : ""}</h2>
      ${kept.length || pend.length ? groups([...kept, ...pend]) : `<p class="mut">없음</p>`}</div>
    <button class="primary" data-act="back">캔버스로 돌아가기</button></div>`;
  const toCanvas = async () => {
    mode = "canvas";
    // 대화 안에 좁게 열려 있으면 크게 보기(오른쪽 패널)로 연다(F-004)
    if (app && hostMode === "inline" && avail.includes("fullscreen")) { try { const r = await app.requestDisplayMode({ mode: "fullscreen" }); hostMode = r?.mode || hostMode; } catch {} }
    render();
  };
  root.querySelectorAll("[data-go]").forEach((b) => (b.onclick = () => { sel = b.dataset.go; toCanvas(); }));
  // 확인 전 메모·정리를 여기서 한 번에 처리(문장을 고치려면 이름을 눌러 캔버스에서)
  const resolve = (id, keep) => async () => {
    const i = ideaItems().find((x) => x.id === id);
    try { S = await call("app_resolve_idea", { idea_id: id, keep, related: i.related, concept: i.about === "concept" }); } catch (e) { return toast(e.message); }
    await tellModel(`${summary()}\n학생이 ${i.letter}를 ${keep ? "남겼습니다" : "지웠습니다"}.`);
    renderWrap();
  };
  root.querySelectorAll("[data-keep]").forEach((b) => (b.onclick = resolve(b.dataset.keep, true)));
  root.querySelectorAll("[data-drop]").forEach((b) => (b.onclick = resolve(b.dataset.drop, false)));
  root.querySelector('[data-act="back"]').onclick = toCanvas;
}

function renderStart() {
  const crit = (r, req) => `<div class="cr"><label class="f"><span>${r}순위${req ? "" : ' <span class="mut" style="font-weight:400">· 선택</span>'}</span><textarea id="c${r}" rows="2"></textarea></label>
    ${r === 1 ? `<label class="f sub"><span>이 기준은 콘셉트의 어느 부분에서 나왔나요? <span class="mut">· 선택</span></span><textarea id="b1" rows="2"></textarea></label>` : ""}</div>`;
  root.innerHTML = `<div class="start"><h1>탐색 시작</h1>
  <p class="mut">대화를 시작하기 전에 직접 적어 주세요.</p>
  <label class="f">디자인 콘셉트<span class="q">누구를 위한, 무엇을, 어떤 경험으로 만들려고 하나요?</span><textarea id="intent" rows="3"></textarea></label>
  <div class="cblock"><p class="f" style="margin:0">판단 기준<span class="q">결과를 고를 때 무엇을 먼저 볼 건가요?</span></p>
    <p class="mut">지금 가장 먼저 볼 것을 적어 주세요. 확실하지 않아도 괜찮아요. 바뀌면 언제든 고쳐 적을 수 있어요.</p>
    ${crit(1, true)}${crit(2)}${crit(3)}</div>
  <button class="primary" id="go" disabled>저장하고 캔버스 열기</button>
  ${S?.session ? `<p class="mut">지금 탐색(콘셉트: ${esc(S.session.intent ?? "-")})은 지워지지 않고 그대로 남아요. <button class="ghost" id="back">지난 탐색 이어가기</button></p>` : ""}
  <p class="note">여기에는 내가 올린 이미지와 내가 고른 출처·판단·기준만 저장돼요. 대화는 평소처럼 ChatGPT·Claude 창에서 해요.</p>
  ${S?.account ? `<p class="mut acct">로그인 계정: ${esc(S.account)}${S?.session ? "" : " · 지난 탐색이 있는데 보이지 않으면 다른 Google 계정으로 들어온 거예요. 커넥터를 끊고 그 계정으로 다시 연결해 주세요."}</p>` : ""}</div>`;
  const $ = (q) => root.querySelector(q);
  const go = $("#go"), i = $("#intent"), c1 = $("#c1");
  i.oninput = c1.oninput = () => (go.disabled = !(i.value.trim() && c1.value.trim()));
  const back = $("#back"); if (back) back.onclick = () => { mode = "canvas"; render(); };
  go.onclick = async () => {
    go.disabled = true;
    const criteria = [1, 2, 3].map((r) => ({ rank: r, text: $(`#c${r}`).value, basis: r === 1 ? $("#b1").value : undefined })).filter((c) => c.text.trim());
    try { S = await call("app_save_session", { intent: i.value, criteria }); mode = "canvas"; sel = null; }
    catch (e) { go.disabled = false; return toast(e.message); }
    await tellModel(`학생이 디자인 콘셉트와 판단 기준을 직접 적었습니다.\n콘셉트: "${i.value.trim()}"\n${criteria.map((c) => `${c.rank}순위 기준: "${c.text.trim()}"`).join("\n")}\n캔버스에 이미지를 올리면 알파벳(A, B…)이 붙습니다.`);
    render();
  };
}

// ---------- 이벤트 ----------
function bind() {
  root.querySelectorAll("[data-node]").forEach((b) => {
    b.onclick = () => {
      if (dragged) { dragged = false; return; }
      const id = b.dataset.node;
      if (picking) { if (nodeById(id)?.kind === "idea") return; picked.has(id) ? picked.delete(id) : picked.add(id); return render(); }
      sel = id; render();
    };
    if (!b.classList.contains("mini")) b.onpointerdown = (e) => startDrag(e, b, b.dataset.node);
  });
  const act = (k, f) => root.querySelectorAll(`[data-act="${k}"]`).forEach((b) => (b.onclick = f));
  act("close", () => { sel = null; render(); });
  act("pick", () => { picking = !picking; picked = new Set(); if (!picking) render(); else { sel = null; render(); } });
  act("pick-done", async () => {
    const ids = [...picked];
    if (showCluster) {
      try { S = await call("app_update_cluster", { cluster_id: showCluster, add: ids }); } catch (e) { return toast(e.message); }
      picking = false; picked = new Set(); render(); return;
    }
    askClusterName(ids);
  });
  root.querySelectorAll("[data-cl]").forEach((b) => (b.onclick = () => { showCluster = showCluster === b.dataset.cl && !sel ? null : b.dataset.cl; sel = null; picking = false; render(); }));
  act("cl-close", () => { showCluster = null; render(); });
  act("cl-add", () => { picking = true; picked = new Set(); render(); });
  act("cl-save", async () => {
    const name = root.querySelector("#cname")?.value ?? "";
    try { S = await call("app_update_cluster", { cluster_id: showCluster, name }); } catch (e) { return toast(e.message); }
    toast("이름을 저장했어요"); render();
  });
  act("cl-crit", () => { const c = clusterItems().find((x) => x.id === showCluster); if (c) openCriterion(null, null, c.name || ""); });
  act("cl-del", async () => {
    try { S = await call("app_update_cluster", { cluster_id: showCluster, delete: true }); } catch (e) { return toast(e.message); }
    showCluster = null; toast("묶음을 풀었어요. 기록은 남아요"); render();
  });
  root.querySelectorAll("[data-crm]").forEach((b) => (b.onclick = async () => {
    try { S = await call("app_update_cluster", { cluster_id: showCluster, remove: [b.dataset.crm] }); } catch (e) { return toast(e.message); }
    render();
  }));
  root.querySelectorAll("[data-drag]").forEach((g) => (g.onpointerdown = (e) => { if (e.target.closest("button")) return; startDrag(e, g, g.dataset.drag); }));
  root.querySelectorAll("[data-gedit]").forEach((b) => (b.onclick = (e) => { e.stopPropagation(); openGroup(groupItems().find((g) => g.id === b.dataset.gedit)); }));
  act("upload", () => pickFile([]));
  act("child", () => pickFile([sel]));
  act("nsrc", () => { const nd = nodeById(sel); if (nd) openNodeSource(nd); });
  act("rename", async () => {
    const nd = nodeById(sel); if (!nd) return;
    const scrim = document.createElement("div"); scrim.className = "scrim";
    scrim.innerHTML = `<div class="sheet" role="dialog" aria-label="이름"><h2>${esc(nd.letter)}의 이름</h2>
      <label class="f">이 이미지를 뭐라고 부를까요? <span class="mut" style="font-weight:400">· 비워 두면 알파벳으로만 불러요</span><input type="text" id="nm" maxlength="40" value="${esc(nd.name ?? "")}"></label>
      <div class="row"><button class="primary" id="ok">저장</button><button class="sec" id="cancel">취소</button></div></div>`;
    document.body.appendChild(scrim); scrim.querySelector("#nm").focus();
    const tr = track("name", { via: nd.name ? "rename" : "first" });
    scrim.querySelector("#cancel").onclick = () => { scrim.remove(); tr.done("closed"); };
    scrim.querySelector("#ok").onclick = async () => {
      try { S = await call("app_set_node_name", { node_id: nd.id, name: scrim.querySelector("#nm").value }); } catch (e) { return toast(e.message); }
      scrim.remove(); tr.done("saved"); render();
    };
  });
  act("zin", () => setScale(scale + 0.1));
  act("zout", () => setScale(scale - 0.1));
  act("fit", () => { fit(); call("app_event", { type: "zoom_fit" }).catch(() => {}); });
  act("full", async () => { try { const r = await app.requestDisplayMode({ mode: "fullscreen" }); hostMode = r?.mode || hostMode; render(); } catch {} });
  act("crit", () => openCriterion());
  act("new", () => { mode = "start"; render(); });
  act("relayout", async () => { try { S = await call("app_reset_positions"); } catch (e) { return toast(e.message); } render(); });
  act("more", () => { showMore = !showMore; render(); });
  act("wrap", () => { mode = "wrap"; render(); call("app_event", { type: "wrap_view" }).catch(() => {}); });
  act("prop-ok", () => openCriterion(S.proposal));
  act("prop-no", async () => { S = await call("app_save_criterion", { proposal_id: S.proposal.id, dismiss: true }); toast("정리 제안을 넘겼어요"); render(); });
  act("talk", async () => {
    const nd = nodeById(sel);
    S = await call("app_event", { type: "focus", node_id: nd.id }).then(() => call("app_get_state"));
    await tellModel(`${summary()}\n학생이 ${tagOf(nd)}에 대해 이야기하려고 합니다. 이미지가 필요하면 view_image로 볼 수 있습니다.`);
    render(); await say(`${tagOf(nd)}에 대해 이야기해 볼게요.`);
  });
  const ip = root.querySelector(".panel #keep")?.closest(".panel");
  if (ip) {
    const i = nodeById(sel), rel = new Set(i.related);
    ip.querySelectorAll("[data-rel]").forEach((b) => (b.onclick = () => { const k = b.dataset.rel; rel.has(k) ? rel.delete(k) : rel.add(k); b.setAttribute("aria-pressed", rel.has(k)); }));
    const done = async (keep) => {
      const text = ip.querySelector("#itext").value;
      try { S = await call("app_resolve_idea", { idea_id: i.id, keep, text, related: [...rel].filter((r) => r !== "concept"), concept: rel.has("concept") }); } catch (e) { return toast(e.message); }
      if (!keep) sel = null;
      await tellModel(`${summary()}\n학생이 ${i.letter}를 ${keep ? `남겼습니다: "${text.trim()}"` : "지웠습니다"}.`);
      toast(keep ? `${i.letter}를 남겼어요` : `${i.letter}를 지웠어요`); render();
    };
    ip.querySelector("#keep").onclick = () => done(true);
    ip.querySelector("#drop").onclick = () => done(false);
  }
  const panel = root.querySelector(".panel .judge")?.closest(".panel");
  if (panel) {
    panel.querySelectorAll("[data-unot]").forEach((b) => (b.onclick = async () => {
      try { S = await call("app_dismiss_utterance", { utterance_id: b.dataset.unot }); } catch (e) { return toast(e.message); }
      toast("이미지 판단으로는 남기지 않았어요. 한 말은 기록에 남아요"); render();
    }));
    const jid = () => panel.querySelector(".judge").dataset.jid;
    panel.querySelectorAll("[data-label]").forEach((b) => (b.onclick = async () => {
      const nd = nodeById(sel), label = b.dataset.label;
      if (nd.judgment?.label === label) return;
      panel.querySelectorAll("[data-label]").forEach((x) => (x.disabled = true));
      const pu = pendingUtt(nd.id).at(-1);
      const had = !!nd.judgment, viaAi = !!(judgeCtx && judgeCtx.target === nd.id);
      try { S = await call("app_set_judgment", { node_id: nd.id, label, ...(pu ? { utterance_id: pu.id } : {}) }); }
      catch (e) { panel.querySelectorAll("[data-label]").forEach((x) => (x.disabled = false)); return toast(e.message); }
      call("app_event", { type: "burden", act: "judge", outcome: "judged", node_id: nd.id, ms: Math.round(performance.now() - selSince.t),
        via: viaAi ? "ai_window" : pu ? "utterance" : "panel", changed: had }).catch(() => {});
      if (viaAi && judgeReq) { judgeReq.done("judged"); judgeReq = null; }
      judgeCtx = null;
      const j = nodeById(nd.id).judgment;
      const msg = `${tagOf(nd)}: 학생이 '${label}'(으)로 기록.${pu ? ` (대화에서 한 말: "${pu.words}")` : ""}`;
      if (q6) { await tellModel(`${summary()}\n${msg}\n이 판단을 평가하지 말고, 다음 질문만 이 문장 그대로 하세요: "${q6}"`); await say(`${tagOf(nd)}을(를) '${label}'(으)로 기록했어요.`); }
      else await tellModel(`${summary()}\n${msg}`);
      render();
      undoToast(`${nd.letter} → ${label}`, async () => {
        try { S = await call("app_undo_judgment", { judgment_id: j.id }); } catch (e) { return toast(e.message); }
        await tellModel(`${summary()}\n학생이 ${nd.letter}의 '${label}' 기록을 되돌렸습니다.`); render();
      });
    }));
    const rs = panel.querySelector("#reason"), rst = panel.querySelector("#rsave");
    let saved = rs?.value ?? "", told = saved, timer = null, rStart = null, rSaves = 0;
    const saveReason = async (tell) => {
      clearTimeout(timer); if (!rs) return;
      if (rs.value !== saved) {
        const v = rs.value; if (rst) rst.textContent = "저장 중…";
        try { S = await call("app_update_judgment", { judgment_id: jid(), reason: v }); saved = v; rSaves++; if (rst) rst.textContent = "저장됨"; }
        catch (e) { if (rst) rst.textContent = "저장 안 됨"; return toast(e.message); }
      }
      if (tell && rStart != null) {
        call("app_event", { type: "burden", act: "reason", outcome: "saved", node_id: sel, ms: Math.round(performance.now() - rStart), n: rSaves, count: saved.trim().length }).catch(() => {});
        rStart = null; rSaves = 0;
      }
      if (tell && told !== saved) { told = saved; const nd = nodeById(sel); await tellModel(`${summary()}\n학생이 ${nd.letter} 판단에 이유를 적었습니다: "${saved.trim()}"`); }
    };
    if (rs) {
      rs.oninput = () => { if (rStart == null) rStart = performance.now(); if (rst) rst.textContent = "입력 중…"; clearTimeout(timer); timer = setTimeout(() => saveReason(false), 900); };
      // 칸을 벗어나면 저장 후 다시 그려서 아래 판단 이력의 '이유 미기록'도 바로 바뀌게 한다
      rs.onchange = async () => { await saveReason(true); if (!panel.contains(document.activeElement) || document.activeElement !== rs) render(); };
    }
    panel.querySelectorAll("[data-cref]").forEach((b) => (b.onclick = async () => {
      await saveReason(true); // 이유를 먼저 저장해야 다시 그릴 때 사라지지 않는다
      const v = b.getAttribute("aria-pressed") === "true" ? "" : b.dataset.cref;
      try { S = await call("app_update_judgment", { judgment_id: jid(), criterion_ref: v }); } catch (e) { return toast(e.message); }
      render();
    }));
  }
  bindDrop(); bindPrompts();
  const vp = root.querySelector("#vp");
  if (vp) vp.onclick = (e) => { if (e.target === vp || e.target.classList.contains("stage")) { if (sel) { sel = null; render(); } } };
}

// 끌어 옮기기: 4px 이상 움직이면 옮기기로 보고, 놓을 때 위치를 저장한다(클릭은 그대로 선택)
let dragged = false;
function startDrag(e, el, id) {
  if (e.button !== 0) return;
  const x0 = e.clientX, y0 = e.clientY, left0 = el.offsetLeft, top0 = el.offsetTop;
  let moving = false;
  const move = (ev) => {
    const dx = (ev.clientX - x0) / scale, dy = (ev.clientY - y0) / scale;
    if (!moving && Math.hypot(dx, dy) * scale < 4) return;
    moving = true; el.classList.add("dragging");
    el.style.left = Math.max(0, left0 + dx) + "px"; el.style.top = Math.max(0, top0 + dy) + "px";
  };
  const up = async () => {
    window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up);
    if (!moving) return;
    dragged = true; setTimeout(() => (dragged = false), 0); el.classList.remove("dragging");
    const x = el.offsetLeft, y = el.offsetTop;
    S.positions = { ...(S.positions || {}), [id]: { x, y } };
    render();
    try { await call("app_set_position", { item_id: id, x, y }); } catch (err) { toast(err.message); }
  };
  window.addEventListener("pointermove", move); window.addEventListener("pointerup", up);
}

function setScale(v) { scale = Math.min(1.6, Math.max(0.3, Math.round(v * 100) / 100)); render(); }
function fit() {
  const vp = root.querySelector("#vp"); if (!vp || !S.nodes.length) return;
  const { W, H } = layout();
  setScale(Math.min(1, (vp.clientWidth - 16) / W, (vp.clientHeight - 16) / H));
}

// ---------- 올리기 ----------
let pendingParents = [];
let uploadPrompt = null; // 프롬프트 카드에서 올릴 때 그 카드 id
function pickFile(parents, promptId = null) { pendingParents = parents.filter(Boolean); uploadPrompt = promptId; fileInput.value = ""; fileInput.click(); }
fileInput.multiple = true;
fileInput.onchange = () => {
  const fs = [...(fileInput.files || [])].filter((f) => f.type.startsWith("image/"));
  const o = uploadPrompt ? "프롬프트 카드" : null;
  if (fs.length > 1) openBatch(fs, pendingParents, o || "한꺼번에", !!uploadPrompt); else if (fs[0]) openSource(fs[0], pendingParents, o || "버튼", !!uploadPrompt);
};

function bindDrop() {
  const vp = root.querySelector("#vp"); if (!vp) return;
  let target = null;
  const over = (e) => {
    const ty = [...(e.dataTransfer?.types || [])];
    if (!ty.includes("Files") && !ty.includes("text/uri-list") && !ty.includes("text/html")) return;
    e.preventDefault(); vp.classList.add("drag");
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".node");
    const t = el?.dataset.node || null;
    if (t !== target) {
      vp.querySelectorAll(".droptarget").forEach((x) => x.classList.remove("droptarget"));
      target = t; if (el) el.classList.add("droptarget");
      let m = vp.querySelector(".dropmsg"); if (!m) { m = document.createElement("div"); m.className = "dropmsg"; vp.appendChild(m); }
      m.textContent = t ? `${nodeById(t).letter}에서 이어서 놓기` : "놓으면 새 이미지로 올려요";
    }
  };
  const clear = () => { vp.classList.remove("drag"); vp.querySelector(".dropmsg")?.remove(); vp.querySelectorAll(".droptarget").forEach((x) => x.classList.remove("droptarget")); };
  vp.addEventListener("dragenter", over); vp.addEventListener("dragover", over);
  vp.addEventListener("dragleave", (e) => { if (!vp.contains(e.relatedTarget)) { clear(); target = null; } });
  vp.addEventListener("drop", (e) => {
    e.preventDefault(); clear();
    const fs = [...(e.dataTransfer?.files || [])].filter((x) => x.type.startsWith("image/"));
    const on = !!target, parents = target ? [target] : []; // 빈 곳에 놓으면 출처는 비워 둔다(필요할 때만 학생이 고름)
    uploadPrompt = null;
    target = null;
    if (!fs.length) { const hits = webImagesFrom(e.dataTransfer); return hits.length > 1 ? importWebMany(hits, parents, on) : importWeb(hits[0] || null, parents, on); }
    if (fs.length > 1) openBatch(fs, parents, "한꺼번에", on); else openSource(fs[0], parents, "끌어다 놓기", on);
  });
}

// ---------- 웹 이미지 끌어다 놓기 · 붙여넣기 ----------
// 끌어온 데이터에서 이미지 주소를 찾는다: text/uri-list → text/html의 <img>(srcset 가장 큰 것) → text/plain
// 여러 장을 함께 끌어온 경우(Vizcom은 한 번에 4장): 모든 이미지 주소를 모은다
function webImagesFrom(dt) {
  if (!dt) return [];
  const out = [], seen = new Set(), add = (u, page) => { if (!u) return; u = u.trim(); try { if (page) u = new URL(u, page).toString(); } catch { /* 그대로 */ } if (!seen.has(u)) { seen.add(u); out.push({ url: u, page }); } };
  const html = dt.getData("text/html") || "";
  let page = null;
  if (html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    page = doc.querySelector("base[href]")?.getAttribute("href") || null;
    for (const img of doc.querySelectorAll("img")) {
      const set = (img.getAttribute("srcset") || "").split(",").map((x) => x.trim().split(/\s+/)).filter((x) => x[0])
        .map(([u, w]) => ({ u, w: parseFloat(w) || 1 })).sort((a, b) => b.w - a.w);
      add(set[0]?.u || img.getAttribute("src"), page);
    }
  }
  if (!out.length) for (const l of (dt.getData("text/uri-list") || "").split(/\r?\n/)) if (l && !l.startsWith("#")) add(l, page);
  if (!out.length) { const one = webImageFrom(dt); if (one) out.push(one); }
  return out.slice(0, BATCH_MAX);
}
function webImageFrom(dt) {
  if (!dt) return null;
  const html = dt.getData("text/html") || "";
  let url = null, page = null;
  if (html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const img = doc.querySelector("img");
    if (img) {
      const set = (img.getAttribute("srcset") || "").split(",").map((x) => x.trim().split(/\s+/)).filter((x) => x[0])
        .map(([u, w]) => ({ u, w: parseFloat(w) || 1 })).sort((a, b) => b.w - a.w);
      url = set[0]?.u || img.getAttribute("src");
    }
    const a = doc.querySelector("a[href]"); if (a && !url) url = a.getAttribute("href");
    page = doc.querySelector("base[href]")?.getAttribute("href") || null;
  }
  if (!url) url = (dt.getData("text/uri-list") || "").split(/\r?\n/).find((l) => l && !l.startsWith("#")) || null;
  if (!url) { const t = (dt.getData("text/plain") || "").trim(); if (/^(https?:|data:image\/)/i.test(t)) url = t; }
  if (url && page) { try { url = new URL(url, page).toString(); } catch { /* 그대로 */ } }
  return url ? { url: url.trim(), page } : null;
}

const WEB_FAIL = "이미지에서 오른쪽 클릭 → '이미지 복사' 후, 캔버스를 한 번 누르고 ⌘V(Ctrl+V)로 붙여 넣어 주세요. 안 되면 저장해서 [이미지 올리기]로 올려 주세요.";
function webFail(why) {
  const scrim = document.createElement("div"); scrim.className = "scrim";
  scrim.innerHTML = `<div class="sheet" role="dialog" aria-label="이미지를 가져오지 못했어요"><h2>이 이미지는 바로 가져오지 못했어요</h2>
    ${why ? `<p class="mut">${esc(why)}</p>` : ""}<p>${esc(WEB_FAIL)}</p>
    <div class="row"><button class="primary" id="up">이미지 올리기</button><button class="sec" id="cancel">닫기</button></div></div>`;
  document.body.appendChild(scrim);
  scrim.querySelector("#cancel").onclick = () => scrim.remove();
  scrim.querySelector("#up").onclick = () => { scrim.remove(); pickFile([]); };
}
function dataUrlToFile(d) {
  const [head, b64] = d.split(","), mime = head.match(/data:([^;]+)/)?.[1] || "image/png";
  const bin = atob(b64), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new File([u8], "web", { type: mime });
}
async function importWeb(hit, parents, on) {
  if (!hit?.url) return webFail("끌어온 것에서 이미지를 찾지 못했어요.");
  const { url, page } = hit;
  if (/^data:image\/(png|jpe?g|webp|gif|avif)/i.test(url)) return openSource(dataUrlToFile(url), parents, "웹에서 끌어다 놓기", on, { via: "data" });
  if (!/^https?:\/\//i.test(url)) return webFail(url.startsWith("blob:") ? "이 사이트는 이미지를 브라우저 안에서만 쓰는 주소(blob)로 보여 줘서 밖으로 가져올 수 없어요." : "이미지 주소가 아니에요.");
  const wait = document.createElement("div"); wait.className = "toast"; wait.textContent = "웹 이미지를 가져오는 중…"; document.body.appendChild(wait);
  let r;
  try { r = await call("app_fetch_image", { url, ...(page ? { page } : {}) }); }
  catch (e) { wait.remove(); return webFail(e.message); }
  wait.remove();
  openSource(dataUrlToFile(r.data), parents, "웹에서 끌어다 놓기", on, { url: r.final_url || url, ...(page ? { page } : {}), via: "drop" });
}
async function importWebMany(hits, parents, on) {
  const wait = document.createElement("div"); wait.className = "toast"; document.body.appendChild(wait);
  const files = [], failed = [];
  for (const [k, h] of hits.entries()) {
    wait.textContent = `웹 이미지를 가져오는 중… ${k + 1}/${hits.length}`;
    try {
      let f;
      if (/^data:image\//i.test(h.url)) { f = dataUrlToFile(h.url); f.source = { via: "data" }; }
      else if (/^https?:\/\//i.test(h.url)) { const r = await call("app_fetch_image", { url: h.url, ...(h.page ? { page: h.page } : {}) }); f = dataUrlToFile(r.data); f.source = { url: r.final_url || h.url, ...(h.page ? { page: h.page } : {}), via: "drop" }; }
      else throw new Error("주소 아님");
      files.push(f);
    } catch { failed.push(h.url); }
  }
  wait.remove();
  if (!files.length) return webFail("끌어온 이미지를 하나도 가져오지 못했어요.");
  if (failed.length) toast(`${failed.length}장은 가져오지 못했어요. 그 이미지는 복사해서 붙여 넣어 주세요.`);
  openBatch(files, parents, "웹에서 끌어다 놓기", on);
}
// 붙여넣기: 이미지(복사한 이미지)는 그대로, 주소 글자는 웹에서 가져오기
document.addEventListener("paste", (e) => {
  if (!S?.session || mode !== "canvas" || document.querySelector(".scrim") || e.target.closest?.("input, textarea, [contenteditable]")) return;
  const parents = []; uploadPrompt = null;
  const fs = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
  if (fs.length) { e.preventDefault(); return fs.length > 1 ? openBatch(fs, parents, "붙여넣기") : openSource(fs[0], parents, "붙여넣기", false, { via: "paste" }); }
  const hit = webImageFrom(e.clipboardData);
  if (hit) { e.preventDefault(); importWeb(hit, parents, false); }
});

function shrink(file, max = 1400, q = 0.86) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onerror = () => rej(new Error("파일을 읽지 못했어요"));
    fr.onload = () => {
      const img = new Image();
      img.onerror = () => rej(new Error("이미지를 열지 못했어요"));
      img.onload = () => {
        const k = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement("canvas"); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        res(c.toDataURL("image/jpeg", q));
      };
      img.src = fr.result;
    };
    fr.readAsDataURL(file);
  });
}

async function openSource(file, preset, origin, dropOn = false, source = null) {
  const promptId = uploadPrompt; uploadPrompt = null; const pr = promptId && S.prompts?.find((x) => x.id === promptId);
  let data, thumb;
  try { data = await shrink(file); thumb = await shrink(file, 768, 0.8); } catch (e) { return toast(e.message); }
  const chosen = new Set(preset.filter((p) => sourceChoices().some((x) => x.id === p))); // 메모·묶음 위에 놓아도 칩이 눌린 상태로 보이게(F-004)
  const auto = chosen.size > 0;
  const scrim = document.createElement("div"); scrim.className = "scrim";
  scrim.innerHTML = `<div class="sheet" role="dialog" aria-label="이미지 올리기">
    <h2>새 이미지 ${esc(nextLetter())}</h2><img class="prev" src="${data}" alt="">
    ${source?.url ? `<p class="mut">가져온 곳: ${esc(hostOf(source.url))} · 이미지는 이 캔버스에 저장돼요(링크가 사라져도 남아요). 판단은 아직 하지 않은 상태로 올라가요.</p>` : ""}
    <div><p style="font-weight:700;font-size:14px">어디서 이어졌나요? <span class="mut" style="font-weight:400">여러 개 고를 수 있어요</span></p>
      ${pr ? `<p class="mut">${esc(pr.label)} 프롬프트의 결과로 올려요.${pr.based_on.length ? " 출처는 그 프롬프트의 바탕 이미지예요." : " 바탕 이미지가 없는 프롬프트예요."}</p>`
        : auto ? `<p class="mut">놓은 이미지를 출처로 골라 두었어요. 맞지 않으면 바꿔 주세요.</p>` : ""}
      <div class="srcs" style="margin-top:8px">${sourceChoices().map((n) => `<button type="button" class="src" data-src="${n.id}" aria-pressed="${chosen.has(n.id)}">
        ${n.image_url ? `<img src="${esc(n.image_url)}" alt="">` : ""}${esc(tagOf(n))}</button>`).join("") || `<span class="mut">아직 이미지가 없어요. 처음 시작으로 올라가요.</span>`}</div>
      <p class="mut" style="margin-top:6px" id="srcHint"></p></div>
    <div class="row"><button class="primary" id="ok">올리기</button><button class="sec" id="cancel">취소</button></div></div>`;
  document.body.appendChild(scrim); // root 밖에 붙여야 화면을 다시 그려도 창이 닫히지 않는다
  const preset0 = new Set(chosen);
  const tr = track("upload", { via: pr ? "prompt" : auto ? "drop_on" : source ? "web" : "plain" });
  const hint = () => (scrim.querySelector("#srcHint").textContent = chosen.size ? `출처: ${[...chosen].map((c) => nodeById(c).letter).join(" + ")}` : "아무것도 고르지 않으면 처음 시작(새 갈래)으로 올라가요.");
  hint();
  let touched = !auto;
  scrim.querySelectorAll("[data-src]").forEach((b) => (b.onclick = () => {
    const k = b.dataset.src; tr.tick();
    if (!touched) { touched = true; if (!chosen.has(k)) { chosen.clear(); chosen.add(k); } } // 미리 고른 것: 다른 것을 누르면 바꾸고, 같은 것을 누르면 확인
    else chosen.has(k) ? chosen.delete(k) : chosen.add(k);
    scrim.querySelectorAll("[data-src]").forEach((x) => x.setAttribute("aria-pressed", chosen.has(x.dataset.src))); hint();
  }));
  scrim.querySelector("#cancel").onclick = () => { scrim.remove(); tr.done("cancel"); call("app_event", { type: "upload_cancel" }).catch(() => {}); };
  scrim.querySelector("#ok").onclick = async (e) => {
    e.target.disabled = true;
    try { S = await call("app_add_node", { image: data, thumb, parents: [...chosen], origin, ...(source ? { source } : {}), ...(promptId ? { prompt_id: promptId } : {}) }); }
    catch (err) { e.target.disabled = false; return toast(err.message); }
    scrim.remove(); tr.done("ok", { count: 1, changed: !sameSet(chosen, preset0) });
    const nd = S.nodes.at(-1); sel = nd.id;
    await tellModel(`${summary()}\n학생이 ${tagOf(nd)}를 올렸습니다${nd.parents.length ? ` (출처: ${nd.parents.map((p) => nodeById(p)?.letter).join("+")})` : ""}.`);
    render();
    requestAnimationFrame(() => root.querySelector(`[data-node="${nd.id}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" }));
  };
}
// ---------- 한꺼번에 올리기 = 생성 묶음(라운드) ----------
// 출처는 묶음 단위. 미리 고른 출처를 학생이 손대지 않으면 '자동 · 확인 전'으로 저장해 학생이 고른 출처와 섞이지 않게 한다.
const BATCH_MAX = 8;
async function openBatch(files, preset, origin, dropOn = false) {
  const promptId = uploadPrompt; uploadPrompt = null; const pr = promptId && S.prompts?.find((x) => x.id === promptId);
  const scrim = document.createElement("div"); scrim.className = "scrim";
  scrim.innerHTML = `<div class="sheet"><h2>한꺼번에 올리기</h2><p class="mut" id="prep">이미지 준비 중… 0/${files.length}</p></div>`;
  document.body.appendChild(scrim);
  const list = [];
  for (const [k, f] of files.entries()) {
    try { list.push({ data: await shrink(f), thumb: await shrink(f, 768, 0.8), on: list.length < BATCH_MAX, source: f.source || null }); } catch { /* 못 읽은 파일은 뺀다 */ }
    scrim.querySelector("#prep").textContent = `이미지 준비 중… ${k + 1}/${files.length}`;
  }
  if (!list.length) { scrim.remove(); return toast("이미지를 읽지 못했어요."); }
  const chosen = new Set(preset.filter((p) => sourceChoices().some((x) => x.id === p))); // 메모·묶음 위에 놓아도 칩이 눌린 상태로 보이게(F-004)
  let touched = !!pr, gid = null, name = pr ? `${pr.label} 결과` : ""; // 프롬프트 카드의 바탕 이미지는 학생이 고른 것과 같게 본다
  const base = S.nodes.length;
  const preset0 = new Set(chosen);
  const tr = track("batch", { via: pr ? "prompt" : dropOn ? "drop_on" : files.some((f) => f.source) ? "web" : "plain" });
  const letterAt = (n) => { let s = ""; n += 1; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
  const lettersOf = (set) => [...set].map((c) => nodeById(c)?.letter).filter(Boolean).join(" + ");
  const draw = () => {
    let k = 0;
    const n = list.filter((x) => x.on).length;
    scrim.querySelector(".sheet").innerHTML = `<h2>한꺼번에 올리기 · ${(S.groups?.length ?? 0) + 1}라운드</h2>
      <p class="mut">한 번에 ${BATCH_MAX}장까지 올려요. 빼고 싶은 이미지는 눌러서 체크를 풀어요.${files.length > list.length ? ` 읽지 못한 파일 ${files.length - list.length}개는 뺐어요.` : ""}</p>
      <div class="bgrid">${list.map((it, i) => `<button type="button" class="bimg" aria-pressed="${it.on}" data-bi="${i}"><img src="${it.data}" alt=""><span>${it.on ? letterAt(base + k++) : "빠짐"}</span></button>`).join("")}</div>
      <label class="f"><span>묶음 이름 <span class="mut" style="font-weight:400">· 선택</span></span><input type="text" id="gn" maxlength="40" value="${esc(name)}"></label>
      <div><p style="font-weight:700;font-size:14px">어디서 이어졌나요? <span class="mut" style="font-weight:400">묶음 전체에 붙어요</span></p>
        <div class="srcs" style="margin-top:8px">${sourceChoices().map((s) => `<button type="button" class="src" data-src="${s.id}" aria-pressed="${chosen.has(s.id)}">${s.image_url ? `<img src="${esc(s.image_url)}" alt="">` : ""}${esc(tagOf(s))}</button>`).join("") || `<span class="mut">아직 이미지가 없어요. 처음 시작으로 올라가요.</span>`}</div>
        <p class="mut" style="margin-top:6px">${chosen.size && !touched
          ? `놓은 이미지(${lettersOf(chosen)})를 출처로 골라 두었어요. 그대로 두면 '자동 · 확인 전'으로 저장돼요. 누르면 내가 고른 출처가 돼요.`
          : chosen.size ? `출처: ${lettersOf(chosen)}` : "아무것도 고르지 않으면 처음 시작(새 갈래)으로 올라가요."}</p></div>
      <div class="row"><button class="primary" id="ok" ${n ? "" : "disabled"}>${n}장 올리기</button><button class="sec" id="cancel">취소</button></div>
      <p class="mut" id="prog" role="status"></p>`;
    scrim.querySelector("#gn").oninput = (e) => (name = e.target.value);
    scrim.querySelectorAll("[data-bi]").forEach((b) => (b.onclick = () => {
      const it = list[+b.dataset.bi];
      if (!it.on && list.filter((x) => x.on).length >= BATCH_MAX) return toast(`한 번에 ${BATCH_MAX}장까지예요.`);
      it.on = !it.on; draw();
    }));
    scrim.querySelectorAll("[data-src]").forEach((b) => (b.onclick = () => {
      const id = b.dataset.src; tr.tick();
      if (!touched && chosen.size) { if (!chosen.has(id)) { chosen.clear(); chosen.add(id); } } // 미리 고른 것: 바꾸기 또는 확인
      else chosen.has(id) ? chosen.delete(id) : chosen.add(id);
      touched = true; draw();
    }));
    scrim.querySelector("#cancel").onclick = () => { scrim.remove(); tr.done("cancel"); call("app_event", { type: "upload_cancel" }).catch(() => {}); };
    scrim.querySelector("#ok").onclick = () => upload(list.filter((x) => x.on));
  };
  const upload = async (todo) => {
    const ok = scrim.querySelector("#ok"), prog = scrim.querySelector("#prog");
    if (ok) ok.disabled = true;
    try {
      if (!gid) { const r = await call("app_add_group", { name, parents: [...chosen], parents_auto: !touched }); gid = r.created_group; S = r; }
    } catch (e) { if (ok) ok.disabled = false; return toast(e.message); }
    const failed = [];
    for (const [k, it] of todo.entries()) {
      prog.textContent = `올리는 중… ${k + 1}/${todo.length}`;
      try { S = await call("app_add_node", { image: it.data, thumb: it.thumb, parents: [], origin, group_id: gid, ...(it.source ? { source: it.source } : {}), ...(promptId ? { prompt_id: promptId } : {}) }); }
      catch { failed.push(it); }
    }
    if (failed.length) {
      prog.innerHTML = `${failed.length}장을 올리지 못했어요. <button class="sec mini" id="retry">다시 시도</button> <button class="ghost" id="skip">그만두기</button>`;
      prog.querySelector("#retry").onclick = () => upload(failed);
      prog.querySelector("#skip").onclick = finish;
      return;
    }
    finish();
  };
  const finish = async () => {
    scrim.remove();
    const g = groupItems().find((x) => x.id === gid);
    tr.done(g ? "ok" : "cancel", { count: g?.members.length ?? 0, changed: !sameSet(chosen, preset0) });
    if (g) await tellModel(`${summary()}\n학생이 ${g.letter}로 이미지 ${g.members.length}장(${g.members.map((m) => nodeById(m)?.letter).join(", ")})을 한꺼번에 올렸습니다.`);
    render();
  };
  draw();
}

// 이미지 한 장의 출처 고치기(F-004). 묶음 안 이미지는 '묶음 출처 따르기'로 되돌릴 수 있다.
function openNodeSource(nd) {
  const grp = groupItems().find((g) => g.members.includes(nd.id));
  const before = new Set(nd.parents), chosen = new Set(nd.parents);
  let q = "";
  const tr = track("source_fix", { via: grp ? "node_in_group" : "node", node_id: nd.id });
  const choices = () => sourceChoices(new Set([nd.id, ...(grp ? [grp.id] : [])])).slice().reverse(); // 최근 것부터
  const scrim = document.createElement("div"); scrim.className = "scrim";
  const draw = () => {
    const list = choices(), shown = q ? list.filter((x) => (tagOf(x) + " " + (x.name ?? "")).toLowerCase().includes(q.toLowerCase())) : list;
    scrim.innerHTML = `<div class="sheet" role="dialog" aria-label="${esc(nd.letter)} 출처"><h2>${esc(tagOf(nd))}는 어디서 이어졌나요?</h2>
      ${grp ? `<p class="mut">${esc(grp.letter)} 묶음의 출처는 ${grp.parents.length ? grp.parents.map((p) => esc(tagOf(itemById(p) || { letter: "?" }))).join(" + ") : "처음 시작"}이에요. 이 이미지만 다르면 아래에서 고르세요. 아무것도 고르지 않으면 묶음 출처를 따라요.</p>` : `<p class="mut">아무것도 고르지 않으면 처음 시작(새 갈래)이에요.</p>`}
      ${list.length > 12 ? `<input type="search" id="sq" placeholder="알파벳·이름으로 찾기" value="${esc(q)}" style="width:100%;margin:6px 0">` : ""}
      <div class="srcs" style="margin-top:8px">${shown.map((x) => `<button type="button" class="src" data-src="${x.id}" aria-pressed="${chosen.has(x.id)}">${x.image_url ? `<img src="${esc(x.image_url)}" alt="">` : ""}${esc(tagOf(x))}</button>`).join("") || `<span class="mut">찾는 이미지가 없어요.</span>`}</div>
      <p class="mut" style="margin-top:6px">${chosen.size ? `고른 출처: ${[...chosen].map((c) => esc(itemById(c)?.letter ?? "?")).join(" + ")}` : grp ? "묶음 출처를 따라요" : "처음 시작"}</p>
      <div class="row"><button class="primary" id="ok">확인</button><button class="sec" id="cancel">닫기</button></div></div>`;
    const sq = scrim.querySelector("#sq");
    if (sq) { sq.oninput = (e) => { q = e.target.value; const pos = e.target.selectionStart; draw(); const n = scrim.querySelector("#sq"); n.focus(); n.setSelectionRange(pos, pos); }; }
    scrim.querySelectorAll("[data-src]").forEach((b) => (b.onclick = () => { const id = b.dataset.src; tr.tick(); chosen.has(id) ? chosen.delete(id) : chosen.add(id); draw(); }));
    scrim.querySelector("#cancel").onclick = () => { scrim.remove(); tr.done("closed"); };
    scrim.querySelector("#ok").onclick = async () => {
      try { S = await call("app_set_node_parents", { node_id: nd.id, parents: [...chosen] }); } catch (e) { return toast(e.message); }
      scrim.remove(); tr.done("saved", { changed: !sameSet(chosen, before) });
      const ps = [...chosen].map((c) => itemById(c)?.letter).filter(Boolean).join("+");
      await tellModel(`${summary()}\n학생이 ${tagOf(nd)}의 출처를 ${ps ? `${ps}(으)로` : grp ? "묶음 출처를 따르도록" : "처음 시작으로"} 고쳤습니다.`); render();
    };
  };
  document.body.appendChild(scrim); draw();
}

function openGroup(g) {
  if (!g) return;
  const members = new Set(g.members), chosen = new Set(g.parents), parents0 = new Set(g.parents);
  let name = g.name ?? "";
  const tr = track("source_fix", { via: g.parents_auto ? "auto" : "student" });
  const scrim = document.createElement("div"); scrim.className = "scrim";
  const draw = () => {
    scrim.innerHTML = `<div class="sheet" role="dialog" aria-label="${esc(g.letter)}"><h2>${esc(g.letter)}</h2>
      <label class="f"><span>묶음 이름 <span class="mut" style="font-weight:400">· 선택</span></span><input type="text" id="gn" maxlength="40" value="${esc(name)}"></label>
      <div><p style="font-weight:700;font-size:14px">어디서 이어졌나요?</p>
        ${g.parents_auto ? `<p class="mut">지금 출처는 화면이 미리 고른 것이에요(자동 · 확인 전). 맞으면 그대로, 아니면 고쳐서 확인을 눌러 주세요.</p>` : ""}
        <div class="srcs" style="margin-top:8px">${sourceChoices(new Set([g.id, ...members])).map((s) => `<button type="button" class="src" data-src="${s.id}" aria-pressed="${chosen.has(s.id)}">${s.image_url ? `<img src="${esc(s.image_url)}" alt="">` : ""}${esc(tagOf(s))}</button>`).join("")}</div></div>
      <div class="row"><button class="primary" id="ok">확인</button><button class="sec" id="cancel">닫기</button></div></div>`;
    scrim.querySelector("#gn").oninput = (e) => (name = e.target.value);
    scrim.querySelectorAll("[data-src]").forEach((b) => (b.onclick = () => { const id = b.dataset.src; tr.tick(); chosen.has(id) ? chosen.delete(id) : chosen.add(id); draw(); }));
    scrim.querySelector("#cancel").onclick = () => { scrim.remove(); tr.done("closed"); };
    scrim.querySelector("#ok").onclick = async () => {
      try { S = await call("app_set_group", { group_id: g.id, parents: [...chosen], name }); } catch (e) { return toast(e.message); }
      scrim.remove(); tr.done("saved", { changed: !sameSet(chosen, parents0) }); await tellModel(`${summary()}\n학생이 ${g.letter}의 출처를 확인했습니다.`); render();
    };
  };
  document.body.appendChild(scrim); draw();
}

const nextLetter = () => { let n = S.nodes.length, s = ""; n += 1; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };

// ---------- 기준 ----------
function openCriterion(proposal, words, fromCluster, saidRank) {
  // fromCluster: 학생이 '이 이름을 기준으로' 누른 묶음 이름. 비어 있는 다음 순위를 미리 고른다. saidRank: 학생이 말한 순위(U5)
  let change = null, rank = proposal?.rank ?? saidRank ?? (fromCluster != null ? ([1, 2, 3].find((r) => !curCrit().some((c) => (c.rank ?? 1) === r)) ?? 3) : 1);
  const textFor = (r) => proposal?.text ?? (fromCluster != null ? fromCluster : curCrit().find((c) => (c.rank ?? 1) === r)?.text ?? "");
  const scrim = document.createElement("div"); scrim.className = "scrim";
  scrim.innerHTML = `<div class="sheet" role="dialog" aria-label="기준 변화 기록">
    <h2>판단 기준 기록</h2>
    <ol class="tl">${S.criteria.filter((c) => c.status !== "proposed" && c.status !== "superseded").map((c) =>
      `<li><span class="tg">${c.rank ?? 1}순위 · ${esc(c.status === "dismissed" ? "넘긴 제안" : c.change_type)}</span><span class="mut">${esc(c.created_at.slice(5, 16).replace("T", " "))}</span><p>${esc(c.text)}</p></li>`).join("")}</ol>
    ${proposal ? "" : `<div><p style="font-weight:700;font-size:14px;margin-bottom:6px">어느 기준인가요?</p>
      <div class="chips" role="group" aria-label="기준 순위">${[1, 2, 3].map((r) => `<button type="button" aria-pressed="${r === rank}" data-rk="${r}">${r}순위${curCrit().some((c) => (c.rank ?? 1) === r) ? "" : " (새로)"}</button>`).join("")}</div></div>`}
    ${words ? `<p class="note">대화에서 내가 한 말: "${esc(words)}"</p>` : ""}
    ${fromCluster != null ? `<p class="note">내가 지은 묶음 이름에서 가져왔어요. 기준 문장으로 다듬어 적어 주세요.</p>` : ""}
    ${proposal ? `<p class="note">정리 제안(AI 작성, 확인 전): ${esc(proposal.text)}<br>그대로 쓰거나 내 말로 고쳐서 기록하세요.</p>` : ""}
    <div><p style="font-weight:700;font-size:14px;margin-bottom:6px">어떤 변화인가요?</p>
      <div class="chips" role="group" aria-label="변화 종류">${CHANGES.map((c) => `<button type="button" aria-pressed="false" data-ch="${c}">${c}</button>`).join("")}</div></div>
    <label class="f"><span id="ctl">지금의 ${rank}순위 기준</span><textarea id="ct" rows="3">${esc(textFor(rank))}</textarea></label>
    <details id="cdet"><summary style="font-size:14px;font-weight:700;cursor:pointer">디자인 콘셉트도 바뀌었나요?</summary>
      <label class="f" style="margin-top:8px">지금의 디자인 콘셉트<textarea id="cc" rows="3">${esc(S.concept ?? S.session.intent ?? "")}</textarea></label></details>
    <p class="mut">이전 기준과 콘셉트는 지워지지 않고 기록에 남아요. 기준만, 콘셉트만 기록해도 돼요.</p>
    <div class="row"><button class="primary" id="ok" disabled>기록</button><button class="sec" id="cancel">닫기</button></div></div>`;
  document.body.appendChild(scrim); // root 밖에 붙여야 화면을 다시 그려도 창이 닫히지 않는다
  const ok = scrim.querySelector("#ok"), ct = scrim.querySelector("#ct"), cc = scrim.querySelector("#cc");
  const tr = track("criterion", { via: proposal ? "proposal" : fromCluster != null ? "cluster" : words ? "ai" : "student" });
  [ct, cc].forEach((el) => el.addEventListener("input", () => tr.tick(), { once: true }));
  const concept0 = cc.value.trim(), conceptChanged = () => cc.value.trim() && cc.value.trim() !== concept0;
  const upd = () => (ok.disabled = !((change && ct.value.trim()) || conceptChanged()));
  cc.oninput = upd;
  scrim.querySelectorAll("[data-ch]").forEach((b) => (b.onclick = () => {
    change = b.dataset.ch; scrim.querySelectorAll("[data-ch]").forEach((x) => x.setAttribute("aria-pressed", x === b)); upd();
  }));
  ct.oninput = upd;
  scrim.querySelectorAll("[data-rk]").forEach((b) => (b.onclick = () => {
    rank = +b.dataset.rk; scrim.querySelectorAll("[data-rk]").forEach((x) => x.setAttribute("aria-pressed", x === b));
    scrim.querySelector("#ctl").textContent = `지금의 ${rank}순위 기준`; ct.value = textFor(rank); upd();
  }));
  scrim.querySelector("#cancel").onclick = () => { scrim.remove(); tr.done("closed"); };
  ok.onclick = async () => {
    ok.disabled = true;
    const done = [];
    try {
      if (conceptChanged()) { S = await call("app_save_concept", { text: cc.value }); done.push("디자인 콘셉트를 고쳤습니다"); }
      if (change && ct.value.trim()) { S = await call("app_save_criterion", { change_type: change, text: ct.value, rank, proposal_id: proposal?.id }); done.push(`${rank}순위 기준 변화를 '${change}'(으)로 기록했습니다`); }
    } catch (e) { ok.disabled = false; return toast(e.message); }
    scrim.remove(); tr.done("saved", { count: done.length, changed: conceptChanged() });
    await tellModel(`${summary()}\n학생이 ${done.join(", ")}.`);
    toast(done.length > 1 ? "콘셉트와 기준을 기록했어요" : conceptChanged() ? "콘셉트를 기록했어요" : "기준을 기록했어요"); render();
  };
}

// ---------- 시작 ----------
async function refresh() {
  if (demo || !app || !S?.session || mode === "start" || root.querySelector(".panel textarea:focus") || document.visibilityState !== "visible" || document.querySelector(".scrim")) return;
  try { const n = await call("app_get_state"); const sig = (x) => JSON.stringify([x.proposal?.id, x.nodes.length, x.focus_node_id, (x.ideas || []).map((i) => i.status)]);
    const changed = sig(S) !== sig(n); S = n; if (changed && mode !== "wrap") render(); } catch {}
}

if (demo) {
  if (params.get("broken")) setTimeout(() => markBroken("demo"), 50);
  S = DEMO(); q6 = params.get("q6") || "";
  if (params.get("mode") === "start") S.session = null;
  if (params.get("mode") === "new") mode = "start";
  if (params.get("mode") === "criterion") setTimeout(() => openCriterion(null, params.get("words") || "광원이 보이는 게 문제가 아니라 책상 전체가 고르게 밝은 게 더 중요한 것 같아"));
  if (params.get("sel")) sel = items().find((n) => n.letter === params.get("sel"))?.id ?? null;
  if (params.get("mode") === "judge") { sel = "n1"; judgeCtx = { target: "n1", why: "되돌아감", words: "아까 A가 오히려 나았던 것 같아" }; }
  if (params.get("mode") === "wrap") mode = "wrap";
  render();
  if (dwellOn) dwInit();
} else {
  app = new App({ name: "판단 기록", version: "0.2.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
  let gotResult = false, restored = false;
  app.ontoolresult = async (p) => {
    const sc = p?.structuredContent; if (!sc || !sc.mode) return;
    gotResult = true;
    // AI 쪽 결과에는 모드만 담고(사용량 절약), 전체 상태는 화면이 따로 받아 온다
    try { S = await call("app_get_state"); } catch { return; }
    mode = sc.mode === "start" ? "start" : sc.mode === "wrap" ? "wrap" : "canvas";
    // 호스트가 예전 기준 창·판단 창 결과를 다시 보내 화면을 띄우면, 그 뒤에 학생이 캔버스에서 한 일이 있을 때는 창을 다시 열지 않는다(F-004)
    const stale = sc.issued_at && S?.last_act_at && S.last_act_at > sc.issued_at;
    // 새로고침하면 호스트가 처음 결과(시작 화면)를 다시 보낸다. 그 뒤에 이미 시작한 탐색이 있으면 캔버스를 연다(U1).
    if (mode === "start" && S?.session && sc.issued_at && S.session.created_at > sc.issued_at) mode = "canvas";
    if (!restored) { restored = true; restoreView(); }
    if (sc.mode === "judge" && sc.target && !stale) { sel = sc.target; judgeCtx = { target: sc.target, why: sc.why, words: sc.student_words }; judgeReq = track("judge_request", { node_id: sc.target }); selSince = { id: sel, t: performance.now() }; }
    render();
    if (sc.mode === "criterion" && !stale) openCriterion(null, sc.student_words, undefined, sc.rank);
  };
  app.onhostcontextchanged = (ctx) => { if (ctx?.theme) applyTheme(ctx.theme); if (ctx?.displayMode) hostMode = ctx.displayMode; if (ctx?.availableDisplayModes) avail = ctx.availableDisplayModes; if (S) render(); };
  app.connect().then(async () => {
    const ctx = app.getHostContext?.(); applyTheme(ctx?.theme); hostMode = ctx?.displayMode || hostMode; avail = ctx?.availableDisplayModes || [];
    try { const cfg = await call("app_config"); q6 = cfg.q6 || ""; dwellOn = !!cfg.dwell; } catch {}
    if (dwellOn) dwInit();
    if (!S && !gotResult) { try { S = await call("app_get_state"); if (!gotResult) { mode = "canvas"; restored = true; restoreView(); render(); } } catch { root.innerHTML = `<p class="mut" style="padding:16px">불러오는 중…</p>`; } }
    setInterval(refresh, 10000);
  }).catch((e) => { root.innerHTML = `<p class="note" style="margin:16px">화면을 연결하지 못했어요: ${esc(e.message)}</p>`; });
}

// ---------- 데모 ----------
function svgImg(label, a, b) {
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="220"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="320" height="220" fill="url(#g)"/><text x="16" y="200" font-family="sans-serif" font-size="18" fill="#fff">${label}</text></svg>`);
}
function DEMO() {
  const t = "2026-11-23T05:";
  return {
    session: { intent: "밤늦게 오래 작업하는 사람이 눈이 편한 상태로 집중할 수 있는 책상 조명" },
    current_criterion: { text: "눈부시지 않을 것", rank: 1 },
    current_criteria: [{ text: "눈부시지 않을 것", rank: 1 }, { text: "책상 위가 고르게 밝을 것", rank: 2 }],
    criteria: [{ id: "c1", rank: 1, change_type: "처음", status: "confirmed", text: "눈부시지 않을 것", basis: "눈이 편한 상태로", created_at: t + "00:00" },
      { id: "c2", rank: 2, change_type: "처음", status: "confirmed", text: "책상 위가 고르게 밝을 것", created_at: t + "00:00" }],
    proposal: { id: "p1", text: "광원이 직접 보이지 않을 것", status: "proposed" },
    focus_node_id: "n3",
    positions: {},
    prompts: [{ id: "p1", num: 1, label: "P1", text: "desk lamp, deep shade, arched frame, frosted glass, soft warm glow", based_on: ["n1"], results: [] }],
    utterances: [
      { id: "u1", num: 1, words: "D는 빼자", target: "image", kind: "제외", node_id: "n4", element: null, status: "proposed", created_at: t + "22" },
      { id: "u2", num: 2, words: "B의 패널 테두리는 별로야", target: "element", kind: "제외", node_id: "n2", element: "패널 테두리", status: "recorded", created_at: t + "23" },
      { id: "u3", num: 3, words: "앞으로 금속 소재는 쓰지 말자", target: "criterion", kind: "기준 변경", node_id: null, element: null, status: "recorded", created_at: t + "24" },
    ],
    clusters: [{ id: "c1", num: 1, name: "무게감 있는 것", label: "무게감 있는 것", members: ["n2", "n5"], created_at: t + "21" }],
    groups: [{ id: "g1", num: 1, kind: "round", name: null, label: "1라운드", parents: ["n3"], parents_auto: true, created_at: t + "18", members: ["n4", "n5", "n6"] }],
    ideas: [
      { id: "s1", num: 1, label: "정리1", kind: "summary", about: null, text_relayed: "벽 반사는 광원이 안 보이지만, 벽 색에 따라 밝기가 크게 달라진다", text_final: null, related: ["n3"], status: "proposed", created_at: t + "16" },
      { id: "i1", num: 1, label: "메모1", text_relayed: "빛이 벽을 타고 내려오면 책상 전체가 은은해질 것 같아", text_final: null, related: ["n3"], status: "proposed", created_at: t + "14" },
      { id: "i2", num: 2, label: "메모2", text_relayed: "갓 안쪽을 천으로 감싸면?", text_final: "갓 안쪽을 천으로 감싸 빛을 한 번 거르기", related: ["n2"], status: "kept", created_at: t + "08" },
    ],
    nodes: [
      { id: "n1", letter: "A", name: "깊은 갓", parents: [], origin: "버튼", image_url: svgImg("A 깊은 갓", "#3a3a3a", "#9a9a9a"), created_at: t + "05", judgment: { label: "빼요", reason: "답답해 보임", created_at: t + "20" }, history: [{ label: "빼요", reason: "답답해 보임", created_at: t + "20" }] },
      { id: "n2", letter: "B", name: "확산 패널", parents: [], origin: "버튼", image_url: svgImg("B 확산 패널", "#555", "#ccc"), created_at: t + "06", judgment: { label: "더 탐색할래요", reason: null, created_at: t + "21" }, history: [{ label: "더 탐색할래요", reason: null, created_at: t + "21" }] },
      { id: "n3", letter: "C", name: "벽 반사", parents: ["n1", "n2"], origin: "끌어다 놓기", image_url: svgImg("C 벽 반사", "#222", "#777"), created_at: t + "12", judgment: null, history: [] },
      ...["D", "E", "F"].map((l, k) => ({ id: "n" + (4 + k), letter: l, name: null, parents: [], group_id: "g1", origin: "한꺼번에", image_url: svgImg(l, "#333", ["#888", "#aaa", "#666"][k]), created_at: t + "18", judgment: k === 1 ? { label: "아직 모르겠어요", reason: null, created_at: t + "20" } : null, history: [] })),
    ],
  };
}
function demoCall(name, a) {
  const T = new Date().toISOString();
  if (name === "app_save_session") { S = DEMO(); S.focus_node_id = null; S.nodes = []; S.ideas = []; S.proposal = null; S.session = { intent: a.intent };
    S.criteria = a.criteria.map((c, k) => ({ id: "c" + k, rank: c.rank, change_type: "처음", status: "confirmed", text: c.text, basis: c.basis, created_at: T }));
    S.current_criteria = S.criteria.map((c) => ({ text: c.text, rank: c.rank })); S.current_criterion = S.current_criteria[0]; }
  if (name === "app_fetch_image") {
    if (/fail|blocked|127\.0\.0\.1/.test(a.url)) throw new Error("내부망이나 예약된 주소는 가져올 수 없어요");
    const c = document.createElement("canvas"); c.width = 320; c.height = 240; const g = c.getContext("2d");
    g.fillStyle = "#2a6"; g.fillRect(0, 0, 320, 240); g.fillStyle = "#fff"; g.font = "24px sans-serif"; g.fillText("웹 이미지", 100, 128);
    return { data: c.toDataURL("image/png"), mime: "image/png", final_url: a.url };
  }
  if (name === "app_set_node_name") { const n = S.nodes.find((x) => x.id === a.node_id); n.name = a.name.trim() || null; return S; }
  if (name === "app_add_node") { const id = "n" + (S.nodes.length + 1); S.nodes.push({ id, letter: nextLetter(), name: a.name || null, parents: a.group_id ? [] : a.parents, group_id: a.group_id ?? null, origin: a.origin, image_url: a.image, source: a.source ? { ...a.source, host: hostOf(a.source.url || "") } : null, created_at: T, judgment: null, history: [] }); if (a.group_id) S.groups.find((g) => g.id === a.group_id).members.push(id); S.focus_node_id = id; }
  if (name === "app_update_judgment") { for (const n of S.nodes) for (const h of n.history) if (h.id === a.judgment_id) { if (a.reason !== undefined) h.reason = a.reason.trim() || null; if (a.criterion_ref !== undefined) h.criterion_ref = a.criterion_ref || null; } return S; }
  if (name === "app_undo_judgment") { for (const n of S.nodes) { const k = n.history.findIndex((h) => h.id === a.judgment_id); if (k >= 0) { n.history.splice(k, 1); n.judgment = n.history.at(-1) || null; } } for (const u of S.utterances || []) if (u.node_judgment_id === a.judgment_id) { u.status = "proposed"; u.confirmed_label = null; u.node_judgment_id = null; } return S; }
  if (name === "app_set_judgment") { const n = nodeById(a.node_id), j = { id: "j" + Math.random().toString(36).slice(2), label: a.label, reason: a.reason?.trim() || null, criterion_ref: a.criterion_ref ?? null, created_at: T }; n.judgment = j; n.history.push(j);
    if (a.utterance_id) for (const u of S.utterances || []) if (u.node_id === a.node_id && u.status === "proposed") { u.status = "confirmed"; u.confirmed_label = a.label; u.node_judgment_id = j.id; } }
  if (name === "app_dismiss_utterance") { const u = S.utterances.find((x) => x.id === a.utterance_id); u.status = "not_image"; }
  if (name === "app_save_criterion") {
    if (a.proposal_id) S.proposal = null;
    if (!a.dismiss) { const r = a.rank ?? 1; S.criteria.push({ id: "c" + T, rank: r, change_type: a.change_type, status: "confirmed", text: a.text, created_at: T });
      S.current_criteria = [...S.current_criteria.filter((c) => c.rank !== r), { text: a.text, rank: r }].sort((x, y) => x.rank - y.rank); S.current_criterion = S.current_criteria.find((c) => c.rank === 1); }
  }
  if (name === "app_resolve_idea") { const i = S.ideas.find((x) => x.id === a.idea_id); i.status = a.keep ? "kept" : "dismissed"; i.text_final = a.keep ? (a.text?.trim() || i.text_relayed) : null; if (a.related) i.related = a.related; i.about = a.concept ? "concept" : null; }
  if (name === "app_add_group") { const id = "g" + (S.groups.length + 1); S.groups.push({ id, num: S.groups.length + 1, kind: "round", name: a.name || null, label: a.name || `${S.groups.length + 1}라운드`, parents: a.parents, parents_auto: a.parents_auto && a.parents.length > 0, created_at: T, members: [] }); return { ...S, created_group: id }; }
  if (name === "app_set_node_parents") { const n = S.nodes.find((x) => x.id === a.node_id); n.parents = a.parents; }
  if (name === "app_set_group") { const g = S.groups.find((x) => x.id === a.group_id); g.parents = a.parents; g.parents_auto = false; g.name = a.name || null; g.label = g.name || `${g.num}라운드`; }
  if (name === "app_add_cluster") { const id = "c" + (S.clusters.length + 1); S.clusters.push({ id, num: S.clusters.length + 1, name: a.name || null, label: a.name || `묶음 ${S.clusters.length + 1}`, members: a.members, created_at: T }); return { ...S, created_cluster: id }; }
  if (name === "app_update_cluster") { const c = S.clusters.find((x) => x.id === a.cluster_id);
    if (a.delete) S.clusters = S.clusters.filter((x) => x !== c);
    else { if (a.name !== undefined) { c.name = a.name || null; c.label = c.name || `묶음 ${c.num}`; } c.members = [...new Set([...c.members, ...(a.add || [])])].filter((m) => !(a.remove || []).includes(m)); } }
  if (name === "app_save_concept") { S.concepts = [...(S.concepts || []), { text: a.text, created_at: T }]; S.concept = a.text; }
  if (name === "app_set_position") S.positions[a.item_id] = { x: a.x, y: a.y };
  if (name === "app_reset_positions") S.positions = {};
  if (name === "app_event" && a.type === "focus") S.focus_node_id = a.node_id;
  if (name === "app_event" && a.type === "dwell") (window.__dwell ||= []).push(...a.segs); // 데모 확인용
  if (name === "app_config") return { q6 };
  return S;
}
