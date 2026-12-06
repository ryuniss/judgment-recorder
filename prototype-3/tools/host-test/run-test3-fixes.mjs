import { Client } from "/home/claude/judgment-recorder/prototype-3/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "/home/claude/judgment-recorder/prototype-3/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import fs from "node:fs"; import pw from "/home/claude/.npm-global/lib/node_modules/playwright/index.js";
const code = fs.readFileSync("code", "utf8").trim(); const out = []; const ok = (n, c, x = "") => out.push(`${c ? "PASS" : "FAIL"} ${n} ${x}`);
const c = new Client({ name: "t", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:8799/mcp/${code}`)));
const t = (n, a = {}) => c.callTool({ name: n, arguments: a });
await t("app_save_session", { intent: "조명", criteria: [{ rank: 1, text: "눈부시지 않을 것" }] });
const img = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkYGD4z8DAwMDEwMDAAAAMAAH/lBkR0wAAAABJRU5ErkJggg==";
for (let i = 0; i < 2; i++) await t("app_add_node", { image: img, parents: [], origin: "버튼" });
const g = (await t("app_add_group", { name: "R1", parents: [], parents_auto: false })).structuredContent.created_group;
for (let i = 0; i < 3; i++) await t("app_add_node", { image: img, parents: [], origin: "한꺼번에", group_id: g });
const memo = (await t("note_idea", { student_words: "갓을 천으로 감싸기", related: ["A"] }));
let st = (await t("app_get_state")).structuredContent; const idea = st.ideas.at(-1);
await t("app_resolve_idea", { idea_id: idea.id, keep: true });
const uri = (await c.listTools()).tools.find((x) => x.name === "open_canvas")._meta.ui.resourceUri;
ok("화면 주소 v23", uri.includes("v23"), uri);
const html = (await c.readResource({ uri })).contents[0].text;
// 예전 기준 창 결과를 먼저 받아 둔다
const critOld = await t("open_criterion", { student_words: "기준 바꿀래" });
await new Promise((r) => setTimeout(r, 30));
const b = await pw.chromium.launch();
async function host(tr) {
  const p = await b.newPage({ viewport: { width: 1300, height: 900 } });
  p.on("pageerror", (e) => out.push("PAGEERR " + e.message));
  await p.exposeFunction("__callTool", async (x) => JSON.stringify(await c.callTool(JSON.parse(x)))); await p.exposeFunction("__log", () => {});
  await p.setContent(`<html><body style="margin:0"><script>${fs.readFileSync("host.bundle.js", "utf8")}</script></body></html>`);
  await p.evaluate(([h, r]) => window.startHost(h, r), [html, tr]); await p.waitForTimeout(2500);
  return [p, p.frames()[1]];
}
// 1) 처음 띄우면 기준 창이 열린다(새 요청)
let [p, f] = await host(critOld);
ok("새 기준 창 요청은 열림", await f.locator(".scrim").count() === 1);
await f.locator(".scrim #cancel").click(); await p.waitForTimeout(300);
// 2) 이미지 판단 + 배율 바꾸기 + C 선택 → 보던 자리 저장
st = (await t("app_get_state")).structuredContent;
const C = st.nodes[2];
await f.locator(`[data-node="${st.nodes[0].id}"]`).click(); await p.waitForTimeout(300);
await f.locator('[data-label="더 탐색할래요"]').click(); await p.waitForTimeout(800);
await f.locator('[data-act="zout"]').click(); await f.locator('[data-act="zout"]').click(); await p.waitForTimeout(300);
await f.locator(`[data-node="${C.id}"]`).click(); await p.waitForTimeout(300);
// 3) C의 출처를 A로 고치기(묶음 안 이미지만 따로)
await f.locator('[data-act="nsrc"]').click(); await p.waitForTimeout(300);
await f.locator(`.scrim [data-src="${st.nodes[0].id}"]`).click(); await f.locator(".scrim #ok").click(); await p.waitForTimeout(1200);
const panelTxt = await f.locator(".panel").innerText();
ok("이미지별 출처 표시", panelTxt.includes("이 이미지만 따로"));
await p.waitForTimeout(2000); await p.close();
st = (await t("app_get_state")).structuredContent;
ok("서버에 이미지별 출처 저장", JSON.stringify(st.nodes.find((n) => n.id === C.id).parents) === JSON.stringify([st.nodes[0].id]));
ok("보던 자리 저장", st.view && st.view.scale === 0.8 && st.view.sel === C.id, JSON.stringify(st.view));
// 4) 호스트가 예전 기준 창 결과를 다시 보냄 → 창을 열지 않고 캔버스, 배율·선택 복원
[p, f] = await host(critOld);
ok("예전 기준 창 다시 안 열림", await f.locator(".scrim").count() === 0);
ok("배율 복원", (await f.locator(".zoom, [data-act=zout]").first().locator("xpath=..").innerText()).includes("80%"));
ok("열린 이미지 복원", (await f.locator(".panel").count()) === 1 && (await f.locator(".panel h2").innerText()).includes(C.letter));
// 5) 메모 위에 놓기 → 메모 칩 눌린 상태
const drop = (sel) => f.evaluate((sel) => { const cv = document.createElement("canvas"); cv.width = 40; cv.height = 30; cv.getContext("2d").fillRect(0, 0, 40, 30);
  const dt = new DataTransfer(); dt.setData("text/html", `<img src="${cv.toDataURL("image/png")}">`);
  const el = document.querySelector(sel), rc = el.getBoundingClientRect(); const o = { dataTransfer: dt, bubbles: true, cancelable: true, clientX: rc.left + 10, clientY: rc.top + 10 };
  el.dispatchEvent(new DragEvent("dragover", o)); el.dispatchEvent(new DragEvent("drop", o)); }, sel);
await drop(`[data-node="${idea.id}"]`); await p.waitForTimeout(900);
ok("메모 위에 놓으면 메모 칩이 눌림", (await f.locator(`.scrim [data-src="${idea.id}"]`).getAttribute("aria-pressed")) === "true");
await f.locator(".scrim #cancel").click();
await b.close();
const ex = await (await fetch("http://localhost:8799/admin/export", { headers: { Authorization: "Bearer localtestkey-0123456789abcdef" } })).json();
ok("출처 고치기 이벤트(node_parents) 기록", ex.events.some((e) => e.type === "node_parents"));
console.log(out.join("\n")); process.exit(0);
