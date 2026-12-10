// 워크숍용 판단 모델 웹앱 (일회성). 기존 3차 서버(server.js)의 MCP 도구·캔버스를 그대로 쓰고,
// 대화 AI 자리를 Claude 앱 대신 이 서버가 Claude API로 맡는다.
//   학생: 링크 + 접속 코드만 → 왼쪽 캔버스(기존 view.js 그대로) + 오른쪽 대화
//   API 키는 서버 환경 변수(ANTHROPIC_API_KEY)에만. 학생별 메시지 수·비용 한도, 전체 비용 한도.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import express from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const MODEL = process.env.WORKSHOP_MODEL || "claude-opus-5-5";
const EFFORT = process.env.WORKSHOP_EFFORT || "medium";
const MAX_TURNS = Number(process.env.WORKSHOP_MAX_TURNS || 150);        // 학생 1명이 보낼 수 있는 메시지 수
const MAX_USD_PER = Number(process.env.WORKSHOP_MAX_USD_PER || 8);      // 학생 1명 비용 한도(달러)
const MAX_USD_ALL = Number(process.env.WORKSHOP_MAX_USD_ALL || 50);     // 전체 비용 한도(달러)
const MAX_STEPS = 8;                                                    // 한 메시지 안에서 도구 호출 반복 최대
// 달러/백만 토큰: 입력, 출력, 캐시 쓰기(1시간 = 입력의 2배), 캐시 읽기
const PRICES = {
  "claude-opus-5-5": [4, 20, 8, 0.2],
  "claude-sonnet-5-5": [2, 10, 4, 0.1],
  "claude-haiku-5-5": [0.1, 0.5, 0.2, 0.01],
};
const price = PRICES[MODEL] || PRICES["claude-opus-5-5"];

const WORKSHOP_NOTE = `
워크숍 환경:
- 이 대화는 워크숍 전용 웹 화면이다. 오른쪽이 이 대화창이고, 왼쪽은 처음에는 안내만 보이다가 네가 open_canvas를 부르면 판단 기록 캔버스가 열린다. 다른 화면 도구를 부르면 캔버스가 그 상태로 바뀐다.
- 너는 이미지를 만들 수 없다. 학생은 Vizcom 같은 생성 도구에서 이미지를 만들어 캔버스에 올린다. 필요하면 note_prompt로 프롬프트를 써 준다.
- 학생 메시지 앞의 [캔버스에서 학생이 한 일]은 학생이 캔버스에서 직접 한 기록을 화면이 알려 주는 것이다. 학생이 쓴 말이 아니다.
- 한국어로, 짧고 대화하듯 답한다.`;

