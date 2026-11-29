import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
window.startHost = async (html, toolResult) => {
  const iframe = document.createElement("iframe");
  iframe.style.cssText = "width:1280px;height:860px;border:0"; iframe.sandbox = "allow-scripts allow-same-origin allow-forms";
  document.body.appendChild(iframe);
  const bridge = new AppBridge(null, { name: "test-host", version: "1" }, { openLinks: {}, serverTools: {}, updateModelContext: { text: {} }, message: { text: {} } });
  bridge.oncalltool = async (params) => JSON.parse(await window.__callTool(JSON.stringify(params)));
  bridge.onupdatemodelcontext = async (p) => { window.__log("ctx:" + JSON.stringify(p).slice(0, 200)); return {}; };
  bridge.onmessage = async (p) => { window.__log("msg:" + JSON.stringify(p).slice(0, 200)); return {}; };
  bridge.oninitialized = async () => { window.__log("initialized"); await bridge.sendToolInput({ arguments: {} }); await bridge.sendToolResult(toolResult); };
  iframe.srcdoc = html;
  await new Promise((r) => (iframe.onload = r));
  const transport = new PostMessageTransport(iframe.contentWindow, iframe.contentWindow);
  await bridge.connect(transport);
};
