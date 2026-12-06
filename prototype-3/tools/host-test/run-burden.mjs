import { Client } from "/home/claude/judgment-recorder/prototype-3/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "/home/claude/judgment-recorder/prototype-3/server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import fs from "node:fs"; import pw from "/home/claude/.npm-global/lib/node_modules/playwright/index.js";
const code = fs.readFileSync("code", "utf8").trim(); const out = []; const ok = (n, c, x = "") => out.push(`${c ? "PASS" : "FAIL"} ${n} ${x}`);
const c = new Client({ name: "t", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:8799/mcp/${code}`)));
const t = (n, a = {}) => c.callTool({ name: n, arguments: a });
await t("app_save_session", { intent: "조명", criteria: [{ rank: 1, text: "눈부시지 않을 것" }] });
const img = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGNkYGD4z8DAwMDEwMDAAAAMAAH/lBkR0wAAAABJRU5ErkJggg==";
for (let i = 0; i < 2; i++) await t("app_add_node", { image: img, parents: [], origin: "버튼" });
const tr = await t("open_canvas", {});
const uri = (await c.listTools()).tools.find((x) => x.name === "open_canvas")._meta.ui.resourceUri;
ok("화면 주소 v22", uri.includes("v22"), uri);
const html = (await c.readResource({ uri })).contents[0].text;
const b = await pw.chromium.launch(); const p = await b.newPage({ viewport: { width: 1300, height: 900 } });
p.on("pageerror", (e) => out.push("PAGEERR " + e.message));
await p.exposeFunction("__callTool", async (x) => JSON.stringify(await c.callTool(JSON.parse(x)))); await p.exposeFunction("__log", () => {});
await p.setContent(`<html><body style="margin:0"><script>${fs.readFileSync("host.bundle.js", "utf8")}</script></body></html>`);
await p.evaluate(([h, r]) => window.startHost(h, r), [html, tr]); await p.waitForTimeout(2500);
const f = p.frames()[1];
const drop = (sel) => f.evaluate((sel) => { const c = document.createElement("canvas"); c.width = 40; c.height = 30; c.getContext("2d").fillRect(0, 0, 40, 30);
  const dt = new DataTransfer(); dt.setData("text/html", `<img src="${c.toDataURL("image/png")}">`);
  const el = document.querySelector(sel), rc = el.getBoundingClientRect(); const o = { dataTransfer: dt, bubbles: true, cancelable: true, clientX: rc.left + 10, clientY: rc.top + 10 };
  el.dispatchEvent(new DragEvent("dragover", o)); el.dispatchEvent(new DragEvent("drop", o)); }, sel);
// 1) 올리기: 출처 A 누르고 B 누르고 올리기
await drop("#vp .stage svg"); await p.waitForTimeout(900);
const srcs = f.locator(".scrim [data-src]"); await srcs.nth(0).click(); await srcs.nth(1).click(); await p.waitForTimeout(400);
await f.locator(".scrim #ok").click(); await p.waitForTimeout(1200);
// 2) 올리기 취소
await drop("#vp .stage svg"); await p.waitForTimeout(900); await f.locator(".scrim #cancel").click(); await p.waitForTimeout(500);
// 3) 판단 + 이유
await f.locator('[data-node]').first().click(); await p.waitForTimeout(600);
await f.locator('[data-label="더 탐색할래요"]').click(); await p.waitForTimeout(1000);
await f.locator("#reason").fill("빛이 은은해서"); await p.waitForTimeout(300); await f.locator("#reason").blur(); await f.locator("#reason").evaluate((e)=>e.dispatchEvent(new Event("change"))); await p.waitForTimeout(1500);
// 4) 기준 창 열고 닫기
await f.locator('[data-act="crit"]').click(); await p.waitForTimeout(500); await f.locator(".scrim #cancel").click(); await p.waitForTimeout(800);
await b.close();
const K = "localtestkey-0123456789abcdef";
const ex = await (await fetch("http://localhost:8799/admin/export", { headers: { Authorization: `Bearer ${K}` } })).json();
const bur = ex.events.filter((e) => e.type === "burden").map((e) => JSON.parse(e.payload));
const find = (act, outcome) => bur.find((x) => x.act === act && x.outcome === outcome);
const up = find("upload", "ok"); ok("올리기 기록(출처 2번 누름, 바뀜)", up && up.n === 2 && up.changed === true && up.ms > 0, JSON.stringify(up));
ok("올리기 취소 기록", !!find("upload", "cancel"));
const jd = find("judge", "judged"); ok("판단까지 걸린 시간", jd && jd.ms > 0 && jd.via === "panel", JSON.stringify(jd));
const rs = find("reason", "saved"); ok("이유 쓰는 시간·글자 수", rs && rs.count === 7, JSON.stringify(rs));
ok("기준 창 그냥 닫음", !!find("criterion", "closed"), JSON.stringify(find("criterion", "closed")));
ok("AI에게는 안 감(burden이 relayed_turns에 없음)", !JSON.stringify(ex.relayed_turns).includes("burden"));
console.log(out.join("\n")); process.exit(0);
