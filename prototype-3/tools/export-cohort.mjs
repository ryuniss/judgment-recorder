// 기수 기록을 이미지까지 내 컴퓨터로 내려받는다.
// 사용: ADMIN_KEY=... node export-cohort.mjs https://judgment-recorder-3.fly.dev "2026-예비" [저장 폴더]
// 결과: <폴더>/export.json(모든 기록, identities 포함 → 개인정보이므로 연구실 보관 규정에 따라 보관), <폴더>/images/<id>
// 끝에 export_id를 출력한다. 서버에서 지울 때 이 값이 필요하다(/admin/purge-cohort).
import fs from "node:fs"; import path from "node:path";
const [base, cohort, dir = `export-${cohort}-${new Date().toISOString().slice(0, 10)}`] = process.argv.slice(2);
const key = process.env.ADMIN_KEY;
if (!base || !cohort || !key) { console.error('사용: ADMIN_KEY=... node export-cohort.mjs <서버 주소> "<기수>" [폴더]'); process.exit(1); }
const h = { authorization: `Bearer ${key}` };
const r = await fetch(`${base}/admin/export-cohort?cohort=${encodeURIComponent(cohort)}`, { headers: h });
if (!r.ok) { console.error("내려받기 실패:", r.status, await r.text()); process.exit(1); }
const data = await r.json();
fs.mkdirSync(path.join(dir, "images"), { recursive: true });
fs.writeFileSync(path.join(dir, "export.json"), JSON.stringify(data, null, 1));
let ok = 0, fail = [];
for (const im of data.images) {
  const x = await fetch(im.url);
  if (!x.ok) { fail.push(im.id); continue; }
  const ext = (x.headers.get("content-type") || "").split("/")[1]?.split(";")[0] || "bin";
  fs.writeFileSync(path.join(dir, "images", `${im.id}.${ext}`), Buffer.from(await x.arrayBuffer())); ok++;
}
console.log(`기수 ${cohort}: 탐색 ${data.sessions.length}, 이미지 ${data.nodes.length}장(파일 ${ok}/${data.images.length})${fail.length ? `, 실패 ${fail.length}개` : ""}`);
console.log(`저장 폴더: ${path.resolve(dir)}`);
console.log(`export_id: ${data.export_id}${fail.length ? "  ← 실패한 이미지가 있으니 다시 내려받은 뒤에 지우세요" : ""}`);
