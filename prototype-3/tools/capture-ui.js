// 변경 전후 화면 캡처: 비교할 커밋을 git worktree로 띄워 각자 포트(8801·8802·8803)에서 server.js를 실행한 뒤
// node tools/capture-ui.js <출력 폴더>. 데모 데이터(/view-preview?demo=1)를 쓰므로 버전 사이 화면을 같은 조건으로 비교할 수 있다.
const { chromium } = require("playwright");
const OUT = process.argv[2];
(async () => {
  const b = await chromium.launch();
  const page = async (port) => { const p = await b.newPage({ viewport: { width: 1280, height: 1500 }, deviceScaleFactor: 2 });
    p.on("pageerror", (e) => console.log(port, "ERR", e.message));
    await p.goto(`http://localhost:${port}/view-preview?demo=1&mode=canvas`); await p.waitForSelector("#vp"); return p; };
  const drop = (p, data, file) => p.evaluate(async ({ data, file }) => {
    const dt = new DataTransfer(); for (const [k, v] of Object.entries(data || {})) dt.setData(k, v);
    if (file) { const c = document.createElement("canvas"); c.width = 400; c.height = 300; const g = c.getContext("2d"); g.fillStyle = "#6b6b6b"; g.fillRect(0, 0, 400, 300); g.fillStyle = "#ddd"; g.font = "28px sans-serif"; g.fillText("새 이미지", 140, 160);
      const bl = await new Promise((r) => c.toBlob(r, "image/png")); dt.items.add(new File([bl], "a.png", { type: "image/png" })); }
    const vp = document.querySelector("#vp"), r = vp.getBoundingClientRect();
    const o = { dataTransfer: dt, bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 30 };
    vp.dispatchEvent(new DragEvent("dragover", o)); vp.dispatchEvent(new DragEvent("drop", o));
  }, { data, file });
  const shot = async (p, sel, name) => { await p.waitForTimeout(500); await p.locator(sel).first().screenshot({ path: `${OUT}/${name}.png` }); console.log("ok", name); };
  const view = async (p, name, clip) => { await p.waitForTimeout(500); await p.screenshot({ path: `${OUT}/${name}.png`, clip }); console.log("ok", name); };
  const close = (p) => p.evaluate(() => document.querySelectorAll(".scrim").forEach((s) => s.remove()));
  const IMG = { "text/html": '<img src="https://cdn.midjourney.com/abc/0_0.webp">' };

  // ---- 이전(11/29 이전) ----
  let p = await page(8801);
  await drop(p, IMG); await view(p, "A1_old_webdrop", { x: 0, y: 0, width: 1280, height: 900 });
  await p.waitForTimeout(3500);
  await drop(p, null, true); await shot(p, ".scrim .sheet", "B1_old_upload"); await close(p);
  await p.click('[data-node="n3"]'); await p.click('[data-label="선택"]'); await p.fill("#reason", "벽 반사가 은은해서"); await shot(p, ".panel", "C1_old_panel");
  await p.close();
  // ---- 중간(단어 4개 + 저장 버튼, 대화 판단 1차) ----
  p = await page(8802);
  await p.click('[data-node="n4"]'); await p.click('[data-label="빼요"]'); await shot(p, ".panel", "C2_mid_panel");
  await p.close();
  // ---- 지금 ----
  p = await page(8803);
  await drop(p, IMG); await shot(p, ".scrim .sheet", "A2_new_webdrop"); await close(p);
  await drop(p, { "text/html": '<img src="blob:https://app.vizcom.ai/123">' }); await shot(p, ".scrim .sheet", "A3_new_fail"); await close(p);
  await drop(p, null, true); await shot(p, ".scrim .sheet", "B2_new_upload"); await close(p);
  await p.click('[data-node="n3"]'); await shot(p, ".panel", "C3_new_panel_before");
  await p.click('[data-label="더 탐색할래요"]'); await p.waitForTimeout(300); await p.click('[data-cref="1"]'); await p.waitForTimeout(300);
  await p.click('[data-node="n3"]').catch(() => {}); await p.click('[data-label="더 탐색할래요"]').catch(() => {});
  await shot(p, ".panel", "C4_new_panel_after");
  await p.close();
  p = await page(8803);
  await p.click('[data-node="n3"]'); await p.click('[data-label="이걸로 갈게요"]'); await view(p, "C5_new_undo", { x: 0, y: 236, width: 1280, height: 664 });
  await p.close();
  p = await page(8803);
  await p.click('[data-node="n4"]'); await view(p, "D2_new_utt_image", { x: 0, y: 236, width: 1280, height: 900 });
  await p.click('[data-node="n2"]'); await shot(p, ".panel", "D3_new_utt_element");
  await p.close();
  p = await page(8801); await p.click('[data-node="n4"]'); await view(p, "D1_old_no_utt", { x: 0, y: 236, width: 1280, height: 900 }); await p.close();
  await b.close();
})();
