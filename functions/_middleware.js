// Site-wide registration gate: every page and API needs a valid ds_session (D1 sessions table),
// except the sign-up/login page, the auth API, and the few assets that page uses.
import { currentUser, renewSession } from "./_shared/auth.js";

const OPEN = [/^\/downloads\/Buzz(Christine|Judy|Dennis)-Windows\.zip$/, /^\/admin\/?$/, /^\/register(\.html)?\/?$/, /^\/api\/auth\//, /^\/dsaltbanner\.png$/, /^\/gc\.js$/, /^\/chat\/empty-bg\.(jpg|svg|png)$/, /^\/api\/count/,
  /^\/favicon\.ico$/, /^\/fonts\//, /^\/CNAME$/,
  // Public start pages (no login) + the assets they load.
  /^\/start2?(\.html)?\/?$/, /^\/start-2\/?$/,  // alias redirected to /start2/ by _redirects
 /^\/start2\/(index\.html)?$/, /^\/start2\/icons\//, /^\/icons\//,
    /^\/startb(\.html)?\/?$/, /^\/startb\/(index\.html)?$/,
  /^\/api\/live\/?$/, /^\/api\/startlayout\/?$/, /^\/start-icon-rows\.js$/, /^\/api\/img\/st[A-Za-z0-9_-]+$/, /^\/api\/startbuzz\/?$/, /^\/startbuzz\.js$/, /^\/buzz\.wav$/, /^\/buzz\.mp3$/, /^\/startmenu\.js$/, /^\/wxloc\.js$/, /^\/alerts\.js$/, /^\/alert-sounds\//, /^\/[^\/]+-ava\.png$/, /^\/avatars\.json$/, /^\/start-bg\.jpg$/, /^\/start-bg\//, /^\/start2-bg\.jpg$/, /^\/bing-today\.jpg$/,
  // Public blog (BadGuy) + its post data.
  /^\/blog\/?$/, /^\/blog\/(index\.html|posts\.json)$/];

// MAINTENANCE_MODE (Dec 12, 2026, Dennis: hide the whole site behind an Under Maintenance page for everyone but him).
// true  = every page and API returns the Under Maintenance page (503), except for the site owner's signed-in account.
// false = reopens the site to everyone (the old registration setting below still applies).
const MAINTENANCE_MODE = false; // Dec 14, 2026, Dennis: remove maintenance block. Set false to reopen the site to everyone
const MAINTENANCE = MAINTENANCE_MODE;
// Dennis's site accounts (lowercase). Any of these signed in sees the normal site during maintenance.
const OWNER_NAMES = ["ochwiay", "badguy", "badguy_duh"];

