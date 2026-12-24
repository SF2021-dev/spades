// "Extract from link" icon for the /start and /start2 edit pages.
// GET /api/extract-icon?url=<linked page>  -> the best icon image of that page (same-origin bytes, so the editor can
//   resize it on a canvas and store it like an uploaded icon).
// Order: apple-touch-icon (largest) > web app manifest icons > <link rel=icon / shortcut icon> (largest, incl. SVG)
//   > /favicon.ico > og:image / twitter:image > Google favicon service (sz=128) / DuckDuckGo icons.
// Among the icons found, the largest (by pixels) one that is at least 128px wins; small ones are upgraded from the favicon services when those have a bigger copy.
// SSRF guards: http/https only, default ports, no IP literals / private or internal names, manual redirects (re-checked), size + time limits.
// The site-wide login gate (functions/_middleware.js) applies to this path like every other API.
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const MAX_HTML = 512 * 1024, MAX_IMG = 4 * 1024 * 1024;

function safeUrl(v, base) {
  let raw = String(v || "").trim();
  if (!base && raw && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = "https://" + raw.replace(/^\/+/, "");
  let u; try { u = new URL(raw, base); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || (u.port && u.port !== "80" && u.port !== "443")) return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return null;
  if (/(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain)$/.test(h)) return null;
  return u;
}
async function get(url, { max, accept, timeout = 6000, keepPartial = false }) {
  let u = typeof url === "string" ? safeUrl(url) : url;
  for (let hop = 0; u && hop < 5; hop++) {
    let r;
    try { r = await fetch(u.href, { redirect: "manual", signal: AbortSignal.timeout(timeout), headers: { "User-Agent": BROWSER_UA, "Accept": accept || "*/*", "Accept-Language": "en-US,en;q=0.8" } }); }
    catch { return null; }
    if (r.status >= 300 && r.status < 400) { const loc = r.headers.get("Location"); try { r.body && r.body.cancel(); } catch {} u = loc ? safeUrl(loc, u) : null; continue; }
    if (!r.ok || !r.body) { try { r.body && r.body.cancel(); } catch {} return null; }
    // Oversized pages: keepPartial still reads the start of the body (the <head> with the icon links).
    if (Number(r.headers.get("content-length") || 0) > max && !keepPartial) { try { r.body.cancel(); } catch {} return null; }
    const reader = r.body.getReader(), parts = []; let n = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (n + value.length > max) {
          if (!keepPartial) { try { reader.cancel(); } catch {} return null; }
          parts.push(value.subarray(0, max - n)); n = max;
          try { reader.cancel(); } catch {}
          break;
        }
        n += value.length; parts.push(value);
      }
    } catch {
      // Dropped connection / timeout: use what arrived so far for pages, otherwise fall through to the next candidate.
      try { reader.cancel(); } catch {}
      if (!(keepPartial && n > 0)) return null;
    }
    const b = new Uint8Array(n); let o = 0; for (const p of parts) { b.set(p, o); o += p.length; }
    return { url: u.href, type: (r.headers.get("content-type") || "").toLowerCase(), body: b };
  }
  return null;
}
const text = (b) => new TextDecoder().decode(b);
const attr = (tag, name) => { const m = new RegExp(`\\s${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>]+)`, "i").exec(tag); if (!m) return null; let v = m[1]; if (/^["']/.test(v)) v = v.slice(1, -1); return v.replace(/&amp;/g, "&").trim(); };
const sizeOf = (s) => { let best = 0; for (const m of String(s || "").matchAll(/(\d+)x(\d+)/gi)) best = Math.max(best, +m[1], +m[2]); return /any/i.test(s || "") ? Math.max(best, 512) : best; };

function imageType(b, type) {
  if (!b || b.length < 8) return "";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  const sig = String.fromCharCode(...b.slice(0, 12));
  if (sig.startsWith("GIF8")) return "image/gif";
  if (sig.slice(8, 12) === "WEBP") return "image/webp";
  if (b[0] === 0 && b[1] === 0 && (b[2] === 1 || b[2] === 2) && b[3] === 0) return "image/x-icon";
  const head = text(b.slice(0, 1024)).toLowerCase();
  if (head.includes("<svg")) return "image/svg+xml";
  return "";
}

async function candidates(site) {
  const page = await get(site, { max: MAX_HTML, accept: "text/html,application/xhtml+xml", keepPartial: true });
  const html = page ? text(page.body) : "", base = page ? page.url : site.href;
  const apple = [], icons = [], social = []; let manifest = null;
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const rel = (attr(tag, "rel") || "").toLowerCase().split(/\s+/), href = attr(tag, "href");
    if (!href || /^data:/i.test(href)) continue;
    const u = safeUrl(href, base); if (!u) continue;
    const svg = /svg/i.test((attr(tag, "type") || "") + u.pathname), size = sizeOf(attr(tag, "sizes"));
    if (rel.includes("manifest")) manifest = u.href;
    else if (rel.some((r) => r.startsWith("apple-touch-icon"))) apple.push({ src: u.href, rank: 1, size: size || 180 });
    else if (rel.includes("icon")) icons.push({ src: u.href, rank: 3, size: svg ? Math.max(size, 512) : size });
  }
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const k = (attr(tag, "property") || attr(tag, "name") || "").toLowerCase();
    if (k === "og:image" || k === "og:image:url" || k === "og:image:secure_url" || k === "twitter:image" || k === "twitter:image:src") {
      const c = attr(tag, "content"); if (!c || /^data:/i.test(c)) continue;
      const u = safeUrl(c, base); if (u) social.push({ src: u.href, rank: 5, size: 0 });
    }
  }
  const man = [];
  const mf = await get(manifest || new URL("/manifest.json", base).href, { max: 256 * 1024, accept: "application/manifest+json,application/json", timeout: 4000 });
  if (mf) { try {
    for (const ic of (JSON.parse(text(mf.body)).icons || []).slice(0, 40)) {
      if (!ic || !ic.src || /^data:/i.test(ic.src)) continue;
      const u = safeUrl(ic.src, mf.url); if (!u) continue;
      const svg = /svg/.test(ic.type || u.pathname);
      man.push({ src: u.href, rank: 2, size: svg ? Math.max(sizeOf(ic.sizes), 512) : sizeOf(ic.sizes) });
    }
  } catch {} }
  if (!apple.length) apple.push({ src: new URL("/apple-touch-icon.png", base).href, rank: 1, size: 180, guess: true });
  const bySize = (a, b) => b.size - a.size;
  apple.sort(bySize); man.sort(bySize); icons.sort(bySize);
  const fav = [{ src: new URL("/favicon.ico", base).href, rank: 4, size: 0 }];
  if (new URL(base).origin !== site.origin) fav.push({ src: new URL("/favicon.ico", site.origin).href, rank: 4, size: 0 });
  const h = new URL(base).hostname;
  const hosts = [...new Set([h, site.hostname.toLowerCase()])];
  const services = [];
  for (const x of hosts) {
    services.push({ src: "https://www.google.com/s2/favicons?domain=" + encodeURIComponent(x) + "&sz=128", rank: 6, size: 128, service: true });
    services.push({ src: "https://icons.duckduckgo.com/ip3/" + encodeURIComponent(x) + ".ico", rank: 7, size: 0, service: true });
  }
  const seen = {}, out = [];
  for (const c of apple.concat(man, icons, fav, social, services)) { if (seen[c.src]) continue; seen[c.src] = 1; out.push(c); }
  return out;
}

// Pixel size of an image (largest frame for ICO); 512 for SVG; 0 if unknown.
function pixelSize(b, type) {
  const be16 = (o) => (b[o] << 8) | b[o + 1], be32 = (o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const le16 = (o) => b[o] | (b[o + 1] << 8), le24 = (o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
  try {
    if (type === "image/svg+xml") return 512;
    if (type === "image/png") return Math.max(be32(16), be32(20));
    if (type === "image/gif") return Math.max(le16(6), le16(8));
    if (type === "image/x-icon") {
      const n = le16(4); let best = 0;
      for (let i = 0; i < n && 6 + i * 16 + 8 <= b.length; i++) { const o = 6 + i * 16; best = Math.max(best, b[o] || 256, b[o + 1] || 256); }
      return best;
    }
    if (type === "image/webp") {
      const kind = String.fromCharCode(...b.slice(12, 16));
      if (kind === "VP8X") return Math.max(le24(24) + 1, le24(27) + 1);
      if (kind === "VP8L") { const v = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24); return Math.max((v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1); }
      if (kind === "VP8 ") return Math.max(le16(26) & 0x3fff, le16(28) & 0x3fff);
    }
    if (type === "image/jpeg") {
      let o = 2;
      while (o + 9 < b.length) {
        if (b[o] !== 0xff) { o++; continue; }
        const m = b[o + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return Math.max(be16(o + 5), be16(o + 7));
        o += 2 + be16(o + 2);
      }
    }
  } catch {}
  return 0;
}
const GOOD = 128; // icons this big (or SVG) look crisp when saved as the 128px editor icon

export async function onRequestGet({ request }) {
  try { return await extract(request); }
  catch { return Response.json({ error: "Couldn't find an icon for that link" }, { status: 404 }); }
}

async function extract(request) {
  const q = new URL(request.url).searchParams;
  const site = safeUrl(q.get("url"));
  if (!site) return Response.json({ error: "Enter a valid web address, like https://example.com" }, { status: 400 });
  const list = await candidates(site);
  const started = Date.now();
  let best = null, bestSite = null; // best: largest usable icon; bestSite: largest icon that came from the site itself
  for (const c of list.slice(0, 16)) {
    if (Date.now() - started > 15000) break;
    const r = await get(c.src, { max: MAX_IMG, accept: "image/*,*/*;q=0.5", timeout: 5000 });
    if (!r) continue;
    const type = imageType(r.body, r.type);
    if (!type) continue;
    if (r.body.length < 70 && !c.service) continue;   // empty / placeholder responses
    const px = pixelSize(r.body, type);
    const cand = { body: r.body, type, src: c.src, px, rank: c.rank, service: !!c.service };
    if (c.rank === 5 && bestSite) continue;          // og:image / twitter:image only when the site has no icon at all
    if (!best || px > best.px) best = cand;
    if (!c.service && c.rank !== 5 && (!bestSite || px > bestSite.px)) bestSite = cand;
    if (best.px >= GOOD && (!c.service || best.px >= GOOD)) { if (!c.service || bestSite) break; }
  }
  // A small site icon stays preferred over an equally small service copy; a bigger service copy wins.
  if (bestSite && best && best.service && best.px <= bestSite.px) best = bestSite;
  if (bestSite && best && best.service && bestSite.px >= GOOD) best = bestSite;
  if (best) {
    return new Response(best.body, { headers: { "Content-Type": best.type, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "X-Icon-Source": best.src.slice(0, 300), "X-Icon-Pixels": String(best.px) } });
  }
  return Response.json({ error: "Couldn't find an icon for that link" }, { status: 404 });
}