export function mountWorkshop({ app, db, mcpFor, RULES, PUBLIC_URL, ADMIN_KEY, now }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ws_codes (code TEXT PRIMARY KEY, label TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ws_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, shown TEXT, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ws_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL, model TEXT, input INTEGER, output INTEGER, cache_write INTEGER, cache_read INTEGER, usd REAL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);`);

  // 쿠키 서명 비밀: 처음 한 번 만들어 DB에 둔다(재시작·재배포에도 로그인 유지)
  let secret = db.prepare("SELECT value FROM settings WHERE key='ws_secret'").get()?.value;
  if (!secret) { secret = crypto.randomBytes(32).toString("hex"); db.prepare("INSERT INTO settings(key,value) VALUES('ws_secret',?)").run(secret); }
  const mac = (v) => crypto.createHmac("sha256", secret).update(v).digest("base64url");
  const cookieOf = (code) => `${code}.${mac(code)}`;
  const codeFrom = (req) => {
    const m = (req.get("cookie") || "").match(/(?:^|;\s*)ws=([^;]+)/);
    if (!m) return null;
    const [code, sig] = decodeURIComponent(m[1]).split(".");
    if (!code || !sig || sig.length !== mac(code).length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(mac(code)))) return null;
    const row = db.prepare("SELECT * FROM ws_codes WHERE code=?").get(code);
    return row && row.enabled ? row : null;
  };
  const need = (req, res, next) => { const r = codeFrom(req); if (!r) return res.status(401).json({ error: "접속 코드를 다시 넣어 주세요." }); req.ws = r; next(); };

  // ---- 코드별 MCP 연결(같은 프로세스 안, 기존 도구 그대로) ----
  const clients = new Map();
  async function clientFor(code) {
    if (clients.has(code)) return clients.get(code);
    const p = (async () => {
      const server = mcpFor(code);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await server.connect(a);
      const c = new Client({ name: "workshop-host", version: "1.0.0" });
      await c.connect(b);
      return c;
    })();
    clients.set(code, p);
    try { return await p; } catch (e) { clients.delete(code); throw e; }
  }
  // 대화 AI가 쓸 도구 목록: 화면 전용(app_*) 빼고, 순서 고정(캐시가 깨지지 않게)
  let toolDefs = null;
  async function tools(code) {
    if (toolDefs) return toolDefs;
    const c = await clientFor(code);
    const { tools: list } = await c.listTools();
    toolDefs = list.filter((t) => !(t._meta?.ui?.visibility?.length === 1 && t._meta.ui.visibility[0] === "app") && !t.name.startsWith("app_"))
      .map((t) => { const { $schema, ...schema } = t.inputSchema || {}; return { name: t.name, description: t.description || t.title || t.name, input_schema: { type: "object", ...schema } }; });
    return toolDefs;
  }
  const SYSTEM = [{ type: "text", text: RULES + "\n" + WORKSHOP_NOTE }];

  // ---- 사용량 ----
  const spent = (code) => db.prepare("SELECT coalesce(sum(usd),0) s FROM ws_usage WHERE code=?").get(code).s;
  const spentAll = () => db.prepare("SELECT coalesce(sum(usd),0) s FROM ws_usage").get().s;
  const turns = (code) => db.prepare("SELECT count(*) n FROM ws_messages WHERE code=? AND shown IS NOT NULL AND role='user'").get(code).n;
  function addUsage(code, u) {
    const inp = u.input_tokens || 0, out = u.output_tokens || 0, cw = u.cache_creation_input_tokens || 0, cr = u.cache_read_input_tokens || 0;
    const usd = (inp * price[0] + out * price[1] + cw * price[2] + cr * price[3]) / 1e6;
    db.prepare("INSERT INTO ws_usage(code,model,input,output,cache_write,cache_read,usd,created_at) VALUES(?,?,?,?,?,?,?,?)").run(code, MODEL, inp, out, cw, cr, usd, now());
    return usd;
  }
  const limits = (code) => {
    const t = turns(code), s = spent(code), all = spentAll();
    return { turns_used: t, turns_max: MAX_TURNS, usd_used: +s.toFixed(3), usd_max: MAX_USD_PER,
      blocked: t >= MAX_TURNS ? "메시지 한도에 닿았어요. 진행자에게 알려 주세요." : s >= MAX_USD_PER ? "사용 한도에 닿았어요. 진행자에게 알려 주세요." : all >= MAX_USD_ALL ? "워크숍 전체 사용 한도에 닿았어요. 진행자에게 알려 주세요." : null };
  };

  const history = (code) => db.prepare("SELECT role, content FROM ws_messages WHERE code=? AND role IN ('user','assistant') ORDER BY id").all(code).map((r) => ({ role: r.role, content: JSON.parse(r.content) }));
  const push = (code, role, content, shown = null) =>
    db.prepare("INSERT INTO ws_messages(code,role,content,shown,created_at) VALUES(?,?,?,?,?)").run(code, role, JSON.stringify(content), shown, now());

  // MCP 도구 결과 → Claude tool_result 내용
  function toResult(r) {
    const out = [];
    for (const c of r.content || []) {
      if (c.type === "text") out.push({ type: "text", text: c.text });
      else if (c.type === "image") out.push({ type: "image", source: { type: "base64", media_type: c.mimeType, data: c.data } });
    }
    return out.length ? out : [{ type: "text", text: "ok" }];
  }

  const anthropic = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
  const busy = new Set();

  // ---- 페이지 ----
  const page = fs.readFileSync(path.join(DIR, "view/workshop.html"), "utf8");
  const shim = fs.readFileSync(path.join(DIR, "view/workshop-shim.js"), "utf8");
  const canvasHtml = () => {
    const html = fs.readFileSync(path.join(DIR, "view/view.html"), "utf8");
    const view = fs.readFileSync(path.join(DIR, "view/view.js"), "utf8")
      .replace(`const RESTART = "새 대화에서 '판단 기록으로 탐색을 시작할게요'를 보내 다시 시작해 주세요.";`, `const RESTART = "페이지를 새로고침해 주세요. 계속되면 진행자에게 알려 주세요.";`);
    return html.replace("/*VIEW_SCRIPT*/", () => shim + "\n(() => {\n" + view + "\n})();");
  };
  const noStore = (res) => res.set("Cache-Control", "no-store");
  app.get("/", (_q, res) => { noStore(res); res.type("html").send(page); });
  app.get("/w/canvas", (req, res) => { if (!codeFrom(req)) return res.status(401).send("로그인이 필요해요"); noStore(res); res.type("html").send(canvasHtml()); });

  app.post("/w/login", (req, res) => {
    const code = String(req.body?.code || "").trim().toUpperCase();
    const row = /^[A-Z0-9]{6,12}$/.test(code) && db.prepare("SELECT * FROM ws_codes WHERE code=?").get(code);
    if (!row || !row.enabled) return res.status(401).json({ error: "접속 코드를 확인해 주세요." });
    res.set("Set-Cookie", `ws=${encodeURIComponent(cookieOf(code))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}${PUBLIC_URL.startsWith("https") ? "; Secure" : ""}`);
    res.json({ ok: true });
  });
  app.post("/w/logout", (_q, res) => { res.set("Set-Cookie", "ws=; Path=/; Max-Age=0"); res.json({ ok: true }); });

  app.get("/w/me", need, (req, res) => {
    const shown = db.prepare("SELECT role, shown FROM ws_messages WHERE code=? AND shown IS NOT NULL ORDER BY id").all(req.ws.code);
    // 캔버스는 AI가 open_canvas를 한 번이라도 부른 뒤에만 연다(3차 모델과 같은 시작). 새로고침해도 그 상태를 이어 간다.
    const opened = !!db.prepare("SELECT 1 FROM ws_messages WHERE code=? AND role='assistant' AND content LIKE ? LIMIT 1").get(req.ws.code, '%"open_canvas"%');
    res.json({ label: req.ws.label, messages: shown.map((m) => ({ role: m.role, text: m.shown })), limits: limits(req.ws.code), ready: !!anthropic, canvas: opened });
  });

  // 캔버스(화면)가 부르는 도구: app_* 만
  app.post("/w/tool", need, async (req, res) => {
    const { name, args } = req.body || {};
    if (typeof name !== "string" || !name.startsWith("app_")) return res.status(400).json({ isError: true, content: [{ type: "text", text: "허용되지 않은 도구" }] });
    try {
      const c = await clientFor(req.ws.code);
      const r = await c.callTool({ name, arguments: args || {} });
      res.json(r);
    } catch (e) { res.status(500).json({ isError: true, content: [{ type: "text", text: "MCP error: " + String(e?.message || e).slice(0, 200) }] }); }
  });

  // 대화: 한 줄씩 JSON(NDJSON)으로 흘려보낸다
  app.post("/w/chat", need, async (req, res) => {
    const code = req.ws.code;
    const text = String(req.body?.text || "").trim().slice(0, 4000);
    const ctx = Array.isArray(req.body?.context) ? req.body.context.filter((x) => typeof x === "string").slice(-12) : [];
    if (!text) return res.status(400).json({ error: "메시지가 비어 있어요." });
    if (!anthropic) return res.status(503).json({ error: "서버에 API 키가 아직 없어요. 진행자에게 알려 주세요." });
    const lim = limits(code);
    if (lim.blocked) return res.status(429).json({ error: lim.blocked, limits: lim });
    if (busy.has(code)) return res.status(409).json({ error: "앞 메시지에 답하는 중이에요." });
    busy.add(code);
    res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    const send = (o) => { try { res.write(JSON.stringify(o) + "\n"); } catch {} };
    let closed = false; res.on("close", () => { closed = true; });
    try {
      const c = await clientFor(code);
      const defs = await tools(code);
      // 캔버스에서 한 일: 앞의 것은 마지막 줄만, 가장 최근 것은 전체(요약 포함)
      const canvasNote = ctx.length ? `[캔버스에서 학생이 한 일]\n${ctx.slice(0, -1).map((t) => "- " + t.split("\n").at(-1)).join("\n")}${ctx.length > 1 ? "\n" : ""}${ctx.at(-1)}\n\n` : "";
      push(code, "user", [{ type: "text", text: canvasNote + text }], text);
      let shownReply = "";
      for (let step = 0; step < MAX_STEPS && !closed; step++) {
        const stream = anthropic.beta.messages.stream({
          model: MODEL, max_tokens: 8000,
          betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
          output_config: { effort: EFFORT },
          cache_control: { type: "ephemeral", ttl: "1h" }, // 학생이 Vizcom에 가 있는 동안(5분 넘게) 캐시가 사라지지 않게
          system: SYSTEM, tools: defs, messages: history(code),
        });
        stream.on("text", (d) => { shownReply += d; send({ t: "text", d }); });
        const msg = await stream.finalMessage();
        addUsage(code, msg.usage);
        push(code, "assistant", msg.content);
        if (msg.stop_reason === "refusal") { const d = "\n(이 요청에는 답하지 못했어요. 다르게 물어봐 주세요.)"; shownReply += d; send({ t: "text", d }); break; }
        if (msg.stop_reason !== "tool_use") break;
        const results = [];
        for (const b of msg.content.filter((x) => x.type === "tool_use")) {
          send({ t: "tool", name: b.name });
          let r;
          try { r = await c.callTool({ name: b.name, arguments: b.input || {} }); }
          catch (e) { r = { isError: true, content: [{ type: "text", text: String(e?.message || e).slice(0, 300) }] }; }
          if (r.structuredContent?.mode) send({ t: "ui", name: b.name, result: { structuredContent: r.structuredContent } });
          else send({ t: "refresh" });
          results.push({ type: "tool_result", tool_use_id: b.id, content: toResult(r), ...(r.isError ? { is_error: true } : {}) });
        }
        push(code, "user", results);
        if (shownReply && !/\n\n$/.test(shownReply)) { shownReply += "\n\n"; send({ t: "text", d: "\n\n" }); }
      }
      db.prepare("INSERT INTO ws_messages(code,role,content,shown,created_at) VALUES(?,?,?,?,?)").run(code, "note", "[]", shownReply.trim() || "(기록했어요)", now());
      send({ t: "done", limits: limits(code) });
    } catch (e) {
      console.error("chat error", e?.status, e?.message);
      const msg = e instanceof Anthropic.RateLimitError ? "잠시 사용량이 몰렸어요. 조금 뒤 다시 보내 주세요."
        : e instanceof Anthropic.AuthenticationError ? "서버의 API 키에 문제가 있어요. 진행자에게 알려 주세요."
        : "답을 받지 못했어요. 다시 보내 주세요.";
      send({ t: "error", error: msg });
    } finally { busy.delete(code); res.end(); }
  });

  // ---- 진행자 ----
  const admin = (req, res, next) => (ADMIN_KEY.length >= 24 && req.get("authorization") === `Bearer ${ADMIN_KEY}` ? next() : res.sendStatus(401));
  // 시선 기록: 화면 스크립트와 WebGazer(학생 브라우저에서만 돈다). 서버 설정이 꺼져 있으면 화면이 쓰지 않는다.
  app.get("/w/gaze.js", (_q, res) => { res.set("Cache-Control", "no-cache"); res.type("js").sendFile(path.join(DIR, "view/workshop-gaze.js")); });
  app.use("/w/gaze", express.static(path.join(DIR, "node_modules/webgazer/dist"), { maxAge: "7d", index: false }));
  app.get("/w/admin", (_q, res) => { noStore(res); res.type("html").send(fs.readFileSync(path.join(DIR, "view/workshop-admin.html"), "utf8")); });
  app.get("/admin/workshop", admin, (_q, res) => {
    const rows = db.prepare("SELECT * FROM ws_codes ORDER BY created_at").all().map((r) => ({ ...r, ...limits(r.code),
      last: db.prepare("SELECT max(created_at) t FROM ws_messages WHERE code=?").get(r.code).t,
      images: db.prepare("SELECT count(*) n FROM nodes n JOIN sessions s ON s.id=n.session_id WHERE s.code=?").get(r.code).n }));
    res.json({ model: MODEL, effort: EFFORT, ready: !!anthropic, usd_all: +spentAll().toFixed(3), usd_all_max: MAX_USD_ALL, codes: rows, url: PUBLIC_URL });
  });
  app.post("/admin/workshop/codes", admin, (req, res) => {
    const n = Math.min(Math.max(Number(req.body?.n) || 1, 1), 30);
    const labels = Array.isArray(req.body?.labels) ? req.body.labels : [];
    const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 헷갈리는 글자(0·O·1·I) 뺌
    const made = [];
    for (let k = 0; k < n; k++) {
      let code; do { code = Array.from(crypto.randomBytes(6), (x) => A[x % A.length]).join(""); } while (db.prepare("SELECT 1 FROM participants WHERE code=?").get(code));
      db.prepare("INSERT INTO participants(code,created_at) VALUES(?,?)").run(code, now());
      db.prepare("INSERT INTO ws_codes(code,label,created_at) VALUES(?,?,?)").run(code, String(labels[k] || `학생 ${db.prepare("SELECT count(*) n FROM ws_codes").get().n + 1}`).slice(0, 40), now());
      made.push(code);
    }
    res.json({ codes: made });
  });
  app.post("/admin/workshop/enable", admin, (req, res) => {
    db.prepare("UPDATE ws_codes SET enabled=? WHERE code=?").run(req.body?.enabled ? 1 : 0, String(req.body?.code || ""));
    res.json({ ok: true });
  });
  // 전체 내려받기(읽기만): 코드·대화(학생에게 보인 그대로)·사용량 + 캔버스 기록 전부. 이미지는 주소로(앱을 지우기 전에 받아 둘 것)
  app.get("/admin/workshop/export", admin, (_q, res) => {
    const t = (n) => db.prepare(`SELECT * FROM ${n}`).all();
    const nodes = t("nodes");
    res.set("Content-Disposition", `attachment; filename="workshop-export-${now().slice(0, 16).replace(/[:T]/g, "-")}.json"`);
    res.json({ exported_at: now(), model: MODEL, codes: t("ws_codes"),
      chat: db.prepare("SELECT code, role, shown, created_at FROM ws_messages WHERE shown IS NOT NULL ORDER BY id").all(),
      usage: t("ws_usage"), sessions: t("sessions"), criteria: t("criteria"), concepts: t("concepts"), rounds: t("rounds"), cluster_members: t("cluster_members"),
      nodes, node_judgments: t("node_judgments"), ideas: t("ideas"), utterances: t("utterances"), prompts: t("prompts"), positions: t("positions"), events: t("events"), review_triggers: t("review_triggers"),
      images: [...new Set(nodes.flatMap((n) => [n.image_id]).filter(Boolean))].map((i) => ({ id: i, url: `${PUBLIC_URL}/img/${i}` })) });
  });
  // 이미지 전체를 ZIP 하나로(압축 없이 담기만: 이미지는 이미 압축돼 있음). 파일 이름 = 학생_알파벳_이미지id
  app.get("/admin/workshop/images.zip", admin, async (_q, res) => {
    // 한 장씩 읽어 바로 보낸다(메모리에 다 올리지 않음)
    const list = db.prepare(`SELECT n.letter, n.image_id, w.label FROM nodes n JOIN sessions s ON s.id=n.session_id
      LEFT JOIN ws_codes w ON w.code=s.code WHERE n.image_id IS NOT NULL ORDER BY s.code, n.created_at`).all();
    const one = db.prepare("SELECT mime, data FROM images WHERE id=?");
    const crcT = Array.from({ length: 256 }, (_, k) => { let c = k; for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
    res.set({ "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="workshop-images.zip"` });
    const central = []; let off = 0, count = 0;
    for (const r0 of list) {
      const img = one.get(r0.image_id); if (!img) continue;
      const r = { ...r0, ...img };
      const ext = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }[r.mime] || "bin";
      const name = Buffer.from(`${(r.label || "학생").replace(/[\\/:*?"<>|\s]+/g, "_")}_${r.letter}_${r.image_id}.${ext}`, "utf8");
      const data = Buffer.from(r.data), c = crc(data);
      const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
      lh.writeUInt32LE(c, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
      const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
      ch.writeUInt32LE(c, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(off, 42);
      res.write(lh); res.write(name); if (!res.write(data)) await new Promise((ok) => res.once("drain", ok)); central.push(ch, name); off += 30 + name.length + data.length; count++;
    }
    const cd = Buffer.concat(central), end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
    res.end(Buffer.concat([cd, end]));
  });
  app.get("/admin/workshop/transcript/:code", admin, (req, res) => {
    res.json(db.prepare("SELECT role, shown, created_at FROM ws_messages WHERE code=? AND shown IS NOT NULL ORDER BY id").all(req.params.code));
  });
}