// Login page, login/session APIs, and assets the maintenance + login pages need.
// Sign-up POST (/api/auth/register) is intentionally not on this list.
// TEMPORARY: /ask + /api/ask open to everyone (no sign-in). Flip to false to put them back behind login.
const ASK_PUBLIC = true;
// REGISTRATION REQUIREMENT (Dec 11, 2026, Dennis: "for now, end the registration requirement").
// false = visitors can open every normal site page and public API without signing up or logging in.
// true  = restores the old gate (unregistered visitors are sent to /register).
// Accounts, sessions, /register and /api/auth/* are untouched either way. Admin (/admin, own password),
// owner-only APIs, and the private/group chat identity checks keep their own protection regardless.
const REQUIRE_REGISTRATION = true; // Dec 14, 2026, Dennis: "return to log in requirement" (restores the gate from before Dec 11).
const ASK_PUBLIC_PATHS = [/^\/ask\/?$/, /^\/ask\/index\.html$/, /^\/api\/ask\/?$/];
// Only what the owner needs to sign in on a fresh browser/device, plus the assets that login page loads.
// Sign-up (/api/auth/register), email confirmation and /admin are NOT open during maintenance.
const MAINT_OPEN = [
  ["GET", /^\/register(\.html)?\/?$/],
  // Auth endpoints only for the methods they actually handle: a GET they don't handle falls through to the home page.
  ["POST", /^\/api\/auth\/(login|logout|forgot)\/?$/],
  ["GET", /^\/api\/auth\/me\/?$/],
  // Assets the maintenance page and login page load. (No favicon.ico: the site has none, so it falls through to the home page.)
  ["ANY", /^\/dsaltbanner\.png$/], ["ANY", /^\/gc\.js$/], ["ANY", /^\/fonts\//],
  // START2 STAYS OPEN (Dec 12, 2026, Dennis: "do not prevent access to start2"). The /start2 page and everything it loads.
  // /start-2 and /start-2/ are redirected to /start2/ by _redirects.
  ["GET", /^\/start2(\/(index\.html)?)?\/?$/], ["GET", /^\/start-2\/?$/],
  ["GET", /^\/start2-bg\.jpg$/], ["GET", /^\/wxloc\.js$/], ["GET", /^\/start-icon-rows\.js$/],
  ["GET", /^\/icons\//],            // start2 icons, including any saved in its layout
  ["GET", /^\/api\/img\/[A-Za-z0-9_-]+$/], // uploaded icons saved in the start2 layout
  ["GET", /^\/api\/live\/?$/],     // tours + clock skew (HEAD is treated as GET)
  ["GET", /^\/api\/startlayout\/?$/], // saved icon layout (read only; saving stays behind maintenance)
];
function maintOpen(method, path) {
  const m = method === "HEAD" ? "GET" : method;
  return MAINT_OPEN.some(([mm, r]) => (mm === "ANY" || mm === m) && r.test(path));
}

const MAINT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Diamond Spaders — Under Maintenance</title>
<meta name="robots" content="noindex">
<style>
  html, body { margin:0; padding:0; background:#0a0a0a; color:#f3bf56; font-family:"Comic Sans MS","Comic Sans",cursive,sans-serif; }
  .wrap { max-width:1100px; margin:0 auto; min-height:100vh; display:flex; flex-direction:column; }
  .banner { width:100%; height:auto; max-height:160px; object-fit:contain; display:block; background:#0a0a0a; }
  .box { margin:48px auto; padding:36px 28px; max-width:560px; width:calc(100% - 40px); box-sizing:border-box; text-align:center;
         background:#120c08; border:2px solid #fbe646; border-radius:12px; }
  .spade { font-size:56px; line-height:1; color:#ffd84a; text-shadow:0 0 10px rgba(251,230,70,.5); }
  h1 { font-weight:700; color:#ffd84a; font-size:28px; margin:16px 0 10px; text-shadow:0 0 6px rgba(251,230,70,.55); }
  p { color:#c9a227; font-size:17px; font-weight:700; margin:0; letter-spacing:.02em; line-height:1.4; }
  a.signin { display:inline-block; margin-top:22px; color:#f3bf56; font-size:14px; }
</style>
</head>
<body>
<div class="wrap">
  <img class="banner" src="/dsaltbanner.png" alt="Diamond Spaders">
  <div class="box">
    <div class="spade">&#9824;</div>
    <h1>Under Maintenance</h1>
    <p>Diamond Spaders is currently under maintenance. Please check back later.</p>
    <a class="signin" href="/register?login=1" style="opacity:.45;font-size:12px;text-decoration:none">Sign in</a>
  </div>
</div>
</body>
</html>`;

// Controlled only by MAINTENANCE_MODE above, so a stray Pages env var can't quietly reopen the site.
function isMaintenance(env) {
  return MAINTENANCE;
}
// Accounts that see an "Under Construction" page instead of the site (lowercase).
const UNDER_CONSTRUCTION_USERS = [];
const UC_HTML = MAINT_HTML
  .replace("Undergoing Maintenance</title>", "Under Construction</title>")
  .replace("<h1>Under Maintenance</h1>", "<h1>Under Construction</h1>")
  .replace("Diamond Spaders is undergoing maintenance — back soon.", "This page is under construction — check back soon.")
  .replace('<a class="signin" href="/register?login=1" style="opacity:.45;font-size:12px;text-decoration:none">Sign in</a>', "");
function isUnderConstruction(user) {
  return !!(user && UNDER_CONSTRUCTION_USERS.includes(String(user.username || "").toLowerCase()));
}
function ucResponse(path) {
  const headers = { "Cache-Control": "no-store" };
  if (path.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "Under construction" }), {
      status: 503, headers: { ...headers, "Content-Type": "application/json" } });
  }
  return new Response(UC_HTML, { status: 200, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
}
function isOwner(user) {
  return !!(user && OWNER_NAMES.includes(String(user.username || "").trim().toLowerCase()));
}
function maintResponse(path) {
  const headers = { "Cache-Control": "no-store", "Retry-After": "3600" };
  if (path.startsWith("/api/")) {
    return new Response(JSON.stringify({ ok: false, error: "Under maintenance" }), {
      status: 503, headers: { ...headers, "Content-Type": "application/json" },
    });
  }
  return new Response(MAINT_HTML, {
    status: 503, headers: { ...headers, "Content-Type": "text/html; charset=utf-8" },
  });
}
// Hide the Sign up tab on /register while maintenance is on (login stays available).
async function hideSignup(res) {
  const ct = res.headers.get("Content-Type") || "";
  if (!ct.includes("text/html")) return res;
  let html = await res.text();
  if (!html.includes('id="tab-signup"')) return new Response(html, res);
  const inject = `<script>
(function(){
  var su=document.getElementById("tab-signup"), sg=document.getElementById("signup");
  var li=document.getElementById("tab-login"), lg=document.getElementById("login");
  if(su){ su.className="hide"; su.onclick=null; }
  if(sg) sg.className="hide";
  if(li) li.className="on";
  if(lg) lg.className="";
  var tabs=document.querySelector(".tabs");
  if(tabs && !document.getElementById("su-paused")){
    var n=document.createElement("p");
    n.id="su-paused"; n.className="small note";
    n.textContent="Sign-up is paused while the site is under maintenance.";
    tabs.parentNode.insertBefore(n, tabs);
  }
})();
</script>`;
  if (html.includes("</body>")) html = html.replace("</body>", inject + "</body>");
  else html += inject;
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "no-store");
  return new Response(html, { status: res.status, headers });
}
async function passWithRenew(ctx, request, env, next) {
  const res = await next();
  try {
    const c = await renewSession(request, env);
    if (c) { const r = new Response(res.body, res); r.headers.append("Set-Cookie", c); return r; }
  } catch (e) { console.error("renew", e); }
  return res;
}

export async function onRequest(ctx) {
  const { request, env, next } = ctx;
  const url = new URL(request.url);
  const path = decodeURIComponent(url.pathname);

  // Server-to-server bypass for our own backup jobs (secret header, never sent to browsers).
  // Disabled while maintenance is on so nothing but the owner can read the site.
  const svc = request.headers.get("X-DS-Service");
  if (!isMaintenance(env) && svc && env.SERVICE_TOKEN && svc === env.SERVICE_TOKEN) return next();

  if (isMaintenance(env)) {
    if (maintOpen(request.method, path)) {
      const res = await next();
      if (/^\/register(\.html)?\/?$/.test(path)) return hideSignup(res);
      return res;
    }
    let user = null;
    try { if (env.DB) user = await currentUser(request, env); } catch (e) { console.error("gate", e); }
    if (isOwner(user)) return passWithRenew(ctx, request, env, next);
    return maintResponse(path);
  }

  // Under-construction accounts are blocked everywhere, public pages included,
  // except sign-in/out and the few assets the Under Construction page uses.
  if ((request.headers.get("Cookie") || "").includes("ds_session") && !maintOpen(request.method, path)) {
    let ucUser = null;
    try { if (env.DB) ucUser = await currentUser(request, env); } catch (e) { console.error("uc", e); }
    if (isUnderConstruction(ucUser)) return ucResponse(path);
  }
  if (OPEN.some((r) => r.test(path))) return next();
  // TEMPORARY (Nov 27, 2026, Dennis): /ask works without signing in. To restore the login gate, set ASK_PUBLIC = false.
  // ask.js still reads the session cookie itself, so a signed-in visitor's "my/me/I" is their account; it rate-limits per IP.
  if (ASK_PUBLIC && ASK_PUBLIC_PATHS.some((r) => r.test(path))) return next();
  let user = null;
  try { if (env.DB) user = await currentUser(request, env); } catch (e) { console.error("gate", e); }
  if (isUnderConstruction(user)) return ucResponse(path);
  if (user) return passWithRenew(ctx, request, env, next);
  if (!REQUIRE_REGISTRATION) return next();
  if (path.startsWith("/api/")) {
    return new Response(JSON.stringify({ error: "Registration required", login: "/register" }), {
      status: 401, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  const back = url.pathname + url.search;
  return new Response(null, { status: 302, headers: {
    Location: "/register?gate=1&next=" + encodeURIComponent(back), "Cache-Control": "no-store" } });
}
