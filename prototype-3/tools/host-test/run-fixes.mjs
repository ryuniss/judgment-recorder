import { Client } from "/home/claude/judgment-recorder/prototype-3/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "/home/claude/judgment-recorder/prototype-3/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import fs from "node:fs"; import pw from "/opt/npm-tools/node_modules/playwright/index.js";
const code = fs.readFileSync("code2", "utf8").trim(); const out = [];
const ok = (name, cond, extra = "") => { out.push(`${cond ? "PASS" : "FAIL"} ${name} ${extra}`); };
const c = new Client({ name: "t", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:8799/mcp/${code}`)));
const t = (n, a = {}) => c.callTool({ name: n, arguments: a }); const st = async () => (await t("app_get_state")).structuredContent;
// U1: 시작 화면 결과가 먼저 나오고, 그 뒤에 탐색 저장
const trStart = await t("open_canvas", {});
await new Promise((r) => setTimeout(r, 20));
await t("app_save_session", { intent: "책상 조명", criteria: [{ rank: 1, text: "눈부시지 않을 것" }, { rank: 2, text: "책상 위가 고르게 밝을 것" }] });
const img = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkYGD4z8DAwMDEwMDAAAAMAAH/lBkR0wAAAABJRU5ErkJggg==";
for (let i = 0; i < 3; i++) await t("app_add_node", { image: img, parents: [], origin: "버튼" });
// F-SUM
await t("note_summary", { text: "정리 하나" }); await t("note_summary", { text: "정리 둘" });
let s = await st(); ok("F-SUM 연결 없는 정리는 새 카드", s.ideas.filter((i) => i.kind === "summary").length === 2);
// F-PROP
await t("propose_criterion", { text: "광원이 안 보일 것", basis: "a", rank: 1 }); await t("propose_criterion", { text: "손에 잡히는 크기", basis: "b", rank: 3 });
s = await st(); ok("F-PROP 제안이 서로 대체되지 않음", s.proposals.length === 2, `(${s.proposals.length})`);
const uri = (await c.listTools()).tools.find((x) => x.name === "open_canvas")._meta.ui.resourceUri;
const html = (await c.readResource({ uri })).contents[0].text;
const b = await pw.chromium.launch(); const p = await b.newPage({ viewport: { width: 1300, height: 900 } });
p.on("pageerror", (e) => out.push("PAGEERR " + e.message));
await p.exposeFunction("__callTool", async (x) => JSON.stringify(await c.callTool(JSON.parse(x))));
await p.exposeFunction("__log", () => {});
await p.setContent(`<html><body style="margin:0"><script>${fs.readFileSync("host.bundle.js", "utf8")}</script></body></html>`);
await p.evaluate(([h, r]) => window.startHost(h, r), [html, trStart]); await p.waitForTimeout(2500);
const f = p.frames()[1];
ok("U1 새로고침 뒤 캔버스", !(await f.locator("body").innerText()).includes("저장하고 캔버스 열기") && (await f.locator(".node").count()) >= 3);

ok("F-PROP 제안 표시 (1/2)", /1\/2/.test(await f.locator(".prop").innerText().catch(() => "")));
// F-FOCUS: 캔버스에서 B 판단
const nodes = f.locator("[data-node]"); await nodes.nth(1).click(); await p.waitForTimeout(300);
await f.click('[data-label="더 탐색할래요"]'); await p.waitForTimeout(800);
s = await st(); ok("F-FOCUS 캔버스 판단이 초점을 옮김", s.focus_node_id === s.nodes[1].id);
const gs = (await t("get_canvas_state")).content[0].text; ok("F-FOCUS AI가 읽는 초점", /지금 이야기 중인 이미지: B/.test(gs));
// U3 + U2: 이유 입력 → 자동 저장 → 칩 눌러도 이유 유지
await f.fill("#reason", "곡선이 부드러워서"); await f.locator("#reason").dispatchEvent("input"); await p.waitForTimeout(1500);
ok("U3 이유 자동 저장 표시", (await f.locator("#rsave").innerText()) === "저장됨");
await f.fill("#reason", "곡선이 부드러워서 좋음"); await f.locator("#reason").dispatchEvent("input");
await f.click('[data-cref="1"]'); await p.waitForTimeout(1200);
s = await st(); const j = s.nodes[1].judgment;
ok("U2 칩을 눌러도 이유 유지", j.reason === "곡선이 부드러워서 좋음" && j.criterion_ref === "1", JSON.stringify([j.reason, j.criterion_ref]));
ok("U2 이유 칸이 화면에 남음", (await f.inputValue("#reason")) === "곡선이 부드러워서 좋음");
// U5: 2순위
await p.evaluate(async () => {}); const r5 = await t("open_criterion", { student_words: "2순위 기준을 바꾸고 싶어요", rank: 2 });
ok("U5 open_criterion이 순위를 전달", r5.structuredContent.rank === 2);
// 대화 판단 보완: 보류·나중에 참고·비교
let r = await t("note_judgment", { student_words: "B의 곡선은 이번엔 안 가져갈래요", target: "element", kind: "보류", letter: "B", element: "곡선" });
ok("보류 유형 기록", !r.isError);
r = await t("note_judgment", { student_words: "C의 틈은 나중에 참고할래요", target: "element", kind: "나중에 참고", letter: "C", element: "틈" }); ok("나중에 참고 유형 기록", !r.isError);
r = await t("note_judgment", { student_words: "A랑 C는 거의 같아서 하나만 볼게요", target: "comparison", kind: "제외", letters: ["A", "C"] }); ok("비교 판단 여러 이미지 연결", !r.isError);
r = await t("note_judgment", { student_words: "A만", target: "comparison", kind: "제외", letters: ["A"] }); ok("비교는 두 장 이상 필요", r.isError);
s = await st(); const cmp = s.utterances.find((u) => u.target === "comparison"); ok("비교 판단 node_ids", cmp?.node_ids?.length === 2);
const gs2 = (await t("get_canvas_state")).content[0].text; ok("AI 요약에 비교 대상 표시", /\(A·C\)/.test(gs2));
await p.evaluate(() => {}); await f.locator(".node:not(.idea)").nth(2).click(); await p.waitForTimeout(400);
await new Promise((x) => setTimeout(x, 11000)); // 10초 갱신
await f.locator(".node:not(.idea)").nth(2).click().catch(() => {}); await p.waitForTimeout(400);
const ptxt = await f.locator(".panel").innerText(); ok("C 패널에 비교·나중에 참고 표시", /비교 \(A·C\)/.test(ptxt) && /나중에 참고/.test(ptxt));
await b.close(); console.log(out.join("\n")); process.exit(0);
