// GET /api/history?p=Name&a=Alias... -> tours the player checked in for, in the selected range
// (&range=1d|1w|1m|90d|6m|1y|all, default 1m). Source is /snoop/data.json (tour rosters), not the
// public Ladderbux log, which truncates heavy players at ~150 rows and misses some leagues.
//
// Dec 25, 2026: /snoop/data.json is only as fresh as the last run of the box job that rebuilds it
// (playerx_build.py). That job stopped on Dec 19, 2026, so /find missed every tour after Dec 19 and
// showed SantaCat2 with 0 tours for the last month although SantaCat2 played several on Dec 24-25.
// Now, when the saved data is more than STALE_MIN minutes old, the tours from its last day through
// today are read live from the MyLeague calendars and TEAMS pages (same checked-in rule as the
// builder) and merged in, so results stay current even while that job is not running.
const LEAGUES = { diamondspaders: "Diamond Spaders", hardwood: "Just4Fun", teamtfriends: "Team T Friends", ams: "AMS", dagreathoudini: "da Great Houdini", fantasyspaders: "Fantasy Spaders" };
const RANGES = { "1d": [1, "1 day"], "1w": [7, "1 week"], "1m": [30, "1 month"], "90d": [90, "90 days"], "6m": [182, "6 months"], "1y": [365, "1 year"], all: [0, "All time"] };
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "public, max-age=60" } });

const CAL_URL = "https://www.myleague.com/pages/remote/tournamentCalendar.php";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120";
const STALE_MIN = 45;          // saved data older than this -> top up live
const LIVE_TTL = 300;          // re-read live tours at most every 5 min
const MAX_LIVE_DAYS = 34;      // MyLeague calendars only keep ~35 days
// canceled tours (spades-updater/hidden_tours.json), left out like playerx_build.py does
const HIDDEN = new Set(["11953885", "11954479", "11958920", "11960538", "11960547", "11959586", "11960543", "11961182", "11961183", "11959592", "11964357", "11966123"]);

function etYmd(d = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function etNow(d = new Date()) {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d)) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, min: (+p.hour % 24) * 60 + +p.minute };
}
function addDays(iso, n) {
  const p = iso.split("-").map(Number);
  return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5);
}

// "2026-12-19 20:02 ET" -> minutes since epoch (ET wall clock), or null
function updatedMinutes(s) {
  const m = /^(\d{4}-\d\d-\d\d) (\d\d):(\d\d)/.exec(String(s || ""));
  if (!m) return null;
  return Date.parse(m[1] + "T" + m[2] + ":" + m[3] + ":00Z") / 6e4;
}

// ---------------------------------------------------------------- live top-up
function unxml(s) {
  return s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function unhtml(s) { return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;/g, "'"); }

