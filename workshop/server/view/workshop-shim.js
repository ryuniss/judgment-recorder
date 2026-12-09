// 워크숍 화면용 App 대역: 기존 view.js가 쓰는 MCP Apps 호스트 기능을 바깥 페이지(대화창)와 서버로 이어 준다.
class App {
  constructor() { this.ontoolresult = null; this.onhostcontextchanged = null; }
  async connect() { window.parent.__jr?.register(this); }
  getHostContext() { return { theme: "light", displayMode: "fullscreen", availableDisplayModes: ["fullscreen"] }; }
  async callServerTool({ name, arguments: args }) {
    const r = await fetch("/w/tool", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, args }) });
    if (r.status === 401) { window.parent.location.reload(); throw new Error("다시 로그인해 주세요"); }
    const j = await r.json().catch(() => null);
    if (!j) throw new Error("서버 응답을 읽지 못했어요");
    return j;
  }
  async updateModelContext({ content }) { window.parent.__jr?.context((content || []).map((c) => c.text || "").join("\n")); }
  async sendMessage({ content }) { window.parent.__jr?.send((content || []).map((c) => c.text || "").join("\n")); }
  async requestDisplayMode() { return { mode: "fullscreen" }; }
}
