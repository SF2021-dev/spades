// "Extract from link" icon for the /start and /start2 edit pages.
// GET /api/extract-icon?url=<linked page>  -> a screenshot of that page (same-origin image bytes; the editor
//   cover-crops it on a canvas into the 128x128 PNG icon and stores it like an uploaded icon).
// Providers (free, no key), in order:
//   1. WordPress mShots  https://s0.wp.com/mshots/v1/<encoded url>?w=600&h=600   (600x600 JPEG; sharp, fully rendered)
//      While the shot is still being made it answers 307 -> /mshots/v1/default (the "Generating Preview" GIF), so
//      redirects are NOT followed; we wait briefly and ask again. Needs a WordPress-style User-Agent (else 403).
//   2. thum.io          https://image.thum.io/get/width/600/noanimate/<url>     (600x600 PNG)
//   3. microlink        https://api.microlink.io/?url=<encoded url>&screenshot=true&meta=false&embed=screenshot.url
//      (2560x1600 PNG, sharp, but the free anonymous limit is only 5 requests a day, so it is the last resort)
// A GIF, a tiny/placeholder body, or a non-image answer is never returned.
// SSRF guards: http/https only, default ports, no IP literals / private or internal names.
// The site-wide login gate (functions/_middleware.js) applies to this path like every other API.
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const MSHOTS_UA = "WordPress.com";
const MAX_IMG = 8 * 1024 * 1024;
const MIN_BYTES = 1500;

function safeUrl(v) {
  let raw = String(v || "").trim();
  if (raw && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = "https://" + raw.replace(/^\/+/, "");
  let u; try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || (u.port && u.port !== "80" && u.port !== "443")) return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return null;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain)$/.test(h)) return null;
  u.hash = "";
  // mShots keeps a separate (sometimes blank) capture for the bare "/" form, e.g. https://www.amazon.com/ came back all white.
  if (u.pathname === "/" && !u.search) return { href: u.origin };
  return u;
}

function imageType(b) {
  if (!b || b.length < 8) return "";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  const sig = String.fromCharCode(...b.slice(0, 12));
  if (sig.startsWith("GIF8")) return "image/gif";
  if (sig.slice(8, 12) === "WEBP") return "image/webp";
  return "";
}

function pixelSize(b, type) {
  const be16 = (o) => (b[o] << 8) | b[o + 1], be32 = (o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const le16 = (o) => b[o] | (b[o + 1] << 8);
  try {
    if (type === "image/png") return [be32(16), be32(20)];
    if (type === "image/gif") return [le16(6), le16(8)];
    if (type === "image/jpeg") {
      let o = 2;
      while (o + 9 < b.length) {
        if (b[o] !== 0xff) { o++; continue; }
        const m = b[o + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [be16(o + 7), be16(o + 5)];
        o += 2 + be16(o + 2);
      }
    }
  } catch {}
  return [0, 0];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One request to a provider. Returns { status, location, body } or null on network error / timeout.
async function fetchOnce(url, ua, timeout) {
  let r;
  try { r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeout), headers: { "User-Agent": ua, "Accept": "image/*,*/*;q=0.5" } }); }
  catch { return null; }
  const location = r.headers.get("Location") || "";
  if (!r.ok || !r.body) { try { r.body && r.body.cancel(); } catch {} return { status: r.status, location, body: null }; }
  if (Number(r.headers.get("content-length") || 0) > MAX_IMG) { try { r.body.cancel(); } catch {} return { status: r.status, location, body: null }; }
  const reader = r.body.getReader(), parts = []; let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX_IMG) { try { reader.cancel(); } catch {} return { status: r.status, location, body: null }; }
      parts.push(value);
    }
  } catch { return null; }
  const b = new Uint8Array(n); let o = 0; for (const p of parts) { b.set(p, o); o += p.length; }
  return { status: r.status, location, body: b };
}

// A real screenshot: PNG/JPEG/WebP (never GIF, which is mShots' placeholder), big enough, at least 200px on each side.
function realShot(body) {
  if (!body || body.length < MIN_BYTES) return null;
  const type = imageType(body);
  if (!type || type === "image/gif") return null;
  const [w, h] = pixelSize(body, type);
  if (w && h && (w < 200 || h < 200)) return null;
  // A 600x600 capture of a blank (all white) page compresses to ~6.5 KB; real pages are well above 10 KB.
  const blank = !!(w && h && w * h >= 160000 && body.length < 9000);
  return { body, type, w, h, blank };
}

async function mshots(site, deadline) {
  const url = "https://s0.wp.com/mshots/v1/" + encodeURIComponent(site.href) + "?w=600&h=600";
  for (let i = 0; i < 8 && Date.now() < deadline; i++) {
    const r = await fetchOnce(url, MSHOTS_UA, Math.min(10000, Math.max(1000, deadline - Date.now())));
    if (r && r.status === 200) { const s = realShot(r.body); if (s) return s; }
    // 307 -> /mshots/v1/default means "still generating"; anything else is a failure, move on to the next provider.
    if (r && !(r.status >= 300 && r.status < 400) && r.status !== 200) return null;
    await sleep(1500);
  }
  return null;
}

async function thum(site, deadline) {
  const left = deadline - Date.now();
  if (left < 2000) return null;
  const r = await fetchOnce("https://image.thum.io/get/width/600/noanimate/" + site.href, BROWSER_UA, Math.min(14000, left));
  return r && r.status === 200 ? realShot(r.body) : null;
}

async function microlink(site, deadline) {
  const left = deadline - Date.now();
  if (left < 2000) return null;
  const r = await fetchOnce("https://api.microlink.io/?url=" + encodeURIComponent(site.href) + "&screenshot=true&meta=false&embed=screenshot.url", BROWSER_UA, Math.min(12000, left));
  return r && r.status === 200 ? realShot(r.body) : null;
}

export async function onRequestGet({ request }) {
  try { return await screenshot(request); }
  catch { return Response.json({ error: "Couldn't take a screenshot of that link" }, { status: 404 }); }
}

async function screenshot(request) {
  const site = safeUrl(new URL(request.url).searchParams.get("url"));
  if (!site) return Response.json({ error: "Enter a valid web address, like https://example.com" }, { status: 400 });
  const start = Date.now();
  const chain = [[mshots, start + 16000, "mshots"], [thum, start + 26000, "thum.io"], [microlink, start + 34000, "microlink"]];
  let blankShot = null; // a blank-looking capture, used only if no provider gives a better one
  for (const [fn, deadline, name] of chain) {
    let s = null;
    try { s = await fn(site, deadline); } catch { s = null; }
    if (s && s.blank) { blankShot = blankShot || { s, name }; continue; }
    if (s) {
      return new Response(s.body, { headers: { "Content-Type": s.type, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox", "X-Screenshot-Provider": name, "X-Screenshot-Size": s.w + "x" + s.h } });
    }
  }
  if (blankShot) {
    const s = blankShot.s;
    return new Response(s.body, { headers: { "Content-Type": s.type, "Cache-Control": "private, max-age=600", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox", "X-Screenshot-Provider": blankShot.name, "X-Screenshot-Size": s.w + "x" + s.h } });
  }
  return Response.json({ error: "Couldn't take a screenshot of that link" }, { status: 404 });
}
