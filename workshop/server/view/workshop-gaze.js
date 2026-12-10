// 워크숍 화면의 웹캠 시선 기록 (서버 GAZE_ON=1일 때만 켜진다).
// - 카메라 영상은 이 컴퓨터 안(WebGazer)에서만 쓰고 저장·전송하지 않는다.
// - 서버에는 "어느 이미지(또는 대화창)를 언제부터 몇 ms 봤는지"와 보정 정확도만 보낸다.
// - 마우스 움직임으로 시선 모델을 학습시키지 않는다(보정 클릭만). 그래야 마우스 체류와 비교할 수 있다.
(() => {
  const MIN = 200, MAX = 60_000, SWITCH = 3, LOST = 600; // 최소 구간, 최대 구간, 대상 바꿈 확인 샘플 수, 얼굴 놓침 판정(ms)
  const KEY = "jr_gaze"; // 이 브라우저에서 학생이 고른 것: on | off
  const $ = (id) => document.getElementById(id);
  let enabled = false, running = false, cur = null, cand = null, candN = 0, candT = 0, last = 0, buf = [], validating = null, timers = [];

  const tool = async (name, args = {}) => {
    try { const r = await fetch("/w/tool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, args }) }); return r.ok ? r.json() : null; }
    catch { return null; }
  };
  const store = (v) => { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch { /* 저장 안 되는 브라우저 */ } };
  const stored = () => { try { return localStorage.getItem(KEY); } catch { return null; } };

  // ---- 시선 위치 → 대상(이미지 id, _chat, _canvas) ----
  function targetAt(x, y) {
    const fr = $("canvas"), r = fr?.getBoundingClientRect();
    const w = $("wait")?.getBoundingClientRect(); // 캔버스가 열리기 전 안내 영역
    if (w && w.width && x >= w.left && x < w.right && y >= w.top && y < w.bottom) return "_canvas";
    if (r && x >= r.left && x < r.right && y >= r.top && y < r.bottom) {
      let el = null;
      try { el = fr.contentDocument?.elementFromPoint(x - r.left, y - r.top); } catch { /* 아직 안 열림 */ }
      return el?.closest?.(".node[data-node]")?.dataset.node || "_canvas";
    }
    const c = document.querySelector(".chat")?.getBoundingClientRect();
    if (c && x >= c.left && x < c.right && y >= c.top && y < c.bottom) return "_chat";
    return null; // 화면 밖
  }
  function end(at) {
    if (!cur) return;
    const d = Math.min(at - cur.t, MAX);
    if (d >= MIN) { buf.push({ n: cur.n, k: "g", t: cur.t, d }); if (buf.length >= 40) flush(); }
    cur = null;
  }
  function sample(n, now) {
    last = now;
    if ((cur?.n ?? null) === n) { cand = null; candN = 0; return; }
    if (cand !== n) { cand = n; candN = 1; candT = now; } else candN++;
    if (candN >= SWITCH) { end(candT); if (n) cur = { n, t: candT }; cand = null; candN = 0; } // 튀는 점 한두 개로는 대상을 바꾸지 않는다
  }
  function flush() {
    if (!buf.length) return;
    tool("app_event", { type: "dwell", segs: buf.splice(0, 60), sent: Date.now() });
  }
  function onGaze(d) {
    if (!d) return;
    if (validating) { validating.push([d.x, d.y]); return; }
    if (running && document.visibilityState === "visible") sample(targetAt(d.x, d.y), Date.now());
  }

  // ---- WebGazer 불러오기·시작·멈춤 ----
  function loadLib() {
    return new Promise((ok, no) => {
      if (window.webgazer) return ok();
      const s = document.createElement("script"); s.src = "/w/gaze/webgazer.js"; s.onload = ok; s.onerror = () => no(new Error("load")); document.head.appendChild(s);
    });
  }
  async function startTracker() {
    await loadLib();
    const wg = window.webgazer;
    wg.params.faceMeshSolutionPath = "/w/gaze/mediapipe/face_mesh";
    wg.saveDataAcrossSessions(true).applyKalmanFilter(true).showPredictionPoints(false).setRegression("ridge").setGazeListener(onGaze);
    await wg.begin();
    wg.removeMouseEventListeners(); // 마우스로 학습하지 않음
    preview(false);
  }
  function preview(on) { // showVideoPreview(false)는 showVideo 설정까지 꺼 버려서 하나씩 켠다
    const wg = window.webgazer;
    wg.params.showVideoPreview = on; wg.showVideo(on).showFaceOverlay(on).showFaceFeedbackBox(on);
    const v = $("webgazerVideoContainer"); if (v) v.style.display = on ? "block" : "none";
  }
  function stopTracker() {
    running = false; end(Date.now()); flush();
    try { window.webgazer?.end(); } catch { /* 이미 멈춤 */ }
    document.getElementById("webgazerVideoContainer")?.remove();
  }

  // ---- 화면 ----
  const css = `
  .gz-ov{position:fixed;inset:0;z-index:9000;background:rgba(255,255,255,.97);display:flex;align-items:center;justify-content:center}
  .gz-box{max-width:460px;padding:24px;display:flex;flex-direction:column;gap:12px;font-size:14px;line-height:1.7;color:#111}
  .gz-box h2{font-size:18px;margin:0}.gz-box p{margin:0}.gz-box .mut{color:#5f5f5f;font-size:13px}
  .gz-row{display:flex;gap:8px;flex-wrap:wrap}
  .gz-sec{min-height:44px;border:1px solid #c9c9c9;border-radius:6px;background:#fff;padding:0 16px;font-size:14px}
  .gz-dot{position:fixed;width:26px;height:26px;margin:-13px 0 0 -13px;border-radius:50%;background:#e8833a;border:3px solid #fff;box-shadow:0 0 0 1px #e8833a;cursor:pointer;z-index:9001}
  .gz-dot.done{background:#263d5b;box-shadow:0 0 0 1px #263d5b;cursor:default}
  .gz-tip{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);font-size:14px;color:#5f5f5f;text-align:center;z-index:9001;pointer-events:none;line-height:1.7}
  #gz-state{font-size:12px;color:#5f5f5f;white-space:nowrap}#gz-state b{color:#b00020;font-weight:400}
  #webgazerVideoContainer{z-index:9002!important}`;
  function ui() {
    if ($("gz-state")) return;
    const st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);
    const span = document.createElement("span"); span.id = "gz-state";
    document.querySelector(".chat header .sp")?.after(span);
    paint();
  }
  function paint() {
    const el = $("gz-state"); if (!el) return;
    el.innerHTML = running
      ? '<b>●</b> 시선 기록 중 <button type="button" data-a="re">다시 맞추기</button> <button type="button" data-a="off">끄기</button>'
      : '<button type="button" data-a="on">시선 기록 켜기</button>';
    el.querySelectorAll("button").forEach((b) => (b.onclick = () => ({ re: calibrate, off: turnOff, on: intro })[b.dataset.a]()));
  }
  const overlay = (html) => { closeOv(); const d = document.createElement("div"); d.className = "gz-ov"; d.id = "gz-ov"; d.innerHTML = html; document.body.appendChild(d); return d; };
  const closeOv = () => { timers.forEach(clearTimeout); timers = []; $("gz-ov")?.remove(); document.querySelectorAll(".gz-dot,.gz-tip").forEach((x) => x.remove()); };

  function intro() {
    const d = overlay(`<div class="gz-box"><h2>시선 기록</h2>
      <p>이 워크숍은 노트북 카메라로 화면의 어디를 보고 있는지 기록해요.</p>
      <p class="mut">카메라 영상은 이 컴퓨터 안에서만 쓰이고 저장하거나 보내지 않아요. 서버에는 "어느 이미지를 몇 초 봤는지"만 저장돼요. 하지 않아도 워크숍은 똑같이 할 수 있고, 중간에 언제든 끌 수 있어요.</p>
      <div class="gz-row"><button class="primary" data-a="go">시선 맞추기 시작 (약 1분)</button><button class="gz-sec" data-a="skip">하지 않기</button></div>
      <div class="err" id="gz-err"></div></div>`);
    d.querySelector('[data-a="skip"]').onclick = () => { store("off"); closeOv(); paint(); };
    d.querySelector('[data-a="go"]').onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = "카메라 준비 중…";
      try { if (!window.webgazer?.isReady?.()) await startTracker(); calibrate(); }
      catch { $("gz-err").textContent = "카메라를 켜지 못했어요. 브라우저 주소창의 카메라 권한을 허용하거나, '하지 않기'를 눌러 주세요."; e.target.disabled = false; e.target.textContent = "다시 시도"; }
    };
  }

  // 1) 얼굴 위치 맞추기 → 2) 점 9개를 보면서 5번씩 누르기 → 3) 점 5개를 바라보기(정확도 확인)
  function calibrate() {
    closeOv(); running = false; end(Date.now());
    const wg = window.webgazer;
    if (!wg) return intro();
    wg.clearData();
    preview(true);
    const v = $("webgazerVideoContainer");
    if (v) Object.assign(v.style, { left: "50%", top: "24px", transform: "translateX(-50%)" });
    const d = overlay(`<div class="gz-box" style="margin-top:220px"><h2>얼굴 위치 맞추기</h2>
      <p>위 화면에서 얼굴이 가운데 상자 안에 들어오도록 앉아 주세요. 밝은 곳에서, 모니터와 팔 길이 정도 떨어져 앉으면 잘 돼요.</p>
      <div class="gz-row"><button class="primary" data-a="next">맞췄어요</button><button class="gz-sec" data-a="cancel">취소</button></div></div>`);
    d.querySelector('[data-a="cancel"]').onclick = turnOff;
    d.querySelector('[data-a="next"]').onclick = () => { preview(false); clickDots(); };
  }
  function clickDots() {
    overlay("");
    const tip = document.createElement("div"); tip.className = "gz-tip";
    tip.innerHTML = "주황 점을 <b>눈으로 보면서</b> 5번씩 눌러 주세요.<br>고개는 되도록 움직이지 말고 눈만 움직여요.";
    document.body.appendChild(tip);
    const P = [10, 50, 90], pts = []; P.forEach((y) => P.forEach((x) => pts.push([x, y])));
    let left = pts.length;
    pts.forEach(([x, y]) => {
      const b = document.createElement("div"); b.className = "gz-dot"; b.style.left = x + "%"; b.style.top = y + "%"; let n = 0;
      b.onclick = (e) => {
        if (n >= 5) return;
        window.webgazer.recordScreenPosition(e.clientX, e.clientY, "click"); n++;
        b.style.opacity = String(1 - n * 0.15);
        if (n === 5) { b.classList.add("done"); b.style.opacity = "1"; if (--left === 0) validate(); }
      };
      document.body.appendChild(b);
    });
  }
  function validate() {
    closeOv(); overlay("");
    const tip = document.createElement("div"); tip.className = "gz-tip"; tip.textContent = "이제 누르지 말고, 나타나는 점을 바라봐 주세요.";
    document.body.appendChild(tip);
    const pts = [[50, 50], [20, 20], [80, 20], [20, 80], [80, 80]], errs = [];
    let i = 0;
    const next = () => {
      document.querySelectorAll(".gz-dot").forEach((x) => x.remove());
      if (i >= pts.length) return finish(errs);
      const [px, py] = pts[i++], X = innerWidth * px / 100, Y = innerHeight * py / 100;
      const b = document.createElement("div"); b.className = "gz-dot"; b.style.left = px + "%"; b.style.top = py + "%"; b.style.cursor = "default";
      document.body.appendChild(b);
      timers.push(setTimeout(() => { validating = []; }, 700)); // 점이 뜬 직후 0.7초는 눈이 옮겨 가는 중이라 뺀다
      timers.push(setTimeout(() => {
        const s = validating || []; validating = null;
        if (s.length >= 3) errs.push(Math.hypot(med(s.map((p) => p[0])) - X, med(s.map((p) => p[1])) - Y));
        next();
      }, 2000));
    };
    next();
  }
  const med = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

  function finish(errs) {
    closeOv();
    const acc = errs.length >= 3 ? Math.round(med(errs)) : null;
    tool("app_event", { type: "gaze_cal", cal: { acc, w: innerWidth, h: innerHeight, pts: 9, reuse: false } });
    const diag = Math.hypot(innerWidth, innerHeight), f = acc == null ? 1 : acc / diag;
    const grade = acc == null ? "얼굴을 잘 찾지 못했어요" : f < 0.08 ? "좋아요" : f < 0.15 ? "보통이에요" : "낮아요";
    const d = overlay(`<div class="gz-box"><h2>시선 맞추기 결과: ${grade}</h2>
      <p class="mut">${acc == null ? "조명을 밝게 하거나 카메라 쪽으로 얼굴을 맞추고 다시 해 주세요." : `화면에서 평균 약 ${acc}px 정도 어긋나요.`} 정확도가 낮으면 한 번 더 맞추면 좋아져요.</p>
      <div class="gz-row"><button class="primary" data-a="ok">이대로 시작</button><button class="gz-sec" data-a="re">다시 맞추기</button><button class="gz-sec" data-a="off">하지 않기</button></div></div>`);
    d.querySelector('[data-a="ok"]').onclick = () => { store("on"); closeOv(); running = true; paint(); };
    d.querySelector('[data-a="re"]').onclick = calibrate;
    d.querySelector('[data-a="off"]').onclick = turnOff;
  }
  function turnOff() { closeOv(); stopTracker(); store("off"); paint(); }

  async function resume() { // 새로고침: 이 브라우저에 저장된 보정을 그대로 쓴다
    try {
      await startTracker(); running = true; paint();
      tool("app_event", { type: "gaze_cal", cal: { acc: null, w: innerWidth, h: innerHeight, pts: 0, reuse: true } });
    } catch { store(null); paint(); }
  }

  window.__gaze = {
    async init() {
      if (enabled) return;
      const cfg = await tool("app_config");
      if (!cfg?.structuredContent?.gaze) return;
      enabled = true; ui();
      const s = stored();
      if (s === "on") resume(); else if (s !== "off") intro();
    },
    async logout() { // 같은 컴퓨터를 다른 학생이 쓰지 않도록 보정 자료를 지운다
      if (!enabled) return;
      try { await window.webgazer?.clearData(); } catch { /* 없음 */ }
      stopTracker(); store(null);
    },
    _feed: (x, y) => onGaze({ x, y }), // 시험용: 시선 점을 직접 넣는다
    _start: () => { running = true; paint(); },
  };

  setInterval(() => { if (cur && Date.now() - last > LOST) end(last); flush(); }, 15_000); // 얼굴을 놓친 구간은 끊는다
  setInterval(() => { if (running && cur && Date.now() - last > LOST) end(last); }, 1000);
  document.addEventListener("visibilitychange", () => {
    if (!running) return;
    if (document.visibilityState === "hidden") { end(Date.now()); flush(); try { window.webgazer.pause(); } catch { /**/ } }
    else { try { window.webgazer.resume(); } catch { /**/ } }
  });
  window.addEventListener("pagehide", () => { end(Date.now()); flush(); });
})();
