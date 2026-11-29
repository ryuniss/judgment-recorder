// 학생이 웹 페이지에서 끌어다 놓은 이미지 주소를 서버가 대신 가져온다.
// 외부 주소를 서버에서 여는 일이라 SSRF(내부망 접근)를 막는 처리를 모두 여기서 한다.
//  - http/https만, 사용자 이름·비밀번호가 든 주소 거부, 기본 포트(80/443)만
//  - DNS로 받은 모든 주소가 공인 IP인지 확인하고, 실제 연결도 그 주소로만(연결 직전 다시 검사 → DNS 바꿔치기 방지)
//  - 리다이렉트는 최대 3번, 매번 같은 검사
//  - 10초 제한, 12MB 제한(받는 중에 넘으면 끊음), 쿠키·인증 헤더를 보내지 않음
//  - 응답 첫 바이트로 실제 이미지 형식(PNG·JPEG·WebP·GIF·AVIF) 확인. SVG·HTML은 거부
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";

export const MAX_BYTES = 12 * 1024 * 1024;
const TIMEOUT_MS = 10_000, MAX_REDIRECTS = 3;

export class FetchError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// 공인 주소가 아니면 true: 사설·루프백·링크로컬(클라우드 메타데이터 169.254.169.254 포함)·CGNAT·멀티캐스트·예약·문서용 등
export function isBlockedIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 192 && b === 88) || (a === 198 && b === 51) || (a === 203 && b === 0) || a >= 224;
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    const mapped = x.match(/^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/) || x.match(/^::(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isBlockedIp(mapped[1]);
    if (x.startsWith("::ffff:")) return true; // 16진 표기 매핑 주소는 판단이 애매하니 막는다
    return x === "::" || x === "::1" || /^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x) || x.startsWith("2001:db8") || x.startsWith("64:ff9b") || x.startsWith("100:");
  }
  return true;
}

// 연결할 때마다 불리는 DNS 조회: 하나라도 막힌 주소가 섞여 있으면 연결하지 않는다
function safeLookup(hostname, options, cb) {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => isBlockedIp(a.address))) return cb(new FetchError("blocked", "내부망이나 예약된 주소는 가져올 수 없어요"));
    const pick = addrs[0];
    if (options && options.all) return cb(null, [pick]);
    cb(null, pick.address, pick.family);
  });
}

export function checkUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new FetchError("bad_url", "이미지 주소를 읽지 못했어요"); }
  if (!/^https?:$/.test(u.protocol)) throw new FetchError("bad_url", "http·https 주소만 가져올 수 있어요");
  if (u.username || u.password) throw new FetchError("bad_url", "계정 정보가 든 주소는 가져올 수 없어요");
  if (u.port && !["80", "443"].includes(u.port)) throw new FetchError("bad_url", "기본 포트가 아닌 주소는 가져올 수 없어요");
  if (raw.length > 4096) throw new FetchError("bad_url", "주소가 너무 길어요");
  const h = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(h) && isBlockedIp(h)) throw new FetchError("blocked", "내부망이나 예약된 주소는 가져올 수 없어요");
  if (/^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i.test(h)) throw new FetchError("blocked", "내부망 주소는 가져올 수 없어요");
  return u;
}

export function sniff(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 12 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.toString("latin1", 0, 6))) return "image/gif";
  if (buf.length >= 12 && buf.toString("latin1", 4, 8) === "ftyp" && /^(avif|avis)$/.test(buf.toString("latin1", 8, 12))) return "image/avif";
  return null;
}

function getOnce(u, referer) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.request(u, {
      method: "GET", lookup: safeLookup, timeout: TIMEOUT_MS,
      headers: { "user-agent": "judgment-recorder/0.3 (+image import on student request)", accept: "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
        ...(referer ? { referer } : {}) },
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) { res.resume(); return resolve({ redirect: res.headers.location }); }
      if (res.statusCode !== 200) { res.resume(); return reject(new FetchError("http_" + res.statusCode, `이미지 사이트가 거절했어요(${res.statusCode})`)); }
      const declared = Number(res.headers["content-length"] || 0);
      if (declared > MAX_BYTES) { res.destroy(); return reject(new FetchError("too_big", "이미지가 너무 커요(12MB 초과)")); }
      const chunks = []; let n = 0;
      res.on("data", (c) => { n += c.length; if (n > MAX_BYTES) { res.destroy(); reject(new FetchError("too_big", "이미지가 너무 커요(12MB 초과)")); } else chunks.push(c); });
      res.on("end", () => resolve({ body: Buffer.concat(chunks), type: String(res.headers["content-type"] || "") }));
      res.on("error", reject);
    });
    const total = setTimeout(() => req.destroy(new FetchError("timeout", "이미지를 가져오는 데 시간이 너무 걸려요")), TIMEOUT_MS);
    req.on("timeout", () => req.destroy(new FetchError("timeout", "이미지를 가져오는 데 시간이 너무 걸려요")));
    req.on("error", (e) => { clearTimeout(total); reject(e instanceof FetchError ? e : new FetchError("network", "이미지를 가져오지 못했어요")); });
    req.on("close", () => clearTimeout(total));
    req.end();
  });
}

// 반환: { mime, data(Buffer), finalUrl }
export async function fetchImage(raw, { referer } = {}) {
  let u = checkUrl(raw);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const r = await getOnce(u, referer);
    if (r.redirect) {
      if (i === MAX_REDIRECTS) throw new FetchError("redirects", "이동이 너무 많은 주소예요");
      u = checkUrl(new URL(r.redirect, u).toString());
      continue;
    }
    const mime = sniff(r.body);
    if (!mime) throw new FetchError("not_image", /svg/i.test(r.type) ? "SVG는 가져올 수 없어요" : "가져온 내용이 이미지가 아니에요");
    return { mime, data: r.body, finalUrl: u.toString() };
  }
  throw new FetchError("redirects", "이동이 너무 많은 주소예요");
}