async function fetchCalendar(L, start, end) {
  const out = [];
  let d = start;
  while (d <= end) {
    let e = addDays(d, 9); if (e > end) e = end;
    const [sy, sm, sd] = d.split("-").map(Number), [ey, em, ed] = e.split("-").map(Number);
    const body = new URLSearchParams({ range: "daily", strLadder: L, DisplayCount: "300", page: "1", sort: "1", sd, sm, sy, ed, em, ey });
    let xml = null;
    for (let i = 0; i < 2 && xml === null; i++) {
      try {
        const r = await fetch(CAL_URL, { method: "POST", body, headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" } });
        const t = await r.text();
        if (r.ok && /<SQLResults/.test(t)) xml = t;
      } catch (err) { /* retry once */ }
    }
    if (xml === null) throw new Error("calendar unavailable " + L);
    const seen = new Set(out.map(t => t.id));
    for (const rec of xml.match(/<objRecord>[\s\S]*?<\/objRecord>/g) || []) {
      const f = {};
      for (const m of rec.slice(11, -12).matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)) f[m[1]] = unxml(m[2]).trim();
      const t = parseInt(f.time, 10), y = parseInt(f.year, 10), mo = parseInt(f.month, 10), dd = parseInt(f.day, 10);
      if ([t, y, mo, dd].some(Number.isNaN) || !f.tcount || seen.has(f.tcount)) continue;
      const date = `${y}-${String(mo + 1).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;   // month is 0-based in the feed
      if (date < start || date > end) continue;
      seen.add(f.tcount);
      out.push({ id: f.tcount, date, h: Math.floor(t / 100), m: t % 100, status: f.status || "" });
    }
    d = addDays(e, 1);
  }
  return out;
}

// Checked-in (= played) player names, same rule as playerx_build.py. null if no server answered.
async function fetchRoster(L, tid) {
  const order = (+tid < 10000000) ? ["plus2", "cgi6"] : ["cgi6", "plus2"];
  for (const s of order) {
    try {
      const r = await fetch(`https://${s}.igl.net/tourneysystem/players.php?tcount=${tid}&path=${L}`, { headers: { "User-Agent": UA } });
      const page = await r.text();
      const m = page.match(/\$\.parseJSON\('([\s\S]*?)'\);/);
      if (!m) continue;
      const d = JSON.parse(m[1].replace(/\\\\/g, "\x00").replace(/\\'/g, "'").replace(/\x00/g, "\\"));
      const names = [];
      for (const tm of d.teams || []) {
        if (!["yes", "y", "1", "true"].includes(String(tm.checkedin ?? "Yes").toLowerCase())) continue;
        for (const p of tm.players || []) {
          const str = String(p);
          const mm = str.match(/<strong>([\s\S]*?)<\/strong>/) || str.match(/\/profile\/([^/"\\]+)\//);
          const n = unhtml(mm ? mm[1] : str.replace(/<[^>]+>/g, "")).trim();
          if (n) names.push(n);
        }
      }
      return names;
    } catch (e) { continue; }
  }
  return null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
  }));
  return out;
}

// Live tours (with checked-in players) from 'start' through today. Returns {tours:[...], complete:bool}.
async function liveTours(start, today, nowMin) {
  const cache = caches.default;
  const ck = new Request(`https://history-live.local/v1/${start}/${today}`);
  try { const hit = await cache.match(ck); if (hit) return await hit.json(); } catch (e) {}
  const leagues = Object.keys(LEAGUES);
  const cals = await Promise.all(leagues.map(L => fetchCalendar(L, start, today).catch(() => null)));
  let complete = cals.every(c => c !== null);
  const jobs = [];
  cals.forEach((ts, li) => (ts || []).forEach(t => {
    const begun = t.date < today || t.h * 60 + t.m <= nowMin;
    if (begun && !HIDDEN.has(String(t.id))) jobs.push({ L: leagues[li], t });
  }));
  const tours = [];
  await mapLimit(jobs, 16, async ({ L, t }) => {
    const finished = t.status === "2" || t.date < addDays(today, -1);
    const rk = new Request(`https://history-roster.local/v1/${L}/${t.id}`);
    let names = null;
    if (finished) { try { const hit = await cache.match(rk); if (hit) names = await hit.json(); } catch (e) {} }
    if (names === null) {
      names = await fetchRoster(L, t.id);
      if (names === null) { complete = false; return; }
      if (finished) { try { await cache.put(rk, new Response(JSON.stringify(names), { headers: { "cache-control": "max-age=604800" } })); } catch (e) {} }
    }
    tours.push({ L, id: String(t.id), d: t.date, t: `${String(t.h).padStart(2, "0")}:${String(t.m).padStart(2, "0")}`, p: names });
  });
  const res = { tours, complete };
  if (complete) { try { await cache.put(ck, new Response(JSON.stringify(res), { headers: { "cache-control": "max-age=" + LIVE_TTL } })); } catch (e) {} }
  return res;
}

// Merge live tours into the saved data: a live roster replaces the saved one for the same league+tour.
function mergeLive(D, live) {
  const tours = (D.tours || []).map(t => t.slice());
  const players = {};
  for (const [k, P] of Object.entries(D.players || {})) players[k] = { n: P.n, t: (P.t || []).slice() };
  const at = new Map();
  tours.forEach((t, i) => at.set(t[0] + "|" + t[1], i));
  const replaced = new Set();
  const add = [];
  for (const lt of live) {
    const key = lt.L + "|" + lt.id;
    if (at.has(key)) { replaced.add(at.get(key)); add.push([at.get(key), lt]); }
    else { const i = tours.length; tours.push([lt.L, lt.id, lt.d, lt.t]); at.set(key, i); add.push([i, lt]); }
  }
  if (replaced.size) for (const P of Object.values(players)) P.t = P.t.filter(i => !replaced.has(i));
  for (const [i, lt] of add) {
    if (!lt.p.length) continue;
    for (const n of lt.p) {
      const k = n.toLowerCase();
      const P = players[k] || (players[k] = { n, t: [] });
      if (!P.t.includes(i)) P.t.push(i);
    }
  }
  return { ...D, tours, players };
}

export async function onRequestGet({ request, env }) {
  const sp = new URL(request.url).searchParams;
  const rk = RANGES[sp.get("range")] ? sp.get("range") : "1m", days = RANGES[rk][0];
  const names = [sp.get("p"), ...sp.getAll("a")].map(x => (x || "").trim()).filter(Boolean)
    .filter((v, i, a) => a.findIndex(y => y.toLowerCase() === v.toLowerCase()) === i).slice(0, 6);
  if (!names.length) return json({ error: "no name" }, 400);
  let D;
  try {
    const r = await env.ASSETS.fetch(new Request(new URL("/snoop/data.json", request.url)));
    if (!r.ok) throw new Error("bad asset");
    D = await r.json();
  } catch (e) {
    return json({ error: "no data" }, 503);
  }
  const now = etNow();
  const today = now.date;

  // live top-up when the saved data is stale
  let liveInfo = null;
  try {
    const um = updatedMinutes(D.updated);
    const nowMin = Date.parse(today + "T00:00:00Z") / 6e4 + now.min;
    const stale = um === null || nowMin - um > STALE_MIN || (D.to && D.to < today);
    if (stale) {
      let start = D.to && /^\d{4}-\d\d-\d\d$/.test(D.to) ? D.to : addDays(today, -1);
      const floor = addDays(today, -MAX_LIVE_DAYS);
      if (start < floor) start = floor;
      if (start <= today) {
        const lv = await liveTours(start, today, now.min);
        D = mergeLive(D, lv.tours);
        liveInfo = { from: start, tours: lv.tours.length, complete: lv.complete };
      }
    }
  } catch (e) { liveInfo = { error: String(e && e.message || e) }; }

  const requestedFrom = days ? addDays(today, -days) : (D.from || null);
  const cut = requestedFrom || "";
  const players = names.map(n => {
    const P = (D.players || {})[n.toLowerCase()];
    if (!P) return { q: n, name: null, leagues: {} };
    const per = {};
    (P.t || []).forEach(i => {
      const tr = (D.tours || [])[i];
      if (!tr || tr.length < 4) return;
      const L = tr[0], id = tr[1], d = tr[2], t = tr[3];
      if (cut && d < cut) return;
      if (d > today) return;
      (per[L] = per[L] || []).push({ id, d, t });
    });
    return { q: n, name: P.n, leagues: per };
  });
  let first = null, last = null;
  players.forEach(P => Object.values(P.leagues).forEach(ts => ts.forEach(t => { if (!first || t.d < first) first = t.d; if (!last || t.d > last) last = t.d; })));
  return json({
    leagues: D.leagues || LEAGUES,
    players,
    range: { key: rk, label: RANGES[rk][1], days, from: requestedFrom || D.from || first, to: today, first, last, coverFrom: D.from || null, coverTo: D.to || today, updated: D.updated || null },
    live: liveInfo
  });
}
