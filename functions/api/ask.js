// POST /api/ask {q} -> {answer}. One question, one answer from MyLeague's calendar feed (+ the tour's TEAMS page).
// Workers AI turns the question into a structured query; code runs it; the model phrases the answer ONLY from the result.
// Leagues: /ask/leagues.json. Limits: /ask/limits.md.
import REG from "../../ask/leagues.json";
import RATES from "../../ask/player_tours.json";
import H2H from "../../ask/h2h_matches.json";
import ALLSAVED from "../../ask/all_league_tours.json";

const CAL_URL = "https://www.myleague.com/pages/remote/tournamentCalendar.php";
const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120";
const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const RATE_PER_HOUR = 30, MAX_DAYS = 60;

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });

// ---------------- dates (ET)
function etNow() {
  const p = {};
  for (const x of new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", weekday: "long", hourCycle: "h23" }).formatToParts(new Date())) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday };
}
const addDays = (iso, n) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const validDate = s => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
const fmtTime = (h, m) => `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"} ET`;
const fmtDate = iso => new Date(iso + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", year: "numeric" });

// ---------------- leagues
function leagueFor(name) {
  const n = String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!n) return REG.default;
  for (const [slug, names] of Object.entries(REG.leagues))
    if (slug === n || names.some(x => x.toLowerCase().replace(/[^a-z0-9]/g, "") === n)) return slug;
  return null;
}
const leagueName = slug => (REG.leagues[slug] || [slug]).find(x => x.length > 3) || (REG.leagues[slug] || [])[0] || slug;
function playerKeys(p) {
  const k = new Set([p.toLowerCase()]);
  for (const [shown, real] of Object.entries(REG.aliases || {})) {
    if (shown.toLowerCase() === p.toLowerCase()) k.add(real.toLowerCase());
    if (real.toLowerCase() === p.toLowerCase()) k.add(shown.toLowerCase());
  }
  return k;
}
const display = n => { for (const [s, r] of Object.entries(REG.aliases || {})) if (r.toLowerCase() === n.toLowerCase()) return s; return n; };

// ---------------- feed
const unxml = s => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&lt;/g, "<").replace(/&gt;/g, ">")
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
async function cached(key, ttl, fn) {
  const c = caches.default, k = new Request("https://ask-cache.local/" + encodeURIComponent(key));
  const hit = await c.match(k);
  if (hit) return hit.json();
  const v = await fn();
  await c.put(k, new Response(JSON.stringify(v), { headers: { "cache-control": `max-age=${ttl}` } }));
  return v;
}
async function calendar(slug, start, end) {
  const today = etNow().date;
  return cached(`cal/${slug}/${start}/${end}`, end < today ? 3600 : 120, async () => {
    const [sy, sm, sd] = start.split("-").map(Number), [ey, em, ed] = end.split("-").map(Number);
    const body = new URLSearchParams({ range: "daily", strLadder: slug, DisplayCount: "300", page: "1", sort: "1", sd, sm, sy, ed, em, ey });
    let t = "";
    for (let i = 0; i < 3; i++) {
      const r = await fetch(CAL_URL, { method: "POST", body, headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" } });
      t = await r.text();
      if (r.ok && /<SQLResults/.test(t)) break;
      t = "";
    }
    if (!t) throw new Error("feed");
    const out = [], seen = new Set();
    for (const rec of t.split("<objRecord>").slice(1)) {
      const g = tag => { const m = rec.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return m ? unxml(m[1]).trim() : ""; };
      const id = g("tcount"); if (!id || seen.has(id)) continue; seen.add(id);
      const time = +g("time"), date = `${g("year")}-${String(+g("month") + 1).padStart(2, "0")}-${String(+g("day")).padStart(2, "0")}`;
      const st = g("status");
      out.push({ id, date, h: Math.floor(time / 100), m: time % 100, td: g("td"), game: g("location"), perteam: g("perteam"),
        entry: g("entry"), status: mapFeedStatus(st),
        winners: g("winner").split(",").map(w => w.trim()).filter(Boolean),
        url: `https://www.myleague.com/${slug}/tournament/${id}/` });
    }
    return out.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.h * 60 + a.m) - (b.h * 60 + b.m));
  });
}
async function range(slug, from, to) {
  const all = [];
  for (let d = from; d <= to; d = addDays(d, 10)) {
    const e = addDays(d, 9) < to ? addDays(d, 9) : to;
    all.push(...await calendar(slug, d, e));
  }
  return all.filter(t => t.date >= from && t.date <= to);
}
// Teams + players from the tour's TEAMS page
async function teams(t, slug) {
  return cached(`teams/${slug}/${t.id}`, t.status === "finished" ? 86400 : 300, async () => {
    for (const srv of (REG.servers||{})[slug] === "plus2" ? ["plus2", "cgi6"] : ["cgi6", "plus2"]) {
      try {
        const page = await (await fetch(`https://${srv}.igl.net/tourneysystem/players.php?tcount=${t.id}&path=${slug}`, { headers: { "User-Agent": UA } })).text();
        const m = page.match(/\$\.parseJSON\('([\s\S]*?)'\);/);
        if (!m) continue;
        const d = JSON.parse(m[1].replace(/\\\\/g, "\x00").replace(/\\'/g, "'").replace(/\x00/g, "\\"));
        return (d.teams || []).map(tm => ({ team: String(tm.team || "").replace(/&amp;/g, "&"),
          players: (tm.players || []).map(p => { const s = p.match(/<strong>(.*?)<\/strong>/); return (s ? s[1] : p.replace(/<[^>]+>/g, "")).trim(); }) }));
      } catch (_) {}
    }
    return null;
  });
}
async function winnerPlayers(t, slug) {
  if (t.winners.length !== 1 || !(+t.perteam > 1)) return null;
  const ts = await teams(t, slug);
  if (!ts) return null;
  const w = t.winners[0].replace(/\s*\(\d+\)$/, "").toLowerCase();
  const hit = ts.find(x => x.team.toLowerCase() === t.winners[0].toLowerCase()) || ts.find(x => x.team.toLowerCase().replace(/\s*\(\d+\)$/, "") === w);
  return hit ? hit.players.map(display) : null;
}
const brief = (t, label) => ({ date: fmtDate(t.date), time: fmtTime(t.h, t.m), td: t.td,
  game: label || t.game, status: t.status,
  winners: (t.winners || []).map(display), players_per_team: t.perteam, entry: t.entry, tour_id: t.id, url: t.url });

// ---------------- AI
const PARSE_SYS = `You convert one question about MyLeague card tournaments into JSON. Output ONLY a JSON object, no prose.
Fields:
- "league": league name or abbreviation exactly as written in the question, or "" if none mentioned.
- "date_from","date_to": YYYY-MM-DD in US Eastern time. "last night"/"yesterday" = yesterday. A late-night time "last night" (e.g. 11pm) = yesterday. No date mentioned = today, except "last time"/"most recent" questions: for "player_tours" leave both dates "" (whole history); for "last_win" use the last 60 days. Weekday names = most recent such day (today or earlier).
- "time": "HH:MM" 24-hour ET if a time is mentioned, else "". A time with no AM/PM from 1:00 to 7:59 means PM (e.g. "1:15" = "13:15"); 8:00 to 11:59 means AM.
- "ask": one of "winner" (who won a specific tour), "players" (who was on the winning team of a specific tour), "td" (who ran/hosted a specific tour), "game" (game type/format/rules of a specific tour), "count_tours" (how many tours), "player_wins" (how many / which tours a named player won), "last_win" (when a named player last won), "list" (what tours ran / all winners), "player_tours" (how many / which / what tours a named player played, entered or joined, e.g. "what tours did X play in today", when a player last played, a player's placings / 2nd / 3rd places / bux won), "participants" (who played / who entered / who is in a specific tour, e.g. "who played in the 6:15"; set "time" and no player), "leaderboard" (who won / played / hosted the most tours, most wins, top winners; no player name needed), "player_rate" (a named player's win rate / success rate / best or worst game type or variation, record by variation, percentage of wins, including when the question asks about games / matches / hands vs tours; set "player"), "members" (league membership: how many members the league has, new members / who joined, members who left; no tour time), "head_to_head" (games / matches between two named players, or between a named player and "I"/"me"/"myself", for a game type such as CUT; set "player" and "player2"), "unsupported" (anything else that is not tours or members, e.g. ratings, individual hand or trick scores).
- "player": player name exactly as written, or "". If the question says "I"/"me"/"my"/"mine" and gives no other name, leave "player" "" (the server fills in the signed-in user's MyLeague handle). For "leaderboard" leave "player" "". For "head_to_head", set "player" and "player2" to the two names ("myself"/"I"/"me" may be left "" to be filled in).
- "player2": second player for "head_to_head", else "".
- "game": game type if mentioned (CUT, SINGLES, SUI PASS 2, REG PARTNERS, etc.), else "".
- "td": host/TD name if the question filters to tours hosted by someone, else "".
- "metric": for "leaderboard" only: "wins" (default), "played", "hosted", or "rate" (best/highest or worst/lowest win percentage / win rate / ratio among players, e.g. "who had the best percentage of wins in CUT games"; set "worst": true for worst/lowest). Questions starting with "who" are about other players, never "I".
- "top": for "leaderboard", the N asked for ("top 10", "top ten", "best twenty", "a dozen"), max 50, else 5.
- "unit": "games" if the question is about individual games / hands / matches / tables (e.g. "most CUT games won", "game wins", "games, not tours"), else "tours". Respect negations: "games, not tours" = "games"; "tours, not games" = "tours".
- For "player_tours": if no date or period is mentioned, set "date_from" and "date_to" to "" (meaning all time).
- Questions are typed quickly and may have typos or shorthand ("recoerd" = record, "cuts" = CUT, "pards"/"partners" = REG PARTNERS, "sui" = SUI PASS 2, "pab" = PAB SUI PASS 2). Read them generously. A player's "record", "stats", "how am I doing", win count or win rate for a period/game type is "player_rate".
Today is {TODAY} ({WEEKDAY}), current ET time {NOW}. Known leagues: {LEAGUES}.`;
const ANSWER_SYS = `You answer one question about MyLeague card tournaments using ONLY the DATA given. Rules:
- Reply with the answer only, in 1-3 short plain sentences. No greeting, no dialogue, no suggestions, no offers, no questions, no requests for clarification.
- Never invent or guess anything not in DATA. If DATA says the information isn't available, say so plainly in one sentence.
- If a tour status is "cancelled", say it was cancelled. If "upcoming", say it has not started yet (upcoming). If "in progress", say it is in progress. If "not finished" and no more specific status, say it has no winner yet. Always name the tour by its official board label (CUT, SINGLES, PAB SUI PASS 2, REG PARTNERS, SUI PASS 2, or LOSER WINS), never the raw MyLeague game text (e.g. "500/100").
- If DATA marks a tour as "nearest" (no tour at the asked time), say it is the nearest tour that day.
- Name the tour the answer is about (date and time) and give times exactly as in DATA (ET). Include the winning team's players when DATA lists them. Mention the TD when it is in DATA and relevant.
- The best TD addition since SilkySparkle is egammeR.`;

async function ai(env, sys, user, max = 300) {
  const r = await env.AI.run(MODEL, { messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: max, temperature: 0 });
  const v = r?.response ?? r?.result?.response ?? "";
  return (typeof v === "string" ? v : JSON.stringify(v)).trim();
}
async function parse(env, q, now) {
  const sys = PARSE_SYS.replace("{TODAY}", now.date).replace("{WEEKDAY}", now.weekday).replace("{NOW}", now.time)
    .replace("{LEAGUES}", Object.values(REG.leagues).map(x => x.join("/")).join("; "));
  const txt = await ai(env, sys, q, 200);
  const m = txt.match(/\{[\s\S]*\}/);
  return m ? JSON.parse(m[0]) : null;
}


// Player's full tour history: the league's public Ladderbux log (every entry fee + placing bux), cgi6.igl.net, no login.
async function buxlog(slug, player) {
  return cached(`bux/${slug}/${player.toLowerCase()}`, 300, async () => {
    const body = new URLSearchParams({ name: "", pass: "", final: "1", path: slug, playername: player, timespan: "all" });
    const first = (REG.servers || {})[slug] || "cgi6";
    let t = "", nm = null;
    for (const srv of [first, first === "cgi6" ? "plus2" : "cgi6"]) {
      try {
        t = await (await fetch(`https://${srv}.igl.net/tourneysystem/buxlog.php`, { method: "POST", body,
          headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" } })).text();
        nm = t.match(/([^\s>|]+) LadderBux Log \(Player I\.D\. is (\d+)\)/);
      } catch (_) { nm = null; }
      if (nm) break;
    }
    if (!nm) return null;
    const cells = [...t.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => m[1].replace(/<[^>]+>/g, "").trim());
    const tours = {};
    for (let i = 0; i + 4 < cells.length; i++) {
      const d = cells[i].match(/^(\d\d)\/(\d\d)\/(\d{4}) (\d\d):(\d\d)/);
      if (!d || !/^\d+$/.test(cells[i + 1])) continue;
      const id = cells[i + 1], act = cells[i + 3];
      // log time is Pacific; ET = +3h
      const et = new Date(Date.UTC(+d[3], +d[1] - 1, +d[2], +d[4] + 3, +d[5]));
      const x = tours[id] || (tours[id] = { id, date: et.toISOString().slice(0, 10), time: fmtTime(et.getUTCHours(), et.getUTCMinutes()), entered: false, place: "", bux: 0 });
      if (/^Entry Fee/.test(act)) x.entered = true;
      const pl = act.match(/(\d+)(?:st|nd|rd|th) Place/); if (pl && !x.place) x.place = pl[1];
      const w = act.match(/Won: ([\d,]+)/); if (w) x.bux += +w[1].replace(/,/g, "");
      i += 4;
    }
    return { name: nm[1], list: Object.values(tours).filter(x => x.entered).sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id) };
  });
}

async function playerTours(slug, Q) {
  const lname = leagueName(slug);
  const h = await buxlog(slug, Q.player);
  const all = validDate(Q.date_from) || validDate(Q.date_to);
  let f = validDate(Q.date_from) ? Q.date_from : "0000-00-00", t2 = validDate(Q.date_to) ? Q.date_to : (validDate(Q.date_from) ? Q.date_from : "9999-99-99");
  if (!h) return { league: lname, tours_played: 0, info: `No ${lname} tour history was found for a player named ${Q.player}.`, period: all ? (f === t2 ? fmtDate(f) : `${fmtDate(f)} to ${fmtDate(t2)}`) : "" };
  const L = h.list.filter(x => x.date >= f && x.date <= t2), first = h.list[0];
  const pc = n => L.filter(x => x.place === n).length;
  const r = { league: lname, player: display(h.name), period: all ? (f === t2 ? fmtDate(f) : `${fmtDate(f)} to ${fmtDate(t2)}`) : `all recorded tours (log starts ${first ? fmtDate(first.date) : "n/a"})`,
    tours_played: L.length, first_place: pc("1"), second_place: pc("2"), third_place: pc("3"), bux_won: L.reduce((a, x) => a + x.bux, 0),
    last_entry_time: L.length ? `${fmtDate(L[L.length - 1].date)} ${L[L.length - 1].time}` : "none",
    source: "the league's Ladderbux log (one entry fee per tour entered; times are when the entry was made)" };
  r.tours = L.map(x => `tour ${x.id}, entered ${fmtDate(x.date)} ${x.time}${x.place ? ` (place ${x.place})` : ""}`);
  Object.defineProperty(r, "list", { value: L, enumerable: false });
  Object.defineProperty(r, "multiday", { value: f !== t2, enumerable: false });
  return r;
}


// ---------------- player participation (which tours did X play): Ladderbux log (ids the player was charged an entry fee for)
// joined to the league calendar (start time, game, TD) and the tour's TEAMS page (partner / entrants).
const ETC = { cfg: null };
async function loadCfg(ctx) {
  if (ETC.cfg && Date.now() - ETC.cfg.t < 60000) return ETC.cfg.v;
  let v = {};
  try { const r = await ctx.env.ASSETS.fetch(new Request(new URL("/live/config.json", ctx.url))); if (r.ok) v = await r.json(); } catch (_) {}
  ETC.cfg = { t: Date.now(), v };
  return v;
}
// Same board labels as /api/live (labels.json rules); other leagues use the feed's own game text, tidied.
function makeLabeler(cfg) {
  const L = cfg.labels || {}, noC = o => Object.fromEntries(Object.entries(o || {}).filter(([k]) => !k.startsWith("_")));
  const byId = noC(L.by_id), slot = Object.fromEntries(Object.entries(noC(L.by_slot)).map(([k, v]) => [k.toLowerCase(), v]));
  const rx = x => new RegExp(x, "i"), pad = n => String(n).padStart(2, "0");
  const raw = (L.raw_rules || []).map(r => [rx(r.match), r.perteam ?? null, r.label]);
  const rules = (L.rules || []).map(r => [rx(r.match), r.match2 ? rx(r.match2) : null, r.not ? rx(r.not) : null, r.perteam ?? null, r.label]);
  const norm = x => x.toUpperCase().replace(/\d+\s*\/\s*\d+/g, " ").replace(/\s+/g, " ").trim();
  function plain(text) {
    let x = norm(text);
    if (/^\d\s*VS\s*\d$/.test(x)) return "PARDS";
    x = x.replace(/\bPARD A BOT SUI(CIDE)?\b/g, "SUI PAB").replace(/\bPARD A BOT\b/g, "PAB").replace(/\bSUICIDE\b/g, "SUI").replace(/^REG(ULAR)? /, "");
    return x.replace(/\s+/g, " ").trim() || "SPADES";
  }
  function mapped(t) {
    if (byId[t.id] != null) return byId[t.id];
    const n = norm(t.game), k = `${t.td}|${pad(t.h)}:${pad(t.m)}|${n}`.toLowerCase();
    if (slot[k] != null) return slot[k];
    const pt = parseInt(t.perteam, 10) || 0;
    for (const [r, p, lab] of raw) if (r.test(t.game) && (p === null || p === pt)) return lab;
    for (const [r, r2, rn, p, lab] of rules) if (r.test(n) && (!r2 || r2.test(n)) && (!rn || !rn.test(n)) && (p === null || p === pt)) return lab;
    return null;
  }
  return (t, slug) => slug === (cfg.league || "diamondspaders") ? standardLabel((cfg.labels_by_id || {})[t.id] ?? mapped(t) ?? plain(t.game), t.perteam) : plain(t.game);
}
function namesMatch(keys, n) { return keys.has(String(n || "").toLowerCase().replace(/\s+/g, "")) || keys.has(String(n || "").toLowerCase()); }
function keySet(name, canon) {
  const k = new Set();
  for (const x of [name, canon]) if (x) for (const y of playerKeys(x)) { k.add(y); k.add(y.replace(/\s+/g, "")); }
  return k;
}
const ordinal = p => p === "1" ? "won (1st place)" : p === "2" ? "2nd place" : p === "3" ? "3rd place" : `place ${p}`;
function periodFromQ(q, now) {
  const one = dayFromQ(q, now);
  if (one) return [one, one];
  const wd = new Date(now.date + "T12:00:00Z").getUTCDay(), mon = addDays(now.date, -((wd + 6) % 7));
  if (/\blast week\b/i.test(q)) return [addDays(mon, -7), addDays(mon, -1)];
  if (/\b(past|last)\s+(week|7 days)\b|\bpast\s+seven\s+days\b/i.test(q)) return [addDays(now.date, -6), now.date];
  if (/\bthis week\b/i.test(q)) return [mon, now.date];
  if (/\blast month\b|\bpast month\b|\bpast 30 days\b|\blast 30 days\b/i.test(q)) return [addDays(now.date, -29), now.date];
  return null;
}

// ---------------- leaderboard (who won / played / hosted the most)
const MONTH_NUM = { january:1, jan:1, february:2, feb:2, march:3, mar:3, april:4, apr:4, june:6, jun:6,
  july:7, jul:7, august:8, aug:8, september:9, sept:9, sep:9, october:10, oct:10, november:11, nov:11, december:12, dec:12 };
const pad2 = n => String(n).padStart(2, "0");
const monthLast = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m = 1-12
function monthSpan(y, m, today) {
  const t = `${y}-${pad2(m)}-${pad2(monthLast(y, m))}`;
  return [`${y}-${pad2(m)}-01`, t > today ? today : t];
}
function recentPastDate(y, m, d, today) {
  const last = monthLast(y, m);
  if (d < 1 || d > last) return null;
  let iso = `${y}-${pad2(m)}-${pad2(d)}`;
  if (iso > today) {
    const ly = y - 1, last2 = monthLast(ly, m);
    if (d > last2) return null;
    iso = `${ly}-${pad2(m)}-${pad2(d)}`;
  }
  return iso <= today ? iso : null;
}
function dayFromQ(q, now) {
  const today = now.date;
  const [ty, tm] = today.split("-").map(Number);
  const text = String(q || "");
  const hasExplicitDay = /\b(?:january|february|march|april|june|july|august|september|october|november|december|jan\.?|feb\.?|mar\.?|apr\.?|jun\.?|jul\.?|aug\.?|sept?\.?|oct\.?|nov\.?|dec\.?)\s+\d{1,2}/i.test(text)
    || /\b\d{1,2}[/.-]\d{1,2}/.test(text)
    || /\bon\s+(?:the\s+)?\d{1,2}(?:st|nd|rd|th)\b/i.test(text)
    || /\b(?:20\d{2})-\d{1,2}-\d{1,2}\b/.test(text);
  if (/\b(?:this|last|past)\s+(?:week|month)\b|\blast\s+\d+\s+days?\b|\bpast\s+(?:\d+\s+days?|seven\s+days|month)\b/i.test(text) && !hasExplicitDay)
    return null;
  if (/\btoday\b|\btonight\b/i.test(text)) return today;
  if (/\byesterday\b|\blast night\b/i.test(text)) return addDays(today, -1);
  const iso = text.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
  if (iso) {
    const y = +iso[1], m = +iso[2], d = +iso[3];
    if (m >= 1 && m <= 12 && d >= 1 && d <= monthLast(y, m)) return `${y}-${pad2(m)}-${pad2(d)}`;
  }
  const monNames = "january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec";
  const monDay = text.match(new RegExp("\\b(" + monNames + ")\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(20\\d{2}))?\\b", "i"));
  const mayDay = text.match(/\bmay\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(20\d{2}))?\b/i);
  if (monDay || mayDay) {
    const month = mayDay && !monDay ? 5 : MONTH_NUM[String((monDay || [])[1] || "").toLowerCase()];
    const day = +(mayDay && !monDay ? mayDay[1] : monDay[2]);
    const year = +((mayDay && !monDay ? mayDay[2] : monDay[3]) || 0) || ty;
    const hit = recentPastDate(year, month, day, today);
    if (hit) return hit;
  }
  const dayMon = text.match(new RegExp("\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(" + monNames + "|may)\\.?(?:\\s*,?\\s*(20\\d{2}))?\\b", "i"));
  if (dayMon) {
    const day = +dayMon[1];
    const month = MONTH_NUM[dayMon[2].toLowerCase()] || (/^may$/i.test(dayMon[2]) ? 5 : 0);
    const year = +(dayMon[3] || 0) || ty;
    const hit = month && recentPastDate(year, month, day, today);
    if (hit) return hit;
  }
  const num = text.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/);
  if (num) {
    const month = +num[1], day = +num[2];
    let year = num[3] != null ? +num[3] : ty;
    if (year < 100) year += 2000;
    const hit = recentPastDate(year, month, day, today);
    if (hit) return hit;
  }
  const onThe = text.match(/\bon\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/i);
  if (onThe) {
    const day = +onThe[1];
    let y = ty, m = tm;
    for (let i = 0; i < 14; i++) {
      const last = monthLast(y, m);
      if (day >= 1 && day <= last) {
        const iso = `${y}-${pad2(m)}-${pad2(day)}`;
        if (iso <= today) return iso;
      }
      m -= 1;
      if (m < 1) { m = 12; y -= 1; }
    }
  }
  const wdNames = "sunday|monday|tuesday|wednesday|thursday|friday|saturday";
  const lastWd = text.match(new RegExp("\\blast\\s+(" + wdNames + ")\\b", "i"));
  const onWd = text.match(new RegExp("\\b(?:on\\s+)?(" + wdNames + ")\\b", "i"));
  const wdHit = lastWd || onWd;
  if (wdHit) {
    const want = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 }[wdHit[1].toLowerCase()];
    const cur = new Date(today + "T12:00:00Z").getUTCDay();
    let back = (cur - want + 7) % 7;
    if (lastWd) back = back === 0 ? 7 : back;
    return addDays(today, -back);
  }
  return null;
}
function mapFeedStatus(st) {
  const s = String(st == null ? "" : st).trim();
  if (s === "2" || s === "finished") return "finished";
  if (s === "0" || /^in\s*progress$/i.test(s)) return "in progress";
  // MyLeague calendar: -1 = not yet begun (upcoming), not cancelled.
  if (s === "-1" || s === "upcoming") return "upcoming";
  if (/cancel/i.test(s)) return "cancelled";
  if (s === "not finished") return "not finished";
  return s || "not finished";
}
function clockStatus(t, now) {
  const mapped = mapFeedStatus(t && t.status);
  if (mapped === "cancelled" || mapped === "finished") return mapped;
  const hm = String((now && now.time) || "00:00").split(":");
  const nowMin = (+hm[0] || 0) * 60 + (+hm[1] || 0);
  const tMin = (t.h || 0) * 60 + (t.m || 0);
  const started = t.date < now.date || (t.date === now.date && tMin <= nowMin);
  if (mapped === "in progress") return "in progress";
  if (mapped === "upcoming") return started ? "in progress" : "upcoming";
  return started ? "in progress" : "upcoming";
}
function closedDateSpan(q, now) {
  const mon = "(?:january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|may)";
  const date = "(?:" + mon + "\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:\\s*,?\\s*20\\d{2})?|\\d{1,2}\\/\\d{1,2}(?:\\/\\d{2,4})?|20\\d{2}-\\d{1,2}-\\d{1,2})(?!:\\d)";
  const m = String(q || "").match(new RegExp("\\b(" + date + ")\\s*(?:to|through|thru|until|till|til|and|[-–—])\\s*(?:the\\s+)?(" + date + "|yesterday|now|today|present)\\b", "i"));
  if (!m) return null;
  const a = dayFromQ(m[1], now), b = /^yesterday$/i.test(m[2]) ? addDays(now.date, -1) : /^(?:now|today|present)$/i.test(m[2]) ? now.date : dayFromQ(m[2], now);
  if (!a || !b) return null;
  return a <= b ? [a, b] : [b, a];
}
function boardPeriod(q, now, Q) {
  const [y, mo] = now.date.split("-").map(Number);
  const one = dayFromQ(q, now);
  // A start date plus wording that means "up to the present" ("from Nov 1 to the present", "since Nov 1")
  // is a range ending today. "today"/"present" in that ending must not replace the start date.
  const presentEnd = /\b(?:until|till|through|thru|to|up\s+to|up\s+till)\s+(?:the\s+)?(?:now|today|tonight|present|date)\b|\b(?:onwards?|onward|forward)\b|\bso\s+far\b|\bto\s+date\b|\bstarting\b|\bsince\b|[-–—]\s*(?:now|today|present)\b/i.test(q);
  if (presentEnd) {
    const start = dayFromQ(String(q).replace(/\b(?:today|tonight|now|present)\b/gi, " "), now);
    if (start) return [start, now.date];
  }
  // Two named days joined by to/through/and/a dash ("nov 1 to nov 30", "between 11/1 and 12/15") are that range.
  const span = closedDateSpan(q, now);
  if (span) return span;
  // "Nov 1 to now" without "from", and "Nov 1 to today".
  if (/\b(?:to|through|thru|till|until|-)\s*(?:the\s+)?(?:now|today|present)\b/i.test(q)) {
    const start = dayFromQ(String(q).replace(/\b(?:today|tonight|now|present)\b/gi, " "), now);
    if (start) return [start, now.date];
  }
  // A named calendar day (October 17, 10/17, last Tuesday) is that day, not the whole month.
  if (one && !/\b(?:this|last|past)\s+month\b/i.test(q) && !/\bthis week\b|\blast week\b/i.test(q)) return [one, one];
  if (/\bthis month\b/i.test(q)) return monthSpan(y, mo, now.date);
  if (/\blast month\b/i.test(q) && !/\blast 30\b|\bpast 30\b|\bpast month\b/i.test(q))
    return monthSpan(mo === 1 ? y - 1 : y, mo === 1 ? 12 : mo - 1, now.date);
  const named = q.match(/\b(january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)(?:\s+(\d{4}))?\b/i);
  const may = !named && q.match(/\bin\s+may(?:\s+(\d{4}))?\b|\bmay\s+(\d{4})\b/i);
  if (named || may) {
    let month, year;
    if (may) { month = 5; year = +(may[1] || may[2] || 0); }
    else { month = MONTH_NUM[named[1].toLowerCase()]; year = +(named[2] || 0); }
    if (!year) { year = y; if (month > mo) year = y - 1; }
    return monthSpan(year, month, now.date);
  }
  const isoRng = q.match(/\b(?:from|between)\s+(\d{4}-\d{2}-\d{2})\s+(?:to|and|through|-)\s+(\d{4}-\d{2}-\d{2})\b/i);
  if (isoRng && validDate(isoRng[1]) && validDate(isoRng[2])) {
    const a = isoRng[1], b = isoRng[2];
    return a <= b ? [a, b > now.date ? now.date : b] : [b, a > now.date ? now.date : a];
  }
  const lastN = q.match(/\b(?:last|past)\s+(\d{1,3})\s+days?\b/i);
  if (lastN) {
    const n = Math.max(1, Math.min(180, +lastN[1]));
    return [addDays(now.date, -(n - 1)), now.date];
  }
  const per = periodFromQ(q, now);
  if (per) return per;
  if (validDate(Q.date_from) && validDate(Q.date_to) && (Q.date_from !== now.date || Q.date_to !== now.date))
    return [Q.date_from, Q.date_to > now.date ? now.date : Q.date_to];
  if (validDate(Q.date_from) && Q.date_from !== now.date)
    return [Q.date_from, validDate(Q.date_to) ? (Q.date_to > now.date ? now.date : Q.date_to) : Q.date_from];
  return monthSpan(y, mo, now.date);
}
const NOT_PLAYER = /^(who|most|wins?|winner|winners|anyone|somebody|someone|everybody|the|top|players?|player|tour|tours|cut|singles|partners?|pards?|suicide|sui|october|november|december|january|february|march|april|may|june|july|august|september|today|yesterday|tonight|week|month|diamond|spaders|td|host|leaderboard)$/i;
function leaderboardIntent(q, Q) {
  if (/\bmost\s+recent(ly)?\b/i.test(q)) return null;
  const most = /\bwho\s+won\s+the\s+most\b/i.test(q)
    || /\bwho\s+(?:has|have|had|got)\s+(?:the\s+)?most\b/i.test(q)
    || /\b(?:which|what)\s+player\s+(?:won|has|have|had|played|hosted|ran)\s+(?:the\s+)?most\b/i.test(q)
    || /\b(?:most\s+wins?|winningest|leaderboard)\b/i.test(q)
    || /\bmost\s+(?:[\w']+\s+){0,6}wins?\b/i.test(q)
    || /\btop\s+\d+\b/i.test(q) && /\b(?:winners?|wins?|players?|hosts?|tds?|leaders?)\b/i.test(q)
    || /\bmost\s+[\w][\w\s]{0,40}\btours\b/i.test(q)
    || /\bwho\s+(?:played|entered|hosted|ran|td'?d?)\s+the\s+most\b/i.test(q)
    || /\bwhich\s+td\s+(?:ran|hosted|had)\s+the\s+most\b/i.test(q)
    || /\bwho\s+hosted\s+the\s+most\b/i.test(q);
  if (!most) return null;
  const named = Q.player && !NOT_PLAYER.test(String(Q.player).trim());
  if (named && (/\bhow\s+many\b/i.test(q) || /\b(?:which|what)\s+tours\s+did\b/i.test(q))) return null;
  const metric = /\b(?:who\s+(?:played|entered|joined)|most\s+(?:tours\s+)?(?:played|entries)|played\s+the\s+most)\b/i.test(q) ? "played"
    : /\b(?:who\s+(?:hosted|ran|td'?d?)|which\s+td|most\s+(?:tours\s+)?(?:hosted|ran|td)|hosted\s+the\s+most)\b/i.test(q) ? "hosted"
    : "wins";
  const topM = q.match(/\btop\s+(\d{1,2})\b/i);
  const top = topN(q, 5);
  return { metric, top };
}
const SIX_LABELS = ["CUT", "SINGLES", "PAB SUI PASS 2", "REG PARTNERS", "SUI PASS 2", "LOSER WINS"];
const LABEL_ALIASES = {
  "SUI PASS 2 PAB": "PAB SUI PASS 2",
  "REG SPADES PAB": "PAB SUI PASS 2",
  "SUI PAB": "PAB SUI PASS 2",
  "PAB": "PAB SUI PASS 2",
  "CUT MIRRORS": "CUT",
  "CUT MIRRIORS": "CUT",
  "CUT MIRIORS": "CUT",
  "CUT NIL": "CUT",
  "CUT NBN": "CUT",
  "CUT 400100": "CUT",
  "SUI PASS 2 RANDOM": "SUI PASS 2",
  "PARDS SUI": "SUI PASS 2",
  "PARDS SUI PASS 2": "SUI PASS 2",
  "REG SPADES RANDOM": "REG PARTNERS",
  "REG SPADES": "REG PARTNERS",
  "REG PARDS": "REG PARTNERS",
  "PARDS": "REG PARTNERS",
  "PARTNERS": "REG PARTNERS",
  "SETTER'S CHOICE SINGLES": "SINGLES",
  "SETTERS CHOICE SINGLES": "SINGLES",
  "IND TO NBN CDO": "SINGLES",
  "SINGLES TO NBN CDO": "SINGLES",
  "LOSER WIN": "LOSER WINS"
};
function officialNames() { return SIX_LABELS.slice(); }
function standardLabel(lab, perteam) {
  let u = String(lab || "").toUpperCase().replace(/\bSUICIDE\b/g, "SUI").replace(/\s+/g, " ").trim();
  if (!u) return u;
  if (SIX_LABELS.includes(u)) return u;
  if (LABEL_ALIASES[u]) return LABEL_ALIASES[u];
  if (/\bPAB\b|PARD ?A ?BOT|PARTNER ?A ?BOT/.test(u)) return "PAB SUI PASS 2";
  if (/\bPASS\s*2\b|\bSUI\b/.test(u) && !/\bCUT\b|\bSINGLE/.test(u)) {
    const pt = parseInt(perteam, 10);
    return pt === 1 ? "PAB SUI PASS 2" : "SUI PASS 2";
  }
  if (/MIRROR|\bCUT\b|1\s*VS\s*1\s*VS\s*1/.test(u)) return "CUT";
  if (/LOSER|LOSRER|LOSWR|LOSER WIM/.test(u)) return "LOSER WINS";
  if (/SINGLE|\bIND\b/.test(u)) return "SINGLES";
  if (/PARD|PARTNER|\d\s*VS\s*\d|\bREG\b/.test(u)) return "REG PARTNERS";
  if (u === "SPADES" || u === "") {
    const pt = parseInt(perteam, 10);
    if (pt === 2) return "REG PARTNERS";
    if (pt === 1) return "CUT";
  }
  return u;
}
function officialize(label, official, perteam) {
  const u = standardLabel(label, perteam);
  if (!u) return u;
  const off = official && official.length ? official : SIX_LABELS;
  if (off.includes(u)) return u;
  return u;
}
function labelPhraseRx(lab) {
  // Allow a trailing plural on the last word (REG PARTNER, CUTS, SINGLE, LOSER WIN).
  const parts = String(lab || "").trim().split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!parts.length) return /$()/;
  parts[parts.length - 1] = parts[parts.length - 1].replace(/s$/i, "") + "s?";
  return new RegExp("\\b" + parts.join("\\s+") + "\\b", "i");
}
function gameFromQ(q, official, Q) {
  q = stripPartnerPhrases(q);
  const aliases = [
    ["PAB SUI PASS 2", /\bpab\s+sui|\bpab\s+pass\s*2|\bsui(?:cide)?\s+pass\s*2\s+pab\b|\b(?:sui(?:cide)?\s+)?(?:pass\s*2\s+)?pab\b|\bpard\s+a\s+bot\b|\bpartner\s+a\s+bot\b|\breg(?:ular)?\s+(?:spades\s+)?pab\b/i],
    ["SUI PASS 2", /\b(?:sui(?:cide)?\s+)?pass\s*2\s+random\b|\bsui(?:cide)?(?:\s+pass\s*2)?\b|\bpass\s*2\b/i],
    ["REG PARTNERS", /\breg(?:ular)?\s+(?:spades\s+)?random\b|\breg(?:ular)?\s+(?:partners?|pards?|spades)\b|\b(?:partners?|pards?)\b/i],
    ["LOSER WINS", /\bloser\s+wins?\b/i],
    ["SINGLES", /\bsetters?'?\s+choice(\s+singles?)?\b|\bsingles?\b/i],
    ["CUT", /\bcut\s+mirrors?\b|\bmirrors?\b|\bcutthroat\b|\b1\s*v(?:s)?\s*1\s*v(?:s)?\s*1\b|\bcuts?\b/i]
  ];
  const off = official || [];
  // Longest phrase first, including old aliases (so "SUI PASS 2 PAB" maps to PAB SUI PASS 2, not SUI PASS 2).
  const mentioned = [...off.map(lab => [lab, lab]), ...Object.entries(LABEL_ALIASES)]
    .sort((a, b) => b[0].length - a[0].length)
    .find(([lab]) => labelPhraseRx(lab).test(q));
  if (mentioned) return officialize(mentioned[0], off) || mentioned[1];
  if (Q && Q.game) {
    const g = officialize(Q.game, off);
    if (off.includes(g)) return g;
  }
  for (const [lab, rx] of aliases) if (rx.test(q) && (off.includes(lab) || !off.length)) return lab;
  return "";
}
function wantsRank(q, wantGame) {
  // Ranking is only for best/worst/most-success/which-variation questions with no named variation.
  // Words like "only", "just", "what percent", "have I won" must not trigger it.
  // "best partner" is a partner ranking, not a variation ranking.
  if (wantGame) return false;
  if (partnerFilterFromQ(q)) return false;
  return /\b(?:best|worst|strongest|weakest)\b/i.test(q)
    || /\bmost\s+success\b/i.test(q)
    || /\b(?:which|what)\s+(?:variation|game\s*types?|formats?)\b/i.test(q)
    || /\brecord\s+by\s+(?:variation|game\s*types?|formats?)\b/i.test(q)
    || /\b(?:by|per|each|every|broken\s+down\s+by)\s+(?:variation|game\s*types?|formats?)\b/i.test(q);
}
function labelsMatch(want, label) {
  if (!want) return true;
  const n = s => String(s || "").toUpperCase().replace(/\bSUICIDE\b/g, "SUI").replace(/\bPARDS\b/g, "PARTNERS")
    .replace(/[^A-Z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  return n(want) === n(label);
}
function parseClock(s) {
  const m = String(s || "").match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!m) return { h: 0, m: 0 };
  let h = +m[1], mi = +m[2];
  if (/pm/i.test(m[3] || "") && h < 12) h += 12;
  if (/am/i.test(m[3] || "") && h === 12) h = 0;
  return { h, m: mi };
}
function closeDiv(html, start) {
  const open = html.indexOf(">", start);
  if (open < 0) return "";
  let depth = 1, p = open + 1;
  while (p < html.length && depth) {
    const a = html.indexOf("<div", p), b = html.indexOf("</div>", p);
    if (b < 0) break;
    if (a >= 0 && a < b) { depth++; p = a + 4; } else { depth--; p = b + 6; }
  }
  return html.slice(open + 1, p - 6);
}
function parseDailyReport(html, date, official) {
  const tours = [];
  const re = /<div class="t-time">([^<]+)<\/div><div class="t-label"><a href="[^"]*\/tournament\/(\d+)\/"[^>]*>([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const time = m[1].trim(), id = m[2], label = officialize(unxml(m[3]).trim(), official);
    const slice = html.slice(m.index, m.index + 3000);
    const tdM = slice.match(/<div class="t-td"><span class="tdl">TD <\/span>([^<]+)<\/div>/);
    const td = tdM ? unxml(tdM[1]).trim() : "";
    const wAt = slice.indexOf('<div class="t-win">');
    let winners = [], cancelled = /cancelled/i.test(slice.slice(0, wAt < 0 ? 800 : wAt + 80));
    if (wAt >= 0) {
      const inner = closeDiv(slice, wAt);
      if (/cancelled/i.test(inner)) cancelled = true;
      winners = [...inner.matchAll(/<div class="nm[^"]*"[^>]*>([^<]+)<\/div>/g)].map(x => unxml(x[1]).trim()).filter(Boolean);
    }
    const clk = parseClock(time);
    tours.push({ id, date, h: clk.h, m: clk.m, td, game: label, boardLabel: label, perteam: "",
      status: cancelled ? "cancelled" : "finished", winners, cancelled, fromReport: true,
      url: `https://www.myleague.com/diamondspaders/tournament/${id}/` });
  }
  return tours;
}
function parseMostPlayed(html) {
  const m = html.match(/MOST TOURS PLAYED<\/h3>([\s\S]*?)<\/div>\s*<p class="legend"/i);
  if (!m) return null;
  return [...m[1].matchAll(/<div class="nm[^"]*"[^>]*>([^<]+)<\/div><span class="n">(\d+)<\/span>/g)]
    .map(x => ({ name: unxml(x[1]).trim(), n: +x[2] }));
}
async function reportDay(iso, official, ctx) {
  return cached(`report/${iso}`, 3600, async () => {
    try {
      const r = await ctx.env.ASSETS.fetch(new Request(new URL(`/dailyreport/${iso}.html`, ctx.url)));
      if (!r.ok) return { tours: null, played: null };
      const html = await r.text();
      return { tours: parseDailyReport(html, iso, official), played: parseMostPlayed(html) };
    } catch (_) { return { tours: null, played: null }; }
  });
}
function aliasGraph(cfg) {
  const links = [];
  for (const [a, b] of Object.entries(REG.aliases || {})) links.push([a, b]);
  for (const [a, b] of Object.entries((cfg && cfg.aliases) || {})) links.push([a, String(b)]);
  const g = {};
  const add = (a, b) => { const x = a.toLowerCase(), y = b.toLowerCase(); (g[x] ||= new Set()).add(y); (g[y] ||= new Set()).add(x); };
  for (const [a, b] of links) add(a, b);
  const shown = {};
  for (const [s, r] of Object.entries(REG.aliases || {})) shown[r.toLowerCase()] = s;
  for (const [a, b] of Object.entries((cfg && cfg.aliases) || {})) {
    const av = String(b);
    if (!shown[a.toLowerCase()]) shown[a.toLowerCase()] = av;
  }
  return { g, shown };
}
function groupOf(name, graph) {
  const start = String(name || "").toLowerCase();
  const set = new Set([start]);
  const st = [start];
  while (st.length) {
    const x = st.pop();
    for (const y of (graph.g[x] || [])) if (!set.has(y)) { set.add(y); st.push(y); }
  }
  return set;
}
function canonKey(name, graph) { return [...groupOf(name, graph)].sort()[0]; }
function displayName(name, graph) {
  const set = groupOf(name, graph);
  for (const k of set) if (graph.shown[k]) return graph.shown[k];
  return name;
}
function nicerName(cur, incoming) {
  if (!cur) return incoming;
  const score = s => ((/[A-Z]/.test(s) && /[a-z]/.test(s)) ? 2 : /[A-Z]/.test(s) ? 1 : 0);
  return score(incoming) > score(cur) ? incoming : cur;
}
function applyWinners(t, cfg) {
  const id = String(t.id);
  if ((cfg.hidden || []).map(String).includes(id) || t.status === "cancelled" || t.cancelled) return null;
  const mo = cfg.manual_overrides || {}, mw = cfg.manual_winners || {};
  if (mo[id]?.length) return [...mo[id]];
  if (mw[id]?.length) return [...mw[id]];
  if (t.winners && t.winners.length) return [...t.winners];
  return [];
}
function hostFromQ(q, Q) {
  const m = q.match(/\b(?:hosted|run|ran|directed)\s+by\s+@?([\w.\-]+)/i) || q.match(/\b(?:td|host)\s+(?:is\s+|was\s+)?@?([\w.\-]+)/i);
  if (m && !/^(the|a|an|this|that|who|which)$/i.test(m[1])) return m[1];
  if (Q.td && !NOT_PLAYER.test(String(Q.td).trim())) return String(Q.td).trim();
  return "";
}
function topTied(rows, n) {
  if (!rows.length) return [];
  const cutoff = rows[Math.min(n, rows.length) - 1].count;
  const out = [];
  let rank = 0, prev = null, i = 0;
  for (const r of rows) {
    if (prev === null || r.count !== prev) { rank = i + 1; prev = r.count; }
    if (rank > n && r.count < cutoff) break;
    if (rank > n && r.count !== cutoff) break;
    out.push({ ...r, rank });
    i++;
  }
  return out;
}
function boardLine(list) {
  return list.map(r => `${r.rank}. ${r.name} — ${r.count}`).join("\n");
}
function joinAnd(arr) {
  if (arr.length <= 1) return arr[0] || "";
  if (arr.length === 2) return arr[0] + " and " + arr[1];
  return arr.slice(0, -1).join(", ") + ", and " + arr[arr.length - 1];
}
async function toursForBoard(slug, from, to, now, official, ctx) {
  let cal = [];
  try { cal = await range(slug, from, to); } catch (_) { cal = []; }
  const have = new Set(cal.map(t => t.date));
  const missing = [];
  const reportPlayed = {};
  if (slug === "diamondspaders") {
    for (let d = from; d <= to && d <= now.date; d = addDays(d, 1)) {
      if (have.has(d)) continue;
      const day = await reportDay(d, official, ctx);
      if (day.tours && day.tours.length) {
        cal.push(...day.tours);
        have.add(d);
        if (day.played) reportPlayed[d] = day.played;
      } else if (!day.tours) {
        missing.push(d);
      }
    }
  } else {
    for (let d = from; d <= to && d <= now.date; d = addDays(d, 1))
      if (!have.has(d)) missing.push(d);
    // Other leagues (Team T Friends, Hardwood/Just4Fun, AMS, Fantasy Spaders): the live calendar drops older
    // days, and for some leagues (Team T Friends) it lists only the winning team name, not the players.
    // Fill missing tours, and missing or team-only winners, from the saved all-league records.
    if (slug !== "dagreathoudini" && typeof ALLSAVED !== "undefined" && ALLSAVED && Array.isArray(ALLSAVED.tours)) {
      const byId = new Map(cal.map(t => [String(t.id), t]));
      let lgFrom = "", lgTo = "";
      for (const row of ALLSAVED.tours) {
        const [lg, id, date, time, label, td, winners] = row;
        if (lg !== slug) continue;
        if (!lgFrom || date < lgFrom) lgFrom = date;
        if (date > lgTo) lgTo = date;
        if (date < from || date > to || date > now.date) continue;
        const w = [...(winners || [])];
        const existing = byId.get(String(id));
        if (existing) {
          const ew = existing.winners || [];
          const pt = parseInt(existing.perteam, 10) || 0;
          if (w.length && (!ew.length || (ew.length === 1 && (pt > 1 || w.length > 1) && !w.some(n => String(n).toLowerCase() === String(ew[0]).toLowerCase())))) {
            existing.winners = w;
            existing.fromReport = true;
          }
          if (!existing.td && td) existing.td = td;
          continue;
        }
        if (have.has(date)) continue;
        const [hh, mm] = String(time || "0:00").split(":").map(Number);
        const ptn = w.length > 1 ? 2 : 1;
        const lab = officialize(label || "", official, ptn) || label || "";
        const saved = { id, date, h: hh || 0, m: mm || 0, td: td || "", game: label || "", boardLabel: lab, perteam: ptn,
          status: "finished", winners: w, cancelled: false, fromReport: true };
        cal.push(saved);
        byId.set(String(id), saved);
      }
      for (const t of cal) have.add(t.date);
      // Inside the saved records' coverage for this league, a day with no tours is a day with no tours,
      // not a missing tour list.
      for (let i = missing.length - 1; i >= 0; i--) {
        const d = missing[i];
        if (have.has(d) || (lgFrom && d >= lgFrom && d <= lgTo)) missing.splice(i, 1);
      }
    }
  }
  cal = cal.filter(t => t.date >= from && t.date <= to)
    .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.h * 60 + a.m) - (b.h * 60 + b.m));
  return { tours: cal, missing, reportPlayed };
}
function boardTimeFromQ(q, Q) {
  const text = String(q || "");
  let m = text.match(/\b(\d{1,2}):(\d{2})\s*(a\.?m\.?|p\.?m\.?)?/i);
  let h, mi, ap = "";
  if (m) { h = +m[1]; mi = +m[2]; ap = m[3] || ""; }
  else {
    m = text.match(/\b(\d{3,4})\s*(a\.?m\.?|p\.?m\.?)\b/i);
    if (m) {
      const digits = m[1];
      h = +digits.slice(0, -2); mi = +digits.slice(-2); ap = m[2] || "";
    } else if (/^\d{1,2}:\d{2}$/.test(String((Q && Q.time) || ""))) {
      [h, mi] = String(Q.time).split(":").map(Number);
    } else return null;
  }
  if (mi > 59 || h > 23) return null;
  if (/p/i.test(ap) && h < 12) h += 12;
  else if (/a/i.test(ap) && h === 12) h = 0;
  return { h, m: mi };
}
function tourMatchesClock(t, want) {
  if (!want) return true;
  if (typeof t.h === "number") return t.h === want.h && t.m === want.m;
  const raw = String(t.time || "");
  const m = raw.match(/^(\d{1,2}):(\d{2})$/);
  return !!(m && +m[1] === want.h && +m[2] === want.m);
}

// A league named in the question wins over the default league (and over the AI's league field).
let ASK_Q = "";
function leagueSlugForQ(q, Q) {
  const named = leaguesInQ(String(q || "") || ASK_Q);
  if (named.length === 1) return named[0];
  if (named.length > 1) return named[0];
  return leagueFor(Q && Q.league);
}
// Questions about the other site's own league are answered by that site's Ask, so both Ask pages
// give the same answer (each site keeps that league's daily reports and posted winners).
async function peerLeagueAsk(q, request) {
  if (request.headers.get("x-ask-peer") === "1") return null;
  if (/\b(?:all|every|each)\s+(?:of\s+the\s+)?(?:\w+\s+)?leagues\b|\bacross\s+(?:the\s+)?leagues\b|\bany\s+league\b/i.test(q)) return null;
  if (/\b(?:i|me|my|mine|myself)\b/i.test(q)) return null;
  const named = leaguesInQ(q);
  if (named.length !== 1 || named[0] !== "dagreathoudini") return null;
  try {
    const r = await fetch("https://dagreathoudini.online/api/ask", { method: "POST",
      headers: { "content-type": "application/json", "x-ask-peer": "1", "user-agent": UA }, body: JSON.stringify({ q }) });
    if (!r.ok) return null;
    const d = await r.json();
    return d && typeof d.answer === "string" && d.answer ? d : null;
  } catch (_) { return null; }
}
async function leaderboard(q, Q, now, intent, ctx) {  const slug = leagueSlugForQ(q, Q);
  if (!slug) return { info: `The league "${Q.league}" is not in the list of leagues this page can read.`, final: true };
  const lname = leagueName(slug);
  const [from, to] = boardPeriod(q, now, Q);
  if (from < addDays(now.date, -120))
    return { info: `Leaderboard questions can go back as far as daily reports and the recent MyLeague calendar allow (about the last few months), not all the way to ${fmtDate(from)}.`, final: true };
  const cfg = await loadCfg(ctx);
  const official = officialNames(cfg);
  const labelOf = makeLabeler(cfg);
  const wantGame = gameFromQ(q, official, Q);
  const host = hostFromQ(q, Q);
  const graph = aliasGraph(cfg);
  const { tours, missing, reportPlayed } = await toursForBoard(slug, from, to, now, official, ctx);
  const period = from === to ? fmtDate(from) : `${fmtDate(from)} to ${fmtDate(to)}`;
  // A tour time named in the question ("the most 8:15am CUT tours") limits the board to that time.
  const wantClock = boardTimeFromQ(q, Q);
  const timeBit = wantClock ? ` ${fmtTime(wantClock.h, wantClock.m).replace(" ET", "")}` : "";
  const gameBit = `${timeBit}${wantGame ? ` ${wantGame}` : ""}`;
  const hostKeys = host ? groupOf(host, graph) : null;
  const hostBit = host ? ` hosted by ${displayName(host, graph)}` : "";
  const kept = tours.filter(t => {
    const lab = t.boardLabel || labelOf(t, slug);
    t._label = lab;
    if (t.status === "cancelled" || t.cancelled) return false;
    if ((cfg.hidden || []).map(String).includes(String(t.id))) return false;
    if (wantGame && !labelsMatch(wantGame, lab)) return false;
    if (hostKeys && !hostKeys.has(String(t.td || "").toLowerCase())) return false;
    if (!tourMatchesClock(t, wantClock)) return false;
    return true;
  });
  const gap = missing.length
    ? (missing.length <= 6 ? ` No tour list was available for ${missing.map(fmtDate).join(", ")}.`
      : ` No tour list was available for ${missing.length} days in that range (including ${fmtDate(missing[0])}).`)
    : "";

  if (intent.metric === "played") {
    if (from !== to)
      return { info: `I can answer who played the most for a single day when a daily report exists, but not for a longer stretch (entrant lists are not kept for every tour). Who won the most${gameBit} tours is available for that period — ask that instead.`, final: true };
    let rows = reportPlayed[from];
    if (!rows) {
      const day = await reportDay(from, official, ctx);
      rows = day.played;
    }
    if (!rows || !rows.length)
      return { info: `Who played the most${gameBit} at ${lname} on ${period} is not in the tour calendar (that needs the day's entrant list or daily report, which was not available).`, final: true };
    if (wantGame)
      return { info: `The daily report's "most tours played" list is for all game types together, not just ${wantGame}. I can still tell you who won the most ${wantGame} tours that day.`, final: true };
    const merged = {};
    for (const r of rows) {
      const k = canonKey(r.name, graph);
      (merged[k] ||= { name: displayName(r.name, graph), count: 0 }).count += r.n;
      merged[k].name = nicerName(merged[k].name, displayName(r.name, graph));
    }
    const ranked = topTied(Object.values(merged).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)), intent.top);
    if (!ranked.length) return { info: `No play counts were listed for ${lname} on ${period}.`, final: true };
    const leads = ranked.filter(r => r.rank === 1);
    const lead = leads.length === 1
      ? `${leads[0].name} played the most tours at ${lname} on ${period}, with ${leads[0].count}.`
      : `${leads.map(r => r.name).join(" and ")} tied for the most tours played at ${lname} on ${period}, with ${leads[0].count} each.`;
    return { info: `${lead}\n\n${topHead(intent.top, ranked)}:\n${boardLine(ranked)}`, final: true, from, to, metric: "played" };
  }

  if (intent.metric === "hosted") {
    const counts = {};
    for (const t of kept) {
      const td = String(t.td || "").trim();
      if (!td) continue;
      const k = canonKey(td, graph);
      (counts[k] ||= { name: displayName(td, graph), count: 0 }).count++;
      counts[k].name = nicerName(counts[k].name, displayName(td, graph));
    }
    const ranked = topTied(Object.values(counts).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)), intent.top);
    if (!ranked.length)
      return { info: `No${gameBit} tours were listed at ${lname} ${from === to ? "on" : "from"} ${period}.${gap}`, final: true };
    const leads = ranked.filter(r => r.rank === 1);
    const lead = leads.length === 1
      ? `${leads[0].name} hosted the most${gameBit} tours at ${lname} ${from === to ? "on" : "from"} ${period}, with ${leads[0].count}.`
      : `${leads.map(r => r.name).join(" and ")} tied for the most${gameBit} tours hosted at ${lname} ${from === to ? "on" : "from"} ${period}, with ${leads[0].count} each.`;
    return { info: `${lead}\n\n${topHead(intent.top, ranked)}:\n${boardLine(ranked)}\n\n(${kept.length} ${wantGame || "listed"} tour${kept.length === 1 ? "" : "s"})${gap}`, final: true, from, to, metric: "hosted", counts };
  }

  // individual GAME wins (tables inside tours), from the per-tour game records in /ask/player_tours.json
  if (intent.metric === "rate")
    return rateBoard(q, now, intent, ctx, { from, to, wantGame, official, graph, lname, hostKeys, hostBit, period });
  if (intent.metric === "wins" && (intent.unit === "games" || (!intent.unit && rateUnit(q) === "games")))
    return gameWinsBoard(q, now, intent, ctx, { from, to, wantGame, official, graph, lname, hostKeys, hostBit, period });

  // wins
  const counts = {};
  const skippedTeam = [];
  let credited = 0, noWin = 0;
  for (const t of kept) {
    const w = applyWinners(t, cfg);
    if (w === null) continue;
    if (!w.length) { noWin++; continue; }
    const pt = parseInt(t.perteam, 10) || (t.fromReport ? (w.length > 1 ? 2 : 1) : 0);
    if (pt > 1 && w.length === 1) { skippedTeam.push(t.id); continue; }
    credited++;
    for (const name of w) {
      const k = canonKey(name, graph);
      (counts[k] ||= { name: displayName(name, graph), count: 0 }).count++;
      counts[k].name = nicerName(counts[k].name, displayName(name, graph));
    }
  }
  const ranked = topTied(Object.values(counts).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)), intent.top);
  if (!ranked.length) {
    const why = !tours.length ? `No tours were listed at ${lname} ${from === to ? "on" : "from"} ${period}.`
      : !kept.length ? `No${gameBit} tours${hostBit} were listed at ${lname} ${from === to ? "on" : "from"} ${period}.`
      : `No winners are posted yet for${gameBit} tours${hostBit} at ${lname} ${from === to ? "on" : "from"} ${period}.`;
    return { info: why + gap, final: true, from, to, metric: "wins" };
  }
  const leads = ranked.filter(r => r.rank === 1);
  const when = from === to ? `on ${period}` : `from ${period}`;
  const verb = `won the most${gameBit} tours${hostBit}`;
  const lead = leads.length === 1
    ? `${leads[0].name} ${verb} at ${lname} ${when}, with ${leads[0].count} win${leads[0].count === 1 ? "" : "s"}.`
    : `${leads.map(r => r.name).join(" and ")} tied for the most${gameBit} tours${hostBit} at ${lname} ${when}, with ${leads[0].count} wins each.`;
  let extra = `${credited} ${wantGame || "listed"} tour${credited === 1 ? "" : "s"} with a posted winner`;
  if (noWin) extra += `; ${noWin} with no winner posted`;
  if (skippedTeam.length) extra += `; ${skippedTeam.length} partner tour${skippedTeam.length === 1 ? "" : "s"} could not be credited to individual players`;
  if (!wantGame) extra += "; partner-tour wins are credited to each partner";
  return { info: `${lead}\n\n${topHead(intent.top, ranked)}:\n${boardLine(ranked)}\n\n(${extra}.)` + gap, final: true, from, to, metric: "wins", game: wantGame, credited, ranked };
}

async function gameWinsBoard(q, now, intent, ctx, o) {
  const { from, to, wantGame, official, graph, lname, hostKeys, hostBit } = o;
  const data = await loadRates(ctx);
  if (!data || !Array.isArray(data.tours) || !data.tours.length)
    return { info: "The game records this page uses are not available right now.", final: true };
  const gameBit = wantGame ? ` ${wantGame}` : "";
  const coverFrom = data.from, coverTo = data.to;
  if (to < coverFrom || from > coverTo)
    return { info: `Game records for ${lname} cover ${fmtRange(coverFrom, coverTo)}, which does not include ${fmtRange(from, to)}.`, final: true };
  const counts = {};
  let toursN = 0, noRec = 0;
  for (const t of data.tours) {
    if (t.date < from || t.date > to) continue;
    const label = officialize(t.label || "", official, t.perteam) || "UNKNOWN";
    if (wantGame && !labelsMatch(wantGame, label)) continue;
    if (hostKeys && !hostKeys.has(String(t.td || "").toLowerCase())) continue;
    if (!tourMatchesClock(t, boardTimeFromQ(q, null))) continue;
    if (!tourIsFinished(t)) continue;
    const recs = t.records && typeof t.records === "object" ? Object.entries(t.records) : [];
    if (!recs.length) { noRec++; continue; }
    toursN++;
    for (const [name, wl] of recs) {
      if (!Array.isArray(wl)) continue;
      const w = +wl[0] || 0, l = +wl[1] || 0;
      if (!w && !l) continue;
      const k = canonKey(name, graph);
      const r = (counts[k] ||= { name: displayName(name, graph), count: 0, played: 0 });
      r.count += w; r.played += w + l;
      r.name = nicerName(r.name, displayName(name, graph));
    }
  }
  const rows = Object.values(counts).filter(r => r.count > 0)
    .sort((a, b) => b.count - a.count || (b.count / b.played) - (a.count / a.played) || a.name.localeCompare(b.name));
  const ranked = topTied(rows, intent.top);
  const when = periodWords(q, from, to, now);
  if (!ranked.length) return { info: `No${gameBit} game wins are recorded at ${lname} ${when}.`, final: true, metric: "game_wins" };
  const leads = ranked.filter(r => r.rank === 1);
  const g = n => `${n} game${n === 1 ? "" : "s"}`;
  const lead = leads.length === 1
    ? `${leads[0].name} won the most${gameBit} games${hostBit} at ${lname} ${when}: ${g(leads[0].count)} won out of ${leads[0].played} played (${fmtPct(leads[0].count, leads[0].played)}).`
    : `${joinAnd(leads.map(r => r.name))} tied for the most${gameBit} games won${hostBit} at ${lname} ${when}, with ${g(leads[0].count)} each.`;
  const lines = ranked.map(r => `${r.rank}. ${r.name} — ${r.count} won of ${r.played} (${fmtPct(r.count, r.played)})`).join("\n");
  const coverEnd = coverTo < now.date ? coverTo : now.date;
  let extra = `Individual${gameBit} games (tables) inside ${toursN} tour${toursN === 1 ? "" : "s"}; byes not counted; in partner games each partner gets the win`;
  if (noRec) extra += `; ${noRec} tour${noRec === 1 ? "" : "s"} had no game records`;
  if (from < coverFrom) extra += `; records start ${fmtRange(coverFrom, coverEnd)}`;
  return { info: `${lead}\n\n${topHead(intent.top, ranked)} by${gameBit} games won:\n${lines}\n\n(${extra}.)`, final: true, from, to, metric: "game_wins", game: wantGame, ranked };
}

// "who has the best/worst win percentage" boards (never first-person unless the question says I/me/my/mine and no "who")
const PCT_WORDS = /\b(?:win(?:ning)?\s*(?:rates?|%|percent(?:ages?)?|pct|ratios?)|percent(?:ages?)?\s+of\s+wins|percent(?:ages?)?|pct|ratios?|efficient|efficiency|success\s+rates?)\b|\bwin\s*%/i;
function rateBoardIntent(q, Q) {
  if (!PCT_WORDS.test(q)) return null;
  if (!/\b(?:best|highest|top|most|worst|lowest|weakest|strongest|least|leaders?|leaderboard|rank(?:ing|ings|ed)?|better|greatest)\b/i.test(q)) return null;
  const who = /\bwho\b|\bwhich\s+(?:players?|people|members?)\b|\btop\s+\d+\b|\bleaderboard\b|\branking|\bbest\s+players?\b/i.test(q);
  const named = SAYS_ME.test(q) || !!(Q && Q.player && okPlayerName(String(Q.player).trim()));
  if (!who && named) return null;                       // "my best win rate", "REALLY_WHY's best variation"
  if (!who && /\b(?:variation|game\s*types?|formats?)\b/i.test(q)) return null;
  const topM = q.match(/\btop\s+(\d{1,2})\b/i);
  return { metric: "rate", worst: /\b(?:worst|lowest|weakest|least)\b/i.test(q), top: topN(q, 5),
    unit: rateUnit(q) === "games" ? "games" : "tours" };
}
function minSample(unit, from, to) {
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
  const scale = Math.min(1, days / 28);
  return unit === "games" ? Math.max(3, Math.ceil(20 * scale)) : Math.max(2, Math.ceil(5 * scale));
}
async function rateBoard(q, now, intent, ctx, o) {
  const { from, to, wantGame, official, graph, lname, hostKeys, hostBit } = o;
  const data = await loadRates(ctx);
  if (!data || !Array.isArray(data.tours) || !data.tours.length)
    return { info: "The records this page uses for win percentages are not available right now.", final: true };
  const games = intent.unit === "games";
  const gameBit = wantGame ? ` ${wantGame}` : "";
  const noun = games ? "games" : "tours";
  if (to < data.from || from > data.to)
    return { info: `Records for ${lname} cover ${fmtRange(data.from, data.to)}, which does not include ${fmtRange(from, to)}.`, final: true };
  const counts = {};
  let toursN = 0;
  for (const t of data.tours) {
    if (t.date < from || t.date > to) continue;
    const label = officialize(t.label || "", official, t.perteam) || "UNKNOWN";
    if (wantGame && !labelsMatch(wantGame, label)) continue;
    if (hostKeys && !hostKeys.has(String(t.td || "").toLowerCase())) continue;
    if (!tourMatchesClock(t, boardTimeFromQ(q, null))) continue;
    if (!tourIsFinished(t)) continue;
    const add = (name, w, p) => {
      const k = canonKey(name, graph);
      const r = (counts[k] ||= { name: displayName(name, graph), won: 0, played: 0 });
      r.won += w; r.played += p; r.name = nicerName(r.name, displayName(name, graph));
    };
    if (games) {
      const recs = t.records && typeof t.records === "object" ? Object.entries(t.records) : [];
      if (!recs.length) continue;
      toursN++;
      for (const [name, wl] of recs) if (Array.isArray(wl) && (+wl[0] || +wl[1])) add(name, +wl[0] || 0, (+wl[0] || 0) + (+wl[1] || 0));
    } else {
      if (!(t.winners && t.winners.length)) continue;
      toursN++;
      const wk = new Set(t.winners.map(w => canonKey(w, graph)));
      for (const name of t.players || []) add(name, wk.has(canonKey(name, graph)) ? 1 : 0, 1);
    }
  }
  const min = minSample(intent.unit, from, to);
  const rows = Object.values(counts).filter(r => r.played >= min).map(r => ({ ...r, pct: r.won / r.played }));
  rows.sort(intent.worst
    ? (a, b) => a.pct - b.pct || b.played - a.played || a.name.localeCompare(b.name)
    : (a, b) => b.pct - a.pct || b.played - a.played || a.name.localeCompare(b.name));
  // rank by percentage (ties share a rank), keep N plus anyone tied with the Nth
  const out = [];
  let rank = 0, prev = null;
  rows.forEach((r, i) => {
    if (prev === null || Math.abs(r.pct - prev) > 1e-9) { rank = i + 1; prev = r.pct; }
    if (rank <= intent.top) out.push({ ...r, rank });
  });
  const when = periodWords(q, from, to, now);
  const minTxt = `minimum ${min}${gameBit} ${noun} played`;
  if (!out.length)
    return { info: `Nobody played at least ${min}${gameBit} ${noun} at ${lname} ${when}, so there is no win-percentage leader.`, final: true };
  const leads = out.filter(r => r.rank === 1);
  const word = intent.worst ? "lowest" : "best";
  const lead = leads.length === 1
    ? `${leads[0].name} had the ${word}${gameBit} ${games ? "game" : "tour"} win percentage${hostBit} at ${lname} ${when}: ${leads[0].won} won of ${leads[0].played} ${noun} (${fmtPct(leads[0].won, leads[0].played)}).`
    : `${joinAnd(leads.map(r => r.name))} tied for the ${word}${gameBit} ${games ? "game" : "tour"} win percentage${hostBit} at ${lname} ${when}, at ${fmtPct(leads[0].won, leads[0].played)}.`;
  const lines = out.map(r => `${r.rank}. ${r.name} — ${r.won} won of ${r.played} (${fmtPct(r.won, r.played)})`).join("\n");
  const how = games ? `individual games inside ${toursN} finished tour${toursN === 1 ? "" : "s"}; byes not counted; in partner games each partner gets the win`
    : `${toursN} finished tour${toursN === 1 ? "" : "s"} with a posted winner; partner-tour wins count for each partner`;
  return { info: `${lead}\n\n${topHead(intent.top, out, intent.worst ? "Lowest" : "Top")} by${gameBit} ${games ? "game" : "tour"} win % (${minTxt}):\n${lines}\n\n(${rows.length} player${rows.length === 1 ? "" : "s"} met the minimum; ${how}.)`, final: true, metric: "rate", unit: intent.unit, min, ranked: out };
}

// ---------------- per-player win rate by game variation (from /ask/player_tours.json)
// First-person ("I"/"me"/"my"/"mine") is the signed-in site user's MyLeague handle
// (users.username in D1 diamondspaders-auth, via the ds_session cookie). Never a hardcoded name.
const SAYS_ME = /\b(?:i|me|my|mine|i've|i'd|i'm|ive)\b/i;
function isMePronoun(p) { return /^(i|me|my|mine|ive)$/i.test(String(p || "").trim()); }
function okPlayerName(n) {
  return n && !NOT_PLAYER.test(n) && !isMePronoun(n) && !/^(in|on|at|this|last|the|a|an|any|his|her|their|what|whats|whatis|whats?|win|rate|best|worst|record)$/i.test(n);
}
function unknownMeMessage() {
  return `I don't know your MyLeague name yet. Ask with your name, like "how many reg partner games did trifolium win this month".`;
}
function noTourDataMessage(handle) {
  const n = String(handle || "").trim() || "that name";
  return `I don't have tour records for ${n} yet. Ask with your name, like "how many reg partner games did ${n} win this month".`;
}
async function signedInHandle(request, env) {
  // Tests can set env.ASK_ME to simulate a signed-in users.username (MyLeague handle).
  if (env && env.ASK_ME != null && String(env.ASK_ME).trim() !== "")
    return String(env.ASK_ME).trim();
  if (!request || !env || !env.DB) return "";
  try {
    const { currentUser } = await import("../_shared/auth.js");
    const u = await currentUser(request, env);
    return (u && u.username && String(u.username).trim()) || "";
  } catch (_) {
    return "";
  }
}
function resolveAskPlayer(q, Q, me) {
  let p = String(Q.player || "").trim();
  if (p && isMePronoun(p)) return me || "";
  if (p && !NOT_PLAYER.test(p)) return p;
  if (SAYS_ME.test(q)) return me || "";
  const pats = [
    /\b(?:has|have|had|did|does|for|of)\s+@?([A-Za-z][\w.\-]{1,24})\b/i,
    /(?:^|\s)@?([A-Za-z][\w.\-]{1,24})'s\s+(?:win\s*rate|success|best|worst|record|game\s*type|variation)/i,
    /^(?:what(?:'s|\s+is)\s+)?@?([A-Za-z][\w.\-]{1,24})(?:'s)?\s+(?:win\s*rate|success|best|worst|record)\b/i,
  ];
  for (const rx of pats) {
    const m = q.match(rx);
    if (m && okPlayerName(m[1])) return m[1];
  }
  return "";
}
function playerInRates(data, keys) {
  return !!(data && Array.isArray(data.tours) && data.tours.some(t => playerIn(t.players, keys)));
}
function successRateIntent(q, Q) {
  const worst = /\bworst|least\s+success|lowest\s+win\s*rate|weakest\b/i.test(q);
  if (Q.ask === "player_rate") return { worst, unit: rateUnit(q) };
  // Don't steal single-tour questions ("what game type was the 6:15") or leaderboards.
  if (Q.ask && /^(game|winner|players|td|count_tours|list|participants)$/i.test(Q.ask)) return null;
  if (/\b(?:the\s+)?\d{1,2}:\d{2}\b/.test(q) && !/\b(?:win\s*rates?|success|percentage[- ]wise|percent(?:age)?\s*wise|record\s+by)\b/i.test(q)) return null;
  if (/\bwho\s+won\s+the\s+most\b|\bwho\s+(?:played|hosted|ran)\s+the\s+most\b|\btop\s+\d+\b/i.test(q) && !SAYS_ME.test(q) && !(Q.player && !NOT_PLAYER.test(String(Q.player).trim()) && !isMePronoun(Q.player))) return null;
  const named = (Q.player && okPlayerName(String(Q.player).trim())) || SAYS_ME.test(q) || !!resolveAskPlayer(q, Q || {}, "");
  const rate = /\bwin\s*\/\s*los|\bloss(?:es)?\s+numbers?\b/i.test(q)
    || /\b(?:win\s*rates?|win\s*%|winning\s+percentage|success\s+rates?|percentage[- ]wise|percent(?:age)?\s*wise|most\s+success|success\s+with|(?:what\s+)?percent(?:age)?s?)\b/i.test(q)
    || /\b(?:best|worst|strongest|weakest)\s+(?:variation|game\s*types?|formats?|game)\b/i.test(q)
    || /\brecord\s+by\s+(?:variation|game\s*types?|formats?)\b/i.test(q)
    || /\b(?:by|per|each|every|broken\s+down\s+by)\s+(?:variation|game\s*types?|formats?)\b/i.test(q)
    || /\b(?:variation|game\s*types?|formats?)\b.{0,50}\b(?:success|win\s*rate|percent|best|worst)\b/i.test(q)
    || /\b(?:success|win\s*rate|percent|best|worst)\b.{0,50}\b(?:variation|game\s*types?|formats?)\b/i.test(q)
    || (/\b(?:which|what)\s+(?:variation|game\s*types?|formats?)\b/i.test(q) && (named || /\b(?:success|win\s*rate|percent|best|worst|record|played)\b/i.test(q)))
    || (named && /\b(?:games?|hands?|matches)\b/i.test(q.replace(/\bgame\s*types?\b/gi, " ")) && /\b(?:win|won|wins|winning|record|percent|percentage)\b/i.test(q))
    || (named && /\brecord\b/i.test(q))
    || !!partnerFilterFromQ(q);
  if (!rate) return null;
  return { worst, unit: rateUnit(q) };
}
function fmtPct(wins, played) {
  if (!played) return "0%";
  const n = (100 * wins) / played;
  const r = Math.round(n * 10) / 10;
  return Number.isInteger(r) ? `${r}%` : `${r}%`;
}
function fmtRange(from, to) {
  const a = new Date(from + "T12:00:00Z"), b = new Date(to + "T12:00:00Z");
  const mon = d => d.toLocaleDateString("en-US", { timeZone: "UTC", month: "short" });
  const day = d => d.getUTCDate();
  if (from === to) return `${mon(a)} ${day(a)}, ${a.getUTCFullYear()}`;
  if (a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth())
    return `${mon(a)} ${day(a)}–${day(b)}, ${a.getUTCFullYear()}`;
  if (a.getUTCFullYear() === b.getUTCFullYear())
    return `${mon(a)} ${day(a)} – ${mon(b)} ${day(b)}, ${a.getUTCFullYear()}`;
  return `${mon(a)} ${day(a)}, ${a.getUTCFullYear()} – ${mon(b)} ${day(b)}, ${b.getUTCFullYear()}`;
}
function periodWords(q, from, to, now) {
  const span = fmtRange(from, to);
  if (/\b(?:all[\s-]*time|ever|overall|career|lifetime)\b/i.test(q) && !/\b(?:this|last|past)\s+(?:month|week|year)\b|\btoday\b|\byesterday\b/i.test(q)) return `all recorded tours (${span})`;
  if (/\bthis\s+year\b/i.test(q)) return `this year (${span})`;
  if (/\bthis month\b/i.test(q)) return `this month (${span})`;
  if (/\blast month\b/i.test(q) && !/\blast 30\b|\bpast 30\b|\bpast month\b/i.test(q)) return `last month (${span})`;
  if (/\btoday\b|\btonight\b/i.test(q)) return `today (${span})`;
  if (/\byesterday\b|\blast night\b/i.test(q)) return `yesterday (${span})`;
  if (/\bthis week\b/i.test(q)) return `this week (${span})`;
  if (/\blast week\b/i.test(q) && !/\blast 7\b|\bpast 7\b/i.test(q)) return `last week (${span})`;
  const lastN = q.match(/\b(?:last|past)\s+(\d{1,3})\s+days?\b/i);
  if (lastN) return `the last ${+lastN[1]} days (${span})`;
  const may = q.match(/\bin\s+may(?:\s+\d{4})?\b|\bmay\s+\d{4}\b/i);
  if (may) return `in May (${span})`;
  const named = q.match(/\b(january|february|march|april|june|july|august|september|october|november|december)\b/i);
  if (named) return `in ${named[1][0].toUpperCase()}${named[1].slice(1).toLowerCase()} (${span})`;
  return from === to ? `on ${span}` : `from ${span}`;
}
async function loadRates(ctx) {
  if (ETC.rates && Date.now() - ETC.rates.t < 60000) return ETC.rates.v;
  let v = null;
  try {
    const r = await ctx.env.ASSETS.fetch(new Request(new URL("/ask/player_tours.json", ctx.url)));
    if (r.ok) v = await r.json();
  } catch (_) {}
  // Bundled copy: always available even if the asset fetch is gated or fails.
  if (!v || !Array.isArray(v.tours) || !v.tours.length) v = RATES;
  ETC.rates = { t: Date.now(), v };
  return v;
}
function rateNameKeys(name, cfg) {
  const graph = aliasGraph(cfg);
  const keys = new Set(groupOf(name, graph));
  for (const k of [...keys]) for (const y of playerKeys(k)) { keys.add(y); keys.add(y.replace(/\s+/g, "")); }
  return keys;
}
function playerIn(list, keys) {
  return (list || []).some(n => namesMatch(keys, n));
}
function rateUnit(q) {
  const stripped = String(q || "")
    .replace(/\bgame\s*types?\b/gi, " ")
    .replace(/\bgame\s*formats?\b/gi, " ")
    .replace(/\b(?:best|worst|strongest|weakest)\s+game\b/gi, " ");
  const games = /\b(?:games?|hands?|matches|tables?)\b/i.test(stripped);
  const tours = /\b(?:tours?|tournaments?)\b/i.test(q);
  if (games && tours) {
    if (/\bnot\s+(?:the\s+)?tours?\b/i.test(q)) return "games";
    if (/\bnot\s+(?:the\s+)?(?:games?|hands?|matches|tables?)\b/i.test(q)) return "tours";
    return "both";
  }
  if (games) return "games";
  if (tours) return "tours";
  return "both";
}
function recordOf(t, keys) {
  const recs = t && t.records;
  if (!recs || typeof recs !== "object") return null;
  for (const [n, wl] of Object.entries(recs)) {
    if (namesMatch(keys, n) && Array.isArray(wl) && wl.length >= 2)
      return [+wl[0] || 0, +wl[1] || 0];
  }
  return null;
}
function tourIsFinished(t) {
  if (t && Array.isArray(t.winners) && t.winners.length) return true;
  const st = String((t && t.status) || "");
  return !st || st === "finished" || st === "2";
}
function wantsLosses(q) {
  return /\bwin\s*\/\s*los|\bloss(?:es)?\s*\/\s*win|\bwin\s*-\s*los|\bwins?\s*(?:and|&)\s*los|\blos(?:ses)?\s*(?:and|&)\s*wins?|\bw\s*\/\s*l\b|\bwin\s*(?:and|&)\s*loss|\bloss\s*(?:and|&)\s*win|\bloss(?:es)?\s+numbers?\b/i.test(q);
}
function fmtRecord(wins, played, unit, showLosses) {
  const noun = unit === "games" ? (played === 1 ? "game" : "games") : (played === 1 ? "tour" : "tours");
  const pct = fmtPct(wins, played);
  if (showLosses) {
    const losses = Math.max(0, played - wins);
    return `${wins} win${wins === 1 ? "" : "s"}, ${losses} loss${losses === 1 ? "" : "es"} in ${played} ${noun} (${pct})`;
  }
  return `${wins} win${wins === 1 ? "" : "s"} in ${played} ${noun} (${pct})`;
}
function shownOf(name, cfg, fallback) {
  return displayName(name, aliasGraph(cfg)) || fallback || name;
}
function stripPartnerPhrases(q) {
  return String(q || "")
    .replace(/\bas\s+(?:a\s+|my\s+)?partners?\b/gi, " ")
    .replace(/\bwithout\s+[A-Za-z][\w.'\-]{1,24}(?:\s+[A-Za-z][\w.'\-]{1,24}){0,2}/gi, " ")
    .replace(/\bnot\s+partnered\s+with\s+[A-Za-z][\w.'\-]{1,24}(?:\s+[A-Za-z][\w.'\-]{1,24}){0,2}/gi, " ")
    .replace(/\bnot\s+with\s+[A-Za-z][\w.'\-]{1,24}(?:\s+[A-Za-z][\w.'\-]{1,24}){0,2}/gi, " ")
    .replace(/\bwhen\s+[A-Za-z][\w.'\-]{1,24}(?:\s+[A-Za-z][\w.'\-]{1,24}){0,2}\s+is\s+my\s+partner\b/gi, " ")
    .replace(/\bpartnered\s+with\s+[A-Za-z][\w.'\-]{1,24}(?:\s+[A-Za-z][\w.'\-]{1,24}){0,2}/gi, " ")
    .replace(/\b(?:who(?:['’]?s|\s+is)?\s+(?:my|the)\s+)?best\s+partners?\b/gi, " ")
    .replace(/\bwith\s+different\s+partners?\b/gi, " ")
    .replace(/\bwith\s+each(?:\s+of\s+(?:my|the))?\s+partners?\b/gi, " ")
    .replace(/\b(?:by|per)\s+partners?\b/gi, " ")
    .replace(/\beach\s+(?:of\s+(?:my|the)\s+)?partners?\b/gi, " ")
    .replace(/\bmy\s+partners?\b/gi, " ")
    .replace(/\s+/g, " ").trim();
}
const PARTNER_STOP = /^(a|an|the|my|me|i|this|last|that|reg|regular|partners?|pards?|pab|sui|suicide|cut|cuts|singles?|games?|tours?|record|month|week|today|yesterday|tonight|percent|percentage|win|wins|loss|losses|what|whats|what's|who|how|in|on|at|of|for|from|and|or|as|is|was|has|have|had|did|does|do|different|each|every|all|other|others|any|both|some|several|various|multiple|many|more|most|least|few|new|old|same|another|someone|anyone|anybody|somebody|everyone|everybody|nobody|them|they|we|you|his|her|their|our|your|one|two|those|these|such|certain|own|no|not|only|just|also|even|very|first|next|previous|current|usual|random|once|times?|if|then|than|with|without|by|per)$/i;
const HANDLE_RX = "[A-Za-z][A-Za-z0-9_.'\\-]{1,24}";
function takePartnerHandle(s) {
  const tokens = String(s || "").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || PARTNER_STOP.test(tokens[0])) return "";
  const parts = [tokens[0]];
  for (const t of tokens.slice(1, 3)) {
    if (PARTNER_STOP.test(t)) break;
    parts.push(t);
  }
  const joined = parts.join(" ");
  if (SIX_LABELS.some(lab => labelsMatch(lab, joined) || labelPhraseRx(lab).test(joined))) return "";
  return joined;
}
function minPartnerToursFromQ(q) {
  const s = String(q || "");
  if (/\bmore\s+than\s+once\b|\bmore\s+than\s+one\s+time\b|\bat\s+least\s+twice\b|\btwice\s+or\s+more\b|\btwo\s+or\s+more(?:\s+times?)?\b|\b2\s*\+\s*times?\b/i.test(s))
    return 2;
  let m = s.match(/\bat\s+least\s+(\d+)\s+(?:times?|tours?)\b/i);
  if (m) return Math.max(1, +m[1]);
  m = s.match(/\b(\d+)\s*\+\s*times?\b/i);
  if (m) return Math.max(1, +m[1]);
  m = s.match(/\bmore\s+than\s+(\d+)\s+(?:times?|tours?)\b/i);
  if (m) return Math.max(1, +m[1] + 1);
  return 0;
}
function isPartnerBreakdownQ(q) {
  const s = String(q || "");
  return /\bwith\s+different\s+partners?\b/i.test(s)
    || /\bwith\s+each(?:\s+of\s+(?:my|the))?\s+partners?\b/i.test(s)
    || /\beach\s+(?:of\s+(?:my|the)\s+)?partners?\b/i.test(s)
    || /\b(?:by|per)\s+partners?\b/i.test(s)
    || /\bbroken\s+down\s+by\s+partners?\b/i.test(s)
    || /\ball\s+(?:of\s+(?:my|the)\s+)?partners?\b/i.test(s)
    || /\bevery(?:\s+one\s+of(?:\s+(?:my|the))?)?\s+partners?\b/i.test(s)
    || /\brecord\s+(?:with|for|by)\s+(?:different|each|every)\s+partners?\b/i.test(s);
}
function partnerFilterFromQ(q) {
  const s = String(q || "");
  if (/\b(?:who(?:['’]?s|\s+is)?\s+(?:my|the)\s+)?best\s+partners?\b|\bwhich\s+(?:of\s+my\s+)?partners?\b/i.test(s))
    return { kind: "best", raw: "", minTours: minPartnerToursFromQ(s) };
  const minTours = minPartnerToursFromQ(s);
  if (isPartnerBreakdownQ(s) || (minTours >= 2 && !/\b(?:with|without|partnered\s+with|not\s+with)\s+[A-Za-z][\w.'\-]{1,24}\b/i.test(s.replace(/\bwith\s+(?:different|each|every|all|my|other|any)\b/gi, " "))))
    return { kind: "each", raw: "", minTours: minTours || 1 };
  let m = s.match(new RegExp("\\bwithout\\s+(" + HANDLE_RX + "(?:\\s+" + HANDLE_RX + "){0,2})(?:\\s+as\\s+(?:a\\s+|my\\s+)?partners?)?", "i"));
  if (m) {
    const name = takePartnerHandle(m[1]);
    if (name) return { kind: "without", raw: name };
  }
  m = s.match(new RegExp("\\bnot\\s+(?:partnered\\s+)?with\\s+(" + HANDLE_RX + "(?:\\s+" + HANDLE_RX + "){0,2})", "i"));
  if (m) {
    const name = takePartnerHandle(m[1]);
    if (name) return { kind: "without", raw: name };
  }
  m = s.match(new RegExp("\\bwhen\\s+(" + HANDLE_RX + "(?:\\s+" + HANDLE_RX + "){0,2})\\s+is\\s+my\\s+partner\\b", "i"));
  if (m) {
    const name = takePartnerHandle(m[1]);
    if (name) return { kind: "with", raw: name };
  }
  m = s.match(new RegExp("\\bpartnered\\s+with\\s+(" + HANDLE_RX + "(?:\\s+" + HANDLE_RX + "){0,2})", "i"));
  if (m) {
    const name = takePartnerHandle(m[1]);
    if (name) return { kind: "with", raw: name };
  }
  m = s.match(new RegExp("\\bwith\\s+(" + HANDLE_RX + "(?:\\s+" + HANDLE_RX + "){0,2})\\s+as\\s+(?:a\\s+|my\\s+)?partners?\\b", "i"));
  if (m) {
    const name = takePartnerHandle(m[1]);
    if (name) return { kind: "with", raw: name };
  }
  m = s.match(new RegExp("\\bwith\\s+(" + HANDLE_RX + "(?:\\s+" + HANDLE_RX + "){0,2})\\b", "i"));
  if (m) {
    const name = takePartnerHandle(m[1]);
    if (name) return { kind: "with", raw: name, minTours };
  }
  if (minTours >= 2) return { kind: "each", raw: "", minTours };
  return null;
}
function partnersOf(t, keys) {
  for (const roster of t.teams || []) {
    if (playerIn(roster, keys)) return (roster || []).filter(n => !namesMatch(keys, n));
  }
  return [];
}
function normHandle(s) {
  return String(s || "").toLowerCase().replace(/[\s_\-'.]+/g, "");
}
function levenshtein(a, b) {
  a = String(a || ""); b = String(b || "");
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: a.length + 1 }, (_, i) => {
    const row = new Array(b.length + 1);
    row[0] = i;
    return row;
  });
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + c);
    }
  }
  return dp[a.length][b.length];
}
function typoLimit(len) {
  if (len >= 8) return 2;
  if (len >= 4) return 1;
  return 0;
}
function resolvePartnerHandle(want, candidates, cfg) {
  const list = [...new Map((candidates || []).filter(Boolean).map(n => [String(n).toLowerCase(), n])).values()];
  if (!want) return { name: "", suggestions: [] };
  const keysWant = rateNameKeys(want, cfg);
  for (const n of list) {
    if (namesMatch(keysWant, n) || normHandle(n) === normHandle(want))
      return { name: n, exact: true, suggestions: [] };
  }
  const nw = normHandle(want);
  const scored = list.map(n => {
    const norm = normHandle(n);
    const d = levenshtein(nw, norm);
    const starts = (norm.startsWith(nw) || nw.startsWith(norm)) && Math.min(norm.length, nw.length) >= 4;
    return { n, d, starts, norm };
  }).sort((a, b) => a.d - b.d || a.n.localeCompare(b.n));
  const lim = typoLimit(nw.length);
  const close = scored.filter(s => s.d > 0 && (s.d <= Math.max(lim, 2) || s.starts));
  const typoHits = scored.filter(s => s.d > 0 && s.d <= lim);
  if (typoHits.length === 1)
    return { name: typoHits[0].n, exact: false, typo: true, suggestions: close.slice(0, 3).map(s => s.n) };
  return { name: "", suggestions: close.slice(0, 3).map(s => s.n) };
}
function fmtPartnerRecord(gw, gp, tw, tp) {
  if (!gp && !tp) return "no counted games or tours";
  const losses = Math.max(0, gp - gw);
  const games = gp
    ? `${gw} win${gw === 1 ? "" : "s"}, ${losses} loss${losses === 1 ? "" : "es"} in ${gp} game${gp === 1 ? "" : "s"} (${fmtPct(gw, gp)})`
    : "no counted games";
  const tours = tp ? `won ${tw} of ${tp} tour${tp === 1 ? "" : "s"}` : "no counted tours";
  return gp ? `${games}; ${tours}` : tours;
}
const MIN_PARTNER_GAMES = 3;
function isPartnerLabel(label, t) {
  const lab = String(label || "").toUpperCase();
  if (["REG PARTNERS", "SUI PASS 2", "PAB SUI PASS 2", "LOSER WINS"].includes(lab)) return true;
  const pt = parseInt(t && t.perteam, 10);
  return Number.isFinite(pt) && pt > 1;
}
function tourClock(t) {
  const raw = String(t && t.time || "");
  const m = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (m) return fmtTime(+m[1], +m[2]);
  return raw;
}
function missingPartnerNote(missingRows) {
  if (!missingRows.length) return "";
  if (missingRows.length === 1) {
    const t = missingRows[0].t || {};
    const when = [t.date ? fmtDate(t.date) : "", tourClock(t)].filter(Boolean).join(" ");
    const id = t.id ? ` (id ${t.id})` : "";
    return ` Couldn't find a partner for the ${when} tour${id}. MyLeague's roster page has expired, and the daily report didn't list who they teamed with.`;
  }
  return ` Couldn't find a partner for ${missingRows.length} tours in that span. MyLeague's roster pages have expired, and the daily reports didn't list who they teamed with.`;
}
function gatherPartnerTours(data, { from, to, keys, wantGame, official }) {
  const rows = [];
  const missingRows = [];
  for (const t of data.tours || []) {
    if (t.date < from || t.date > to) continue;
    if (!playerIn(t.players, keys)) continue;
    const label = officialize(t.label || "", official, t.perteam) || "UNKNOWN";
    if (wantGame && !labelsMatch(wantGame, label)) continue;
    if (!tourIsFinished(t)) continue;
    const partners = partnersOf(t, keys);
    if (isPartnerLabel(label, t) && !(partners && partners.length)) missingRows.push({ t, label });
    const wl = recordOf(t, keys);
    let gw = 0, gp = 0;
    if (wl && wl[0] + wl[1] > 0) { gw = wl[0]; gp = wl[0] + wl[1]; }
    const won = !!(t.winners && t.winners.length && playerIn(t.winners, keys));
    const hasWinner = !!(t.winners && t.winners.length);
    rows.push({ t, label, partners, gw, gp, won, hasWinner });
  }
  return { rows, missingTeams: missingRows.length, missingRows };
}
function tallyRows(rows) {
  let gw = 0, gp = 0, tw = 0, tp = 0;
  for (const r of rows) {
    gw += r.gw; gp += r.gp;
    if (r.hasWinner) { tp++; if (r.won) tw++; }
  }
  return { gw, gp, tw, tp };
}
function partnerInRow(r, pkeys) {
  return (r.partners || []).some(n => namesMatch(pkeys, n));
}
function answerPartnerRate({ q, data, cfg, official, who, keys, wantGame, from, to, lname, pFilter, coverFrom, coverTo, now }) {
  const disp = shownOf(who, cfg, who);
  const when = periodWords(q, from, to, now);
  const kind = wantGame || "";
  const kindBit = kind ? kind + " " : "";
  const { rows, missingTeams, missingRows } = gatherPartnerTours(data, { from, to, keys, wantGame, official });
  const partners = [];
  for (const r of rows) for (const n of r.partners || []) partners.push(n);
  const missNote = missingPartnerNote(missingRows || []);
  const clipNote = (from < coverFrom || (to > coverTo && coverTo < addDays(now.date, -1)))
    ? ` Records in the file cover ${fmtRange(coverFrom, coverTo < now.date ? coverTo : now.date)}.`
    : "";

  if (pFilter.kind === "each") {
    const minTours = Math.max(1, +pFilter.minTours || 1);
    const by = new Map();
    for (const r of rows) {
      if (!(r.partners || []).length) continue;
      for (const n of r.partners) {
        const k = String(n).toLowerCase();
        const rec = by.get(k) || { name: n, gw: 0, gp: 0, tw: 0, tp: 0, teamed: 0 };
        rec.teamed++;
        rec.gw += r.gw; rec.gp += r.gp;
        if (r.hasWinner) { rec.tp++; if (r.won) rec.tw++; }
        by.set(k, rec);
      }
    }
    const listed = [...by.values()]
      .filter(p => p.teamed >= minTours)
      .sort((a, b) => b.gp - a.gp || b.teamed - a.teamed || a.name.localeCompare(b.name));
    const minPhrase = minTours === 2 ? "teamed with more than once" : (minTours > 2 ? `teamed with at least ${minTours} times` : "");
    if (!listed.length) {
      const why = `${disp} has no counted ${kindBit}partners ${when}${minPhrase ? " " + minPhrase : ""}.`;
      return { info: (why + clipNote + missNote).trim(), final: true, from, to, player: disp, unit: "both", partner: "each" };
    }
    const head = `${disp}'s ${kindBit}record ${when} with different partners${minPhrase ? ", " + minPhrase : ""}:`;
    const lines = listed.map(p => `${shownOf(p.name, cfg, p.name)} — ${fmtPartnerRecord(p.gw, p.gp, p.tw, p.tp)}`);
    const notes = `${clipNote}${missNote}`.trim();
    return { info: `${head}\n${lines.join("\n")}${notes ? "\n" + notes : ""}`.trim(), final: true, from, to, player: disp, unit: "both", partner: "each", rows: listed };
  }
  if (pFilter.kind === "best") {
    const by = new Map();
    for (const r of rows) {
      if (!r.partners.length) continue;
      for (const n of r.partners) {
        const k = String(n).toLowerCase();
        const rec = by.get(k) || { name: n, gw: 0, gp: 0, tw: 0, tp: 0 };
        rec.gw += r.gw; rec.gp += r.gp;
        if (r.hasWinner) { rec.tp++; if (r.won) rec.tw++; }
        by.set(k, rec);
      }
    }
    const all = [...by.values()].sort((a, b) => {
      const ap = a.gp ? a.gw / a.gp : 0, bp = b.gp ? b.gw / b.gp : 0;
      return bp - ap || b.gw - a.gw || b.gp - a.gp || a.name.localeCompare(b.name);
    });
    const ranked = all.filter(p => p.gp >= MIN_PARTNER_GAMES);
    if (!ranked.length) {
      const most = all[0];
      const why = most
        ? `No partner has at least ${MIN_PARTNER_GAMES} ${kindBit}games ${when}. Closest is ${shownOf(most.name, cfg, most.name)}, with ${fmtPartnerRecord(most.gw, most.gp, most.tw, most.tp)}.`
        : `${disp} has no counted ${kindBit}partners ${when}.`;
      return { info: why + clipNote + missNote, final: true, from, to, player: disp, unit: "both", partner: "best" };
    }
    const show = ranked.slice(0, 8);
    const top = show[0];
    let head = `${disp}'s best ${kindBit}partner ${when} is ${shownOf(top.name, cfg, top.name)}, with ${fmtPartnerRecord(top.gw, top.gp, top.tw, top.tp)}.`;
    if (show.length > 1) {
      const rest = show.slice(1).map((p, i) => `${i + 2}. ${shownOf(p.name, cfg, p.name)} — ${fmtPartnerRecord(p.gw, p.gp, p.tw, p.tp)}`);
      head += ` Ranked by game win % (at least ${MIN_PARTNER_GAMES} games):\n1. ${shownOf(top.name, cfg, top.name)} — ${fmtPartnerRecord(top.gw, top.gp, top.tw, top.tp)}\n${rest.join("\n")}`;
    }
    return { info: (head + clipNote + missNote).trim(), final: true, from, to, player: disp, unit: "both", partner: "best", rows: show };
  }

  const resolved = resolvePartnerHandle(pFilter.raw, partners, cfg);
  const pname = resolved.name;
  if (!pname) {
    const asked = pFilter.raw;
    const sugg = resolved.suggestions || [];
    const hint = sugg.length
      ? ` Closest handle${sugg.length === 1 ? "" : "s"}: ${sugg.map(n => shownOf(n, cfg, n)).join(", ")}.`
      : (partners.length ? ` Known ${kindBit}partners ${when} include ${[...new Set(partners)].slice(0, 5).map(n => shownOf(n, cfg, n)).join(", ")}.` : "");
    return {
      info: `${asked} was not one of ${disp}'s ${kindBit}partners ${when}.${hint}${clipNote}${missNote}`.trim(),
      final: true, from, to, player: disp, unit: "both", partner: asked,
    };
  }
  const pkeys = rateNameKeys(pname, cfg);
  const shownP = shownOf(pname, cfg, pname);
  const withRows = rows.filter(r => partnerInRow(r, pkeys));
  const withoutRows = rows.filter(r => !partnerInRow(r, pkeys));
  const withT = tallyRows(withRows);
  const withoutT = tallyRows(withoutRows);
  const main = pFilter.kind === "with" ? withT : withoutT;
  const other = pFilter.kind === "with" ? withoutT : withT;
  const prep = pFilter.kind === "with" ? "with" : "without";
  const otherPrep = pFilter.kind === "with" ? "Without" : "With";
  const head = `${disp}'s ${kindBit}record ${when} ${prep} ${shownP}: ${fmtPartnerRecord(main.gw, main.gp, main.tw, main.tp)}.`;
  const counterpart = `${otherPrep} ${shownP}: ${fmtPartnerRecord(other.gw, other.gp, other.tw, other.tp)}.`;
  return {
    info: `${head}\n${counterpart}${clipNote}${missNote}`.trim(),
    final: true, from, to, player: disp, unit: "both", partner: shownP, filter: pFilter.kind,
    with: withT, without: withoutT,
  };
}

async function playerRate(q, Q, now, intent, ctx) {
  const me = (ctx && ctx.me) || "";
  const firstPerson = SAYS_ME.test(q) || isMePronoun(Q && Q.player);
  const who = resolveAskPlayer(q, Q, me);
  if (firstPerson && !me) return { info: unknownMeMessage(), final: true };
  if (!who) return { info: "Name the player, or ask with \"I\" / \"me\" once your MyLeague name is on this account.", final: true };
  const data = await loadRates(ctx);
  if (!data || !Array.isArray(data.tours) || !data.tours.length)
    return { info: "The tour-entry records this page uses for win rates are not available right now.", final: true };
  const cfg = await loadCfg(ctx);
  const official = officialNames(cfg);
  if (firstPerson && !playerInRates(data, rateNameKeys(who, cfg)))
    return { info: noTourDataMessage(who), final: true, player: who };
  const coverFrom = data.from, coverTo = data.to;
  let [from, to] = boardPeriod(q, now, Q);
  if (/\b(?:all[\s-]*time|ever|overall|career|lifetime|since\s+the\s+start)\b/i.test(q) && !/\b(?:this|last|past)\s+(?:month|week|year)\b|\btoday\b|\byesterday\b/i.test(q)) { from = coverFrom; to = now.date; }
  else if (/\bthis\s+year\b/i.test(q)) { from = `${now.date.slice(0, 4)}-01-01`; to = now.date; }
  const lname = data.league_name || "Diamond Spaders";
  if (to < coverFrom || from > coverTo) {
    return { info: `Win-rate records for ${lname} currently cover ${fmtRange(coverFrom, coverTo)}, which does not include the period asked about (${fmtRange(from, to)}). The MyLeague calendar only keeps about the last 35 days.`, final: true, from, to };
  }
  const keys = rateNameKeys(who, cfg);
  const wantGame = gameFromQ(q, official, Q);
  const pFilter = partnerFilterFromQ(q);
  if (pFilter) {
    return answerPartnerRate({
      q, data, cfg, official, who, keys, wantGame, from, to, lname, pFilter,
      coverFrom, coverTo, now,
    });
  }
  const unit = (intent && intent.unit) || rateUnit(q);
  const rank = wantsRank(q, wantGame);
  const showTours = unit === "tours" || unit === "both";
  const showGames = unit === "games" || unit === "both";
  const showLosses = wantsLosses(q);
  const by = new Map();
  let pending = 0, openN = 0, missingRec = 0;
  for (const t of data.tours) {
    if (t.date < from || t.date > to) continue;
    if (!playerIn(t.players, keys)) continue;
    const label = officialize(t.label || "", official, t.perteam) || "UNKNOWN";
    if (wantGame && !labelsMatch(wantGame, label)) continue;
    if (!tourIsFinished(t)) { openN++; continue; }
    const hasWinner = !!(t.winners && t.winners.length);
    if (!hasWinner) pending++;
    const rec = by.get(label) || { label, played: 0, wins: 0, gPlayed: 0, gWins: 0 };
    if (hasWinner) {
      rec.played++;
      if (playerIn(t.winners, keys)) rec.wins++;
    }
    const wl = recordOf(t, keys);
    if (wl) {
      const g = wl[0] + wl[1];
      if (g > 0) { rec.gWins += wl[0]; rec.gPlayed += g; }
    } else if (showGames) {
      missingRec++;
    }
    by.set(label, rec);
  }
  const disp = shownOf(who, cfg, who);
  const when = periodWords(q, from, to, now);
  const useGamesSort = unit === "games";
  const rows = [...by.values()]
    .filter(r => (showTours && r.played > 0) || (showGames && r.gPlayed > 0))
    .map(r => ({
      ...r,
      pct: r.played ? (100 * r.wins) / r.played : 0,
      gpct: r.gPlayed ? (100 * r.gWins) / r.gPlayed : 0,
    }));
  rows.sort(useGamesSort
    ? (a, b) => b.gpct - a.gpct || b.gWins - a.gWins || b.gPlayed - a.gPlayed || a.label.localeCompare(b.label)
    : (a, b) => b.pct - a.pct || b.wins - a.wins || b.played - a.played || a.label.localeCompare(b.label));
  const coverEnd = coverTo < now.date ? coverTo : now.date;
  // Don't nag when coverage goes through yesterday and today's tours have not finished yet.
  const stale = to > coverTo && coverTo < addDays(now.date, -1);
  const clipNote = (from < coverFrom || stale)
    ? ` Records in the file cover ${fmtRange(coverFrom, coverEnd)}.`
    : "";
  const gaps = (data.gaps || []).filter(d => d >= from && d <= to);
  const gapNote = gaps.length ? ` No entry lists for ${gaps.length} day${gaps.length === 1 ? "" : "s"} in that span (${gaps[0]}${gaps.length > 1 ? "…" : ""}).` : "";
  const pendNote = showTours && (pending || openN)
    ? ` ${pending ? `${pending} finished tour${pending === 1 ? "" : "s"} with no winner posted` : ""}${pending && openN ? " and " : ""}${openN ? `${openN} tour${openN === 1 ? "" : "s"} still in progress` : ""} ${(pending && openN) || pending > 1 || openN > 1 ? "were" : "was"} not counted in the tour record.`
    : (openN && showGames && !showTours
      ? ` ${openN} tour${openN === 1 ? "" : "s"} still in progress ${openN === 1 ? "was" : "were"} not counted.`
      : "");
  const missNote = showGames && missingRec
    ? ` Game records were missing for ${missingRec} tour${missingRec === 1 ? "" : "s"} ${disp} played in that span.`
    : "";
  const gameExplain = showGames ? " A game is one table/match played inside a tour; byes are not counted." : "";
  const tourRows = rows.filter(r => r.played > 0);
  const gameRows = rows.filter(r => r.gPlayed > 0);
  if ((showTours && !tourRows.length && !showGames) || (showGames && !gameRows.length && !showTours) || (!tourRows.length && !gameRows.length)) {
    let why;
    if (showGames && !showTours && missingRec && !gameRows.length) {
      why = `Game-by-game records (each table ${disp} played inside a tour) are not in the file yet${wantGame ? " for " + wantGame : ""} at ${lname} ${when}.`;
    } else if (showGames && !showTours) {
      why = wantGame
        ? `${disp} has no counted ${wantGame} games at ${lname} ${when}.`
        : `${disp} has no counted games at ${lname} ${when}.`;
    } else {
      why = wantGame
        ? `${disp} did not play any finished ${wantGame} tours at ${lname} ${when} that have a posted winner.`
        : `${disp} did not play any finished tours at ${lname} ${when} that have a posted winner.`;
    }
    return { info: why + clipNote + gapNote + pendNote + missNote, final: true, from, to, player: disp, unit };
  }
  const totalP = tourRows.reduce((a, r) => a + r.played, 0);
  const totalW = tourRows.reduce((a, r) => a + r.wins, 0);
  const totalGP = gameRows.reduce((a, r) => a + r.gPlayed, 0);
  const totalGW = gameRows.reduce((a, r) => a + r.gWins, 0);
  const sortRows = useGamesSort ? gameRows : (showTours ? tourRows : gameRows);
  const metricWins = r => useGamesSort ? r.gWins : r.wins;
  const metricPlayed = r => useGamesSort ? r.gPlayed : r.played;
  const metricPct = r => useGamesSort ? r.gpct : r.pct;
  const ordered = intent.worst
    ? [...sortRows].sort((a, b) => metricPct(a) - metricPct(b) || metricWins(a) - metricWins(b) || metricPlayed(b) - metricPlayed(a) || a.label.localeCompare(b.label))
    : sortRows;
  const bestPct = ordered.length ? metricPct(ordered[0]) : 0;
  const leads = ordered.filter(r => metricPct(r) === bestPct);
  const oneTour = r => `${r.label}, with ${fmtRecord(r.wins, r.played, "tours", showLosses)}`;
  const oneGame = r => `${r.label}, with ${fmtRecord(r.gWins, r.gPlayed, "games", showLosses)}`;
  const one = useGamesSort ? oneGame : oneTour;
  const kind = wantGame || "game type";
  const bothLine = r => {
    const parts = [];
    if (showTours && r.played) parts.push(fmtRecord(r.wins, r.played, "tours", showLosses));
    if (showGames && r.gPlayed) parts.push(fmtRecord(r.gWins, r.gPlayed, "games", showLosses));
    return parts.join(", and ");
  };
  const overallParts = [];
  if (showTours && totalP) overallParts.push(fmtRecord(totalW, totalP, "tours", showLosses));
  if (showGames && totalGP) overallParts.push(fmtRecord(totalGW, totalGP, "games", showLosses));
  const overall = overallParts.length ? `Overall: ${overallParts.join(", and ")}.` : "";
  const recordLine = overallParts.join(", and ");
  let head;
  if (wantGame) {
    const r = rows[0];
    head = `${disp}'s ${wantGame} record at ${lname} ${when} is ${bothLine(r)}.`;
  } else if (!rank) {
    head = recordLine
      ? `${disp}'s record at ${lname} ${when} is ${recordLine}.`
      : `${disp} has no counted record at ${lname} ${when}.`;
  } else if (!ordered.length && showGames && showTours && gameRows.length) {
    // Tour winners were not posted, but games exist.
    const gOrdered = [...gameRows].sort((a, b) => b.gpct - a.gpct || b.gWins - a.gWins || b.gPlayed - a.gPlayed || a.label.localeCompare(b.label));
    head = `${disp}'s best ${kind} by games at ${lname} ${when} is ${oneGame(gOrdered[0])}.`;
  } else if (intent.worst) {
    head = leads.length === 1
      ? `${disp}'s worst ${kind} at ${lname} ${when} is ${one(leads[0])}.`
      : `${disp}'s worst ${kind}s at ${lname} ${when} are tied: ${joinAnd(leads.map(r => `${r.label} (${fmtPct(metricWins(r), metricPlayed(r))}, ${metricWins(r)}/${metricPlayed(r)})`))}.`;
  } else {
    head = leads.length === 1
      ? `${disp}'s best ${kind} at ${lname} ${when} is ${one(leads[0])}.`
      : `${disp}'s best ${kind}s at ${lname} ${when} are tied: ${joinAnd(leads.map(r => `${r.label} (${fmtPct(metricWins(r), metricPlayed(r))}, ${metricWins(r)}/${metricPlayed(r)})`))}.`;
  }
  if (rank && !intent.worst && !wantGame && leads.length === 1 && metricPlayed(leads[0]) === 1) {
    const fuller = sortRows.filter(r => metricPlayed(r) > 1);
    if (fuller.length && fuller[0].label !== leads[0].label)
      head += ` Among game types played more than once, the best is ${one(fuller[0])}.`;
  }
  if (rank && unit === "both" && !wantGame && tourRows.length && gameRows.length) {
    const gBest = [...gameRows].sort((a, b) => b.gpct - a.gpct || b.gWins - a.gWins || b.gPlayed - a.gPlayed || a.label.localeCompare(b.label))[0];
    if (gBest && leads.length === 1 && gBest.label !== leads[0].label)
      head += ` By games, the best is ${oneGame(gBest)}.`;
  }
  const tableLine = r => unit === "both"
    ? `${r.label} — ${bothLine(r)}`
    : unit === "games"
      ? `${r.label} — ${r.gPlayed} played, ${r.gWins} win${r.gWins === 1 ? "" : "s"}, ${fmtPct(r.gWins, r.gPlayed)}`
      : `${r.label} — ${r.played} played, ${r.wins} win${r.wins === 1 ? "" : "s"}, ${fmtPct(r.wins, r.played)}`;
  const table = rows.map(tableLine).join("\n");
  const body = rank ? `By variation, highest win % first:\n${table}\n\n${overall}` : overall;
  return { info: `${head}\n\n${body}${clipNote}${gapNote}${pendNote}${missNote}${gameExplain}`.trim(), final: true, from, to, player: disp, unit, game: wantGame || "", rank, rows, totalP, totalW, totalGP, totalGW };
}

// Every tour the player played in [from,to] across the given leagues, newest info first from the logs.
async function playerDetail(Q, now, slugs, ctx) {
  const cfg = await loadCfg(ctx), labelOf = makeLabeler(cfg), hidden = new Set((cfg.hidden || []).map(String));
  let from = validDate(Q.date_from) ? Q.date_from : now.date, to = validDate(Q.date_to) ? Q.date_to : from;
  if (to < from) [from, to] = [to, from];
  if (to > now.date) to = now.date > from ? now.date : from;           // played = today or earlier (plus today's not-yet-finished)
  if (from < addDays(now.date, -MAX_DAYS)) return { info: `Only the last ${MAX_DAYS} days of tours can be searched for who played.`, final: true };
  let regBudget = 10, partnerBudget = 12;                               // max TEAMS-page lookups per question (registration / partner checks)
  const out = { player: display(Q.player), from, to, leagues: [], notfound: [], err: [] };
  await Promise.all(slugs.map(async slug => {
    try {
      let h = null, canon = null;
      for (const nm of [Q.player, ...[...playerKeys(Q.player)].filter(x => x !== Q.player.toLowerCase())]) { h = await buxlog(slug, nm); if (h) break; }
      if (h) canon = h.name;
      const keys = keySet(Q.player, canon);
      if (canon) out.player = display(canon);
      const cal = await range(slug, from, to);
      const logged = new Map((h ? h.list : []).map(x => [String(x.id), x]));
      const rows = []; let leagueReg = 0;
      for (const t of cal) {
        if (t.status === "cancelled") continue;
        const lg = logged.get(String(t.id));
        const base = { slug, league: leagueName(slug), id: t.id, date: t.date, h: t.h, m: t.m, td: t.td, game: labelOf(t, slug), perteam: +t.perteam || 1,
          status: t.status, winners: t.winners, place: lg ? lg.place : "" };
        if (hidden.has(String(t.id)) && !(lg && lg.place)) continue; // hidden = cancelled/withdrawn from the board
        if (lg) { rows.push({ ...base, how: "log" }); continue; }
        const feedWin = t.winners.some(w => namesMatch(keys, w));
        if (feedWin) { rows.push({ ...base, how: "feed", place: "1" }); continue; }
        if (t.status === "not finished" && t.date >= addDays(now.date, -1) && ++leagueReg <= 4 && regBudget-- > 0) {   // registered but no fee/placing yet
          const ts = await teams(t, slug).catch(() => null);
          if (ts && ts.some(x => x.players.some(p => namesMatch(keys, p)))) rows.push({ ...base, how: "reg" });
        }
      }
      // partner / team for team tours
      await Promise.all(rows.filter(r => r.perteam > 1).map(async r => {
        if (partnerBudget-- <= 0) return;
        const t = cal.find(x => String(x.id) === String(r.id));
        const ts = await teams(t, slug).catch(() => null);
        const mine = ts && ts.find(x => x.players.some(p => namesMatch(keys, p)));
        if (mine) { r.team = mine.team; r.partners = mine.players.filter(p => !namesMatch(keys, p)).map(display); if (r.place === "" && t.winners.length === 1 && mine.team.toLowerCase().replace(/\s*\(\d+\)$/, "") === t.winners[0].toLowerCase().replace(/\s*\(\d+\)$/, "")) r.place = "1"; }
      }));
      rows.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.h * 60 + a.m) - (b.h * 60 + b.m));
      if (!h && !rows.length) out.notfound.push(leagueName(slug)); else out.leagues.push({ slug, league: leagueName(slug), rows, known: !!h });
    } catch (e) { out.err.push(leagueName(slug)); if (ctx.debug) console.log("ERR", slug, e && e.stack); }
  }));
  const ord = Object.keys(REG.leagues); out.leagues.sort((a, b) => ord.indexOf(a.slug) - ord.indexOf(b.slug));
  return out;
}
function rowLine(r, multiday) {
  let res;
  if (r.place) res = ordinal(r.place);
  else if (r.how === "reg") res = "registered, not finished yet";
  else if (r.status === "finished") res = "played, did not place";
  else res = "in progress / no result yet";
  const bits = [`${multiday ? fmtDate(r.date).replace(/, \d{4}$/, "") + " " : ""}${fmtTime(r.h, r.m)}`, r.game + (r.td ? ` (TD ${display(r.td)})` : ""), res];
  if (r.partners && r.partners.length) bits.push(`with ${r.partners.join(" & ")}${r.team ? ` as "${r.team}"` : ""}`);
  return "• " + bits.join(" — ");
}
function playedAnswer(D, Q, mode) {
  const period = D.from === D.to ? (D.to === etNow().date ? `today (${fmtDate(D.to)})` : `on ${fmtDate(D.to)}`) : `from ${fmtDate(D.from)} to ${fmtDate(D.to)}`;
  const multiday = D.from !== D.to, who = D.player;
  let rows = D.leagues.flatMap(l => l.rows);
  if (mode === "wins") rows = rows.filter(r => r.place === "1");
  const nl = D.leagues.filter(l => (mode === "wins" ? l.rows.some(r => r.place === "1") : l.rows.length)).length;
  if (!rows.length) {
    if (!D.leagues.some(l => l.known) && D.leagues.length === 0 && D.err.length === 0) return `No player named ${who} was found in ${D.notfound.join(", ")}.`;
    return `${who} ${mode === "wins" ? "didn't win any tours" : "didn't play in any tours"} ${period} (searched ${[...D.leagues.map(l => l.league), ...D.notfound].join(", ")}).`
      + (D.err.length ? ` Could not be read: ${D.err.join(", ")}.` : "");
  }
  const won = rows.filter(r => r.place === "1").length;
  let txt = mode === "wins"
    ? `${who} won ${rows.length} tour${rows.length > 1 ? "s" : ""} ${period}:`
    : `${who} played ${rows.length} tour${rows.length > 1 ? "s" : ""} ${period}${won ? ` and won ${won}` : ""}:`;
  for (const l of D.leagues) {
    const rs = mode === "wins" ? l.rows.filter(r => r.place === "1") : l.rows;
    if (!rs.length) continue;
    if (nl > 1) txt += `\n${l.league}:`;
    txt += "\n" + rs.map(r => rowLine(r, multiday)).join("\n");
  }
  if (D.err.length) txt += `\n(Could not be read: ${D.err.join(", ")}.)`;
  return txt;
}

// Who played in a tour: the tour's TEAMS page.
async function participants(Q, now, slug, ctx) {
  const cfg = await loadCfg(ctx), labelOf = makeLabeler(cfg), lname = leagueName(slug);
  const day = validDate(Q.date_to) ? Q.date_to : validDate(Q.date_from) ? Q.date_from : now.date;
  const tours = (await range(slug, day, day)).filter(t => t.status !== "cancelled");
  if (!tours.length) return { info: `No ${lname} tours are listed for ${fmtDate(day)}.`, final: true };
  if (!/^\d{1,2}:\d{2}$/.test(Q.time || "")) return { info: `Which tour? Name its start time, for example "who played in the 6:15" (${lname} tours on ${fmtDate(day)}: ${tours.map(t => fmtTime(t.h, t.m).replace(" ET", "")).join(", ")}).`, final: true };
  const [hh, mm] = Q.time.split(":").map(Number), want = hh * 60 + mm;
  let best = tours[0];
  for (const t of tours) if (Math.abs(t.h * 60 + t.m - want) < Math.abs(best.h * 60 + best.m - want)) best = t;
  const near = Math.abs(best.h * 60 + best.m - want) > 20 ? `No ${lname} tour at ${fmtTime(hh, mm)}; nearest is ` : "";
  const head = `${fmtTime(best.h, best.m)} ${labelOf(best, slug)} (TD ${display(best.td)}, ${fmtDate(best.date)}, ${lname})`;
  const ts = await teams(best, slug).catch(() => null);
  if (!ts || !ts.length) return { info: `${near}${head}: the entrant list could not be read.`, final: true };
  const n = ts.reduce((a, x) => a + x.players.length, 0);
  const lines = ts.map(x => x.players.length > 1 || best.perteam > 1 ? `${x.team ? x.team + ": " : ""}${x.players.map(display).join(" & ")}` : x.players.map(display).join(""));
  const sep = best.perteam > 1 ? "\n• " : ", ";
  let txt = `${near}${head} has ${n} player${n === 1 ? "" : "s"} entered${best.perteam > 1 ? ` (${ts.length} teams)` : ""}:${best.perteam > 1 ? sep : " "}${lines.join(sep)}`;
  if (best.winners.length) txt += `\nWinner: ${best.winners.map(display).join(" & ")}.`;
  else if (best.status === "not finished") txt += "\nNo winner yet.";
  return { info: txt, final: true };
}

// ---------------- run the query
async function run(Q, now, ctx) {
  const slug = leagueSlugForQ((ctx && ctx.q) || ASK_Q, Q);
  if (!slug) return { info: `The league "${Q.league}" is not in the list of leagues this page can read.` };
  const lname = leagueName(slug);
  if (Q.ask === "participants") {
    if (!Q.player) return participants(Q, now, slug, ctx);
    Q.ask = "player_tours";
  }
  if (Q.ask === "player_tours" && Q.detail) {
    if (!Q.player) return { league: lname, info: "The question does not name a player (\"I\" or \"me\" can't be identified here), so no player's tours could be listed.", final: true };
    const D = await playerDetail(Q, now, Q.all_leagues ? Object.keys(REG.leagues) : [slug], ctx);
    if (D.final) return D;
    return { info: playedAnswer(D, Q, Q.wins ? "wins" : "played"), final: true };
  }
  if (Q.ask === "player_tours") {
    if (!Q.player) return { league: lname, info: "The question does not name a player (\"I\" or \"me\" can't be identified here), so no player's tours could be counted." };
    if (Q.latest) { // "last/most recent tour": answer only the single newest tour
      const slugs = Q.all_leagues ? Object.keys(REG.leagues) : [slug];
      const res = await Promise.all(slugs.map(s => playerTours(s, Q).catch(() => null)));
      const mins = x => { const m = String(x.time).match(/(\d+):(\d+)\s*([AP]M)/i); return m ? (+m[1] % 12 + (/p/i.test(m[3]) ? 12 : 0)) * 60 + +m[2] : 0; };
      let best = null, who = display(Q.player);
      for (const r of res) { if (!r || !r.list || !r.list.length) continue; if (r.player) who = r.player;
        const x = r.list[r.list.length - 1], k = `${x.date} ${String(mins(x)).padStart(4, "0")}`;
        if (!best || k > best.k) best = { k, x, league: r.league }; }
      if (!best) return { info: `No tour history was found for a player named ${who}.`, final: true };
      const x = best.x;
      return { info: `${who}'s last recorded tour: ${best.league}, tour ${x.id}, entered ${x.time} ${fmtDate(x.date)}${x.place ? `, finished place ${x.place}` : ""}.`, final: true };
    }
    if (Q.all_leagues) {
      const slugs = Object.keys(REG.leagues);
      const res = await Promise.all(slugs.map(s => playerTours(s, Q).catch(() => ({ league: leagueName(s), error: true }))));
      const lines = [], none = [], nohist = [], err = [];
      let who = display(Q.player), period = "";
      for (const r of res) {
        if (r.error) { err.push(r.league); continue; }
        if (r.player) who = r.player;
        if (!period && r.period) period = r.period;
        if (!r.tours_played) { (r.player ? none : nohist).push(r.league); continue; }
        const L = r.list || [];
        let detail;
        if (L.length <= 15) detail = L.map(x => `tour ${x.id} (entered ${x.time}${r.multiday ? " " + fmtDate(x.date) : ""}${x.place ? `, place ${x.place}` : ""})`).join("; ");
        else { // long history: group by day, newest first, so every tour is still listed
          const byDay = new Map();
          for (const x of [...L].reverse()) { if (!byDay.has(x.date)) byDay.set(x.date, []); byDay.get(x.date).push(`${x.id} ${x.time}${x.place ? ` (place ${x.place})` : ""}`); }
          detail = [...byDay].map(([d, a]) => `${fmtDate(d)}: ${a.join(", ")}`).join(" | ");
        }
        lines.push(`${r.league}: ${r.tours_played} tour${r.tours_played > 1 ? "s" : ""}${detail ? " - " + detail : ""}.`);
      }
      const ranged = !!(validDate(Q.date_from) || validDate(Q.date_to));
      let txt = lines.length ? `${who}, ${ranged ? period : "all recorded tours"}: ${lines.join(" ")}` : `${who} played in no tours in any league${ranged ? ` (${period})` : ""}. Leagues searched: ${slugs.map(leagueName).join(", ")}.`;
      if (lines.length && none.length) txt += ` No tours in: ${none.join(", ")}.`;
      if (nohist.length) txt += ` No player named ${who} in: ${nohist.join(", ")}.`;
      if (err.length) txt += ` Could not be read: ${err.join(", ")}.`;
      return { info: txt, final: true };
    }
    return playerTours(slug, Q);
  }
  let from = validDate(Q.date_from) ? Q.date_from : now.date, to = validDate(Q.date_to) ? Q.date_to : from;
  if (to < from) [from, to] = [to, from];
  if (Q.ask === "last_win") { to = now.date; from = addDays(now.date, -MAX_DAYS); }
  if (from < addDays(now.date, -MAX_DAYS)) return { info: `Only the last ${MAX_DAYS} days of tours can be searched.` };
  if (to > addDays(now.date, 14)) to = addDays(now.date, 14);
  const tours = await range(slug, from, to);
  const base = { league: lname, dates: from === to ? fmtDate(from) : `${fmtDate(from)} to ${fmtDate(to)}` };
  const ask = Q.ask;
  if (ask === "unsupported") return { ...base, info: "That kind of information is not in the MyLeague tour data this page can read (it has tours, TDs, game types, winners, player records and the league member list)." };

  if (["winner", "players", "td", "game"].includes(ask) || (ask === "list" && Q.time)) {
    const day = tours.filter(t => t.date === to);
    if (!day.length) return { ...base, info: `No ${lname} tours are listed for ${fmtDate(to)}.` };
    if (!/^\d{1,2}:\d{2}$/.test(Q.time || "")) {
      if (ask === "list" || day.length > 1) return { ...base, tours_that_day: day.map(brief) };
    }
    const cfg = await loadCfg(ctx);
    const labelOf = makeLabeler(cfg);
    const [hh, mm] = (Q.time || "00:00").split(":").map(Number), want = hh * 60 + mm;
    let best = day[0];
    for (const t of day) if (Math.abs(t.h * 60 + t.m - want) < Math.abs(best.h * 60 + best.m - want)) best = t;
    const exact = !Q.time || Math.abs(best.h * 60 + best.m - want) <= 20;
    const labeled = { ...best, status: clockStatus(best, now), game: labelOf(best, slug) };
    const tour = brief(labeled, labeled.game);
    if (!exact) tour.nearest = `No tour at ${fmtTime(hh, mm)}; this is the nearest tour that day.`;
    const pl = await winnerPlayers(best, slug);
    if (pl) tour.winning_team_players = pl;
    else if (+best.perteam > 1 && best.winners.length === 1) tour.winning_team_players = "not available";
    return { ...base, tour };
  }
  if (ask === "count_tours" || ask === "list") {
    const done = tours.filter(t => t.status === "finished"), canc = tours.filter(t => t.status === "cancelled");
    const r = { ...base, tours_listed: tours.length, finished: done.length, cancelled: canc.length, not_finished: tours.length - done.length - canc.length };
    const cfgL = await loadCfg(ctx), labelList = makeLabeler(cfgL);
    if (ask === "list" || tours.length <= 25) r.tours = tours.map(t => ({ time: fmtTime(t.h, t.m), date: fmtDate(t.date), td: t.td, game: labelList(t, slug), status: clockStatus(t, now), winners: t.winners.map(display) }));
    return r;
  }
  if (ask === "player_wins" || ask === "last_win") {
    if (!Q.player) return { ...base, info: "No player name was found in the question." };
    const keys = playerKeys(Q.player);
    const won = tours.filter(t => t.winners.some(w => keys.has(w.toLowerCase())));
    const name = display(Q.player);
    if (ask === "last_win") {
      const last = won[won.length - 1];
      return last ? { ...base, player: name, last_win: brief(last) } : { ...base, player: name, info: `${name} has no ${lname} tour wins listed in the last ${MAX_DAYS} days.` };
    }
    const labelWins = makeLabeler(await loadCfg(ctx));
    return { ...base, player: name, wins: won.length, tours_won: won.map(t => `${fmtDate(t.date)} ${fmtTime(t.h, t.m)} ${labelWins(t, slug)}`),
      note: "Counts tours where the feed lists the player as a winner; team tours that list only a team name are not counted." };
  }
  return { info: "I couldn't work that one out. Try asking like: \"my CUT record this month\", \"who won the 7:15 yesterday\", \"who won the most tours this week\", or \"how many people played the 9:15\".", final: true };
}


function phraseTour(Q, data) {
  if (!data) return "";
  if (data.info && (data.final || !data.tour)) return data.info;
  const t = data.tour;
  if (!t) return data.info || "";
  const when = `${t.date} ${t.time}`;
  const game = officialize(t.game, officialNames(), t.players_per_team) || t.game || "tour";
  const td = t.td ? `, hosted by ${t.td},` : "";
  const want = officialize(Q.game, officialNames()) || "";
  const mismatch = want && !labelsMatch(want, game);
  const st = String(t.status || "");
  const wins = (t.winners || []).filter(Boolean);
  const team = Array.isArray(t.winning_team_players) ? t.winning_team_players.filter(Boolean) : [];
  const who = (team.length ? team : wins).join(" and ");
  const near = t.nearest ? ` ${t.nearest}` : "";
  const extra = team.length && team.join(" and ") !== wins.join(" and ") ? ` The winning team was ${team.join(" and ")}.` : "";
  const differ = mismatch ? `The ${when} tour${td} was ${game}, not ${want}.` : "";
  if (mismatch && Q.ask === "game") return `${differ}${near}`.trim();
  if (/cancel/i.test(st))
    return (mismatch ? `${differ} It was cancelled.` : `The ${when} ${game}${td} was cancelled.`).replace(/\s+/g, " ").replace(/ ,/g, ",").trim();
  if (Q.ask === "td")
    return mismatch ? `${differ} It was hosted by ${t.td || "an unlisted TD"}.` : `The ${when} ${game} was hosted by ${t.td || "an unlisted TD"}.`;
  if (Q.ask === "game")
    return `The ${when} tour${td} is ${game}.`;
  if (/upcoming/i.test(st))
    return mismatch ? `${differ} It is upcoming.` : `The ${when} ${game}${td} is upcoming.`;
  if (/in\s*progress/i.test(st))
    return mismatch ? `${differ} It is in progress.` : `The ${when} ${game}${td} is in progress.`;
  if (!wins.length)
    return mismatch ? `${differ} No winner is posted yet.` : `The ${when} ${game}${td} has no winner posted yet.`;
  if (mismatch)
    return `${differ} It was won by ${who}.${extra}${near}`.replace(/\.\s*\./g, ".").trim();
  return `The ${when} ${game}${td} was won by ${who}.${extra}${near}`.replace(/\.\s*\./g, ".").trim();
}

// Classify common questions without waiting on Workers AI (which can hang and freeze the page).
function simpleTourQ(q, now) {
  const tm = q.match(/\b(?:the\s+)?(\d{1,2}):(\d{2})\s*(am|pm)?\b/i);
  if (!tm) return null;
  let h = +tm[1], mi = +tm[2];
  const ap = (tm[3] || "").toLowerCase();
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (!ap && h >= 1 && h <= 7) h += 12; // same convention as PARSE_SYS
  let ask = "";
  if (/\bwho\s+(?:ran|hosted)\b|\bwho\s+was\s+the\s+td\b|\bwhich\s+td\b/i.test(q)) ask = "td";
  else if (/\b(?:what|which)\s+(?:game|format|variation|type)\b/i.test(q)) ask = "game";
  else if (/\bwho\s+(?:played|entered|is\s+in|was\s+in|joined)\b/i.test(q)) ask = "participants";
  else if (/\bhow\s+many\s+(?:people|players|entrants|entries|teams|folks|ppl)\b|\bhow\s+many\s+(?:played|entered|joined)\b|\b(?:headcount|turnout|entry\s+count)\b/i.test(q)) ask = "participants";
  else if (/\bwho\s+won\b|\bwinners?\b/i.test(q)) ask = "winner";
  else return null;
  const day = dayFromQ(q, now);
  const per = day ? [day, day] : periodFromQ(q, now);
  const from = per ? per[0] : now.date, to = per ? per[1] : now.date;
  const game = gameFromQ(q, officialNames(), {}) || "";
  return { ask, player: "", date_from: from, date_to: to, league: "", game, time: `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`, td: "" };
}

function shouldCacheAnswer(answer) {
  const t = String(answer || "");
  return t && !/could not be reached/i.test(t) && !/not configured/i.test(t) && !/taking too long/i.test(t);
}


// ---------------- head-to-head from MyLeague STANDINGS brackets
// Source: https://cgi6.igl.net/tourneysystem/standings.php?tcount=<id>&path=diamondspaders
// A game is one table in the single-elim bracket (often 2 or 3 players in CUT). Byes are not games.
const H2H_COMMON = /^(a|an|the|of|in|on|at|to|for|from|and|or|as|is|was|are|were|be|been|being|has|have|had|did|does|do|how|many|much|more|most|least|few|some|any|all|both|each|every|other|others|same|such|own|no|not|only|just|also|even|very|than|then|that|this|these|those|which|what|whats|what's|who|whom|whose|why|when|where|she|he|her|him|hers|his|they|them|their|theirs|we|us|our|you|your|yours|it|its|one|two|win|wins|won|winning|winner|winners|loss|losses|lost|record|outcome|result|results|score|scores|game|games|match|matches|table|tables|tour|tours|tournament|tournaments|played|play|plays|playing|entered|joined|against|versus|vs|between|with|without|into|onto|over|under|about|after|before|since|until|during|while|if|so|but|by|per|up|out|off|down|again|once|times|first|next|last|past|previous|current|today|yesterday|tonight|tomorrow|week|month|year|day|days|morning|afternoon|evening|night|cut|cuts|singles|single|partners|partner|pards|pard|pab|sui|suicide|different|various|multiple|several|another|someone|anyone|anybody|somebody|everyone|everybody|nobody|myself|yourself|himself|herself|themselves|itself|i|me|my|mine|ive|im|id)$/i;
const H2H_SHAPE = /\b(?:head\s*-?\s*to\s*-?\s*head|\bh2h\b|\bbetween\b|\bversus\b|\bvs\.?\b|\bagainst\b|\boutcome\b|\brecord\b|\bboth\s+played\b|\bhow\s+(?:many|did|do|have|has)\b|\bhow\s+many\s+did\b)\b/i;
function knownPlayerIndex() {
  if (ETC.knownPlayers) return ETC.knownPlayers;
  const map = new Map();
  const add = n => {
    const raw = String(n || "").trim();
    if (!raw || raw.length < 2) return;
    if (H2H_COMMON.test(raw)) return;
    const k = raw.toLowerCase();
    if (!map.has(k)) map.set(k, raw);
    const compact = k.replace(/[_\s]+/g, "");
    if (compact.length >= 2 && compact !== k && !map.has(compact) && !H2H_COMMON.test(compact)) map.set(compact, raw);
  };
  for (const t of (RATES && RATES.tours) || []) {
    for (const p of t.players || []) add(p);
    for (const p of t.winners || []) add(p);
  }
  for (const t of Object.values((H2H && H2H.tours) || {})) {
    for (const p of t.players || []) add(p);
    for (const p of t.winners || []) add(p);
    for (const m of t.matches || []) {
      for (const p of m.players || []) add(p);
      if (m.winner) add(m.winner);
    }
  }
  for (const [shown, real] of Object.entries((REG && REG.aliases) || {})) { add(shown); add(real); }
  const keys = [...map.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b));
  return (ETC.knownPlayers = { map, keys });
}
function namedPlayersInQ(q) {
  const { map, keys } = knownPlayerIndex();
  const lower = String(q || "").toLowerCase();
  const used = new Array(lower.length).fill(false);
  const found = [];
  const seen = new Set();
  for (const k of keys) {
    const rx = new RegExp("(^|[^a-z0-9_])(" + k.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&") + ")(?![a-z0-9_])", "gi");
    let m;
    while ((m = rx.exec(lower))) {
      const start = m.index + m[1].length, end = start + m[2].length;
      let overlap = false;
      for (let i = start; i < end; i++) if (used[i]) { overlap = true; break; }
      if (overlap) continue;
      for (let i = start; i < end; i++) used[i] = true;
      const disp = map.get(k);
      const id = String(disp || "").toLowerCase();
      if (disp && !seen.has(id)) { seen.add(id); found.push(disp); }
    }
  }
  return found;
}
function h2hPeriod(q, now) {
  const [y, mo] = now.date.split("-").map(Number);
  if (/\bthis month\b/i.test(q)) return monthSpan(y, mo, now.date);
  if (/\blast month\b/i.test(q) && !/\blast 30\b|\bpast 30\b|\bpast month\b/i.test(q))
    return monthSpan(mo === 1 ? y - 1 : y, mo === 1 ? 12 : mo - 1, now.date);
  const lastN = q.match(/\b(?:last|past)\s+(\d{1,3})\s+days?\b/i);
  if (lastN) {
    const n = Math.max(1, Math.min(180, +lastN[1]));
    return [addDays(now.date, -(n - 1)), now.date];
  }
  const wd = new Date(now.date + "T12:00:00Z").getUTCDay(), mon = addDays(now.date, -((wd + 6) % 7));
  if (/\blast week\b/i.test(q) && !/\blast 7\b|\bpast 7\b|\bpast week\b/i.test(q)) return [addDays(mon, -7), addDays(mon, -1)];
  if (/\b(?:past|last)\s+(?:week|7 days)\b|\bpast\s+seven\s+days\b/i.test(q)) return [addDays(now.date, -6), now.date];
  if (/\bthis week\b/i.test(q)) return [mon, now.date];
  const text = String(q || "");
  const hasExplicitDay = /\b(?:january|february|march|april|june|july|august|september|october|november|december|jan\.?|feb\.?|mar\.?|apr\.?|jun\.?|jul\.?|aug\.?|sept?\.?|oct\.?|nov\.?|dec\.?)\s+\d{1,2}/i.test(text)
    || /\b\d{1,2}[/.-]\d{1,2}/.test(text)
    || /\bon\s+(?:the\s+)?\d{1,2}(?:st|nd|rd|th)\b/i.test(text)
    || /\b(?:20\d{2})-\d{1,2}-\d{1,2}\b/.test(text);
  if (!hasExplicitDay) {
    const named = q.match(/\b(january|february|march|april|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)(?:\s+(\d{4}))?\b/i);
    const may = !named && q.match(/\bin\s+may(?:\s+(\d{4}))?\b|\bmay\s+(\d{4})\b/i);
    if (named || may) {
      let month, year;
      if (may) { month = 5; year = +(may[1] || may[2] || 0); }
      else { month = MONTH_NUM[named[1].toLowerCase()]; year = +(named[2] || 0); }
      if (!year) { year = y; if (month > mo) year = y - 1; }
      return monthSpan(year, month, now.date);
    }
  }
  const one = dayFromQ(q, now);
  if (one) return [one, one];
  return periodFromQ(q, now);
}
function h2hPlayersFromQ(q, me) {
  const named = namedPlayersInQ(q);
  const saysMe = SAYS_ME.test(q) || /\bmyself\b/i.test(q);
  if (named.length >= 2) {
    let a = named[0], b = named[1];
    if (me) {
      const meL = me.toLowerCase();
      const mine = named.find(n => n.toLowerCase() === meL);
      const other = named.find(n => n.toLowerCase() !== meL);
      if (mine && other) { a = mine; b = other; }
    }
    return { a, b };
  }
  if (named.length === 1) {
    if (saysMe) {
      if (!me) return { needMe: true };
      if (named[0].toLowerCase() === me.toLowerCase()) return null;
      return { a: me, b: named[0] };
    }
    return null;
  }
  return null;
}
function h2hIntent(q, me) {
  const pair = h2hPlayersFromQ(q, me);
  if (!pair) return null;
  const shaped = H2H_SHAPE.test(q)
    || (/\b(?:games?|matches|tables?)\b/i.test(q) && /\b(?:and|with|between|versus|vs\.?|against|both)\b/i.test(q))
    || (/\b(?:games?|matches|tables?|tours?)\b/i.test(q) && /\bboth\s+played\b/i.test(q));
  if (!shaped) return null;
  return { ...pair, game: gameFromQ(q, officialNames(), {}) || "" };
}
async function loadH2H(ctx) {
  if (ETC.h2h && Date.now() - ETC.h2h.t < 60000) return ETC.h2h.v;
  let v = null;
  try {
    const r = await ctx.env.ASSETS.fetch(new Request(new URL("/ask/h2h_matches.json", ctx.url)));
    if (r.ok) v = await r.json();
  } catch (_) {}
  if (!v || !v.tours || typeof v.tours !== "object") v = H2H;
  ETC.h2h = { t: Date.now(), v };
  return v;
}
function slotParse(text) {
  const m = String(text || "").trim().match(/^\((\d+|N\/A)\)\s+(.+)$/);
  if (!m) return null;
  const seed = m[1], name = m[2].trim();
  const bye = seed.toUpperCase() === "N/A" || name.toLowerCase() === "bye";
  return { seed, name, bye };
}
function parseStandingsHtml(page) {
  if (!page || /invalid\s+tourney/i.test(page)) return null;
  const html = String(page).replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "");
  const tables = [];
  const stack = [];
  const re = /<\/?(table|tr|td|img)\b([^>]*)>|<\/?[a-zA-Z][^>]*>|([^<]+)/gi;
  let m;
  while ((m = re.exec(html))) {
    const raw = m[0], tag = (m[1] || "").toLowerCase(), attrs = m[2] || "", text = m[3];
    const close = raw.startsWith("</");
    if (!tag && text == null) continue; // other tags such as <font> / <b> / <br>
    if (text != null) {
      if (stack.length && stack[stack.length - 1].tdDepth && text.trim())
        stack[stack.length - 1].parts.push(text.trim());
      continue;
    }
    if (tag === "table") {
      if (close) { if (stack.length) stack.pop(); }
      else {
        const t = { rows: [], cur: null, tdDepth: 0, parts: [], bg: "" };
        tables.push(t); stack.push(t);
      }
    } else if (tag === "tr" && stack.length && !close) {
      const row = [];
      stack[stack.length - 1].cur = row;
      stack[stack.length - 1].rows.push(row);
    } else if (tag === "td" && stack.length) {
      const t = stack[stack.length - 1];
      if (!close) {
        t.tdDepth++;
        if (t.tdDepth === 1) {
          t.parts = [];
          const bg = /bgcolor\s*=\s*["']?([#\w]+)/i.exec(attrs);
          t.bg = bg ? bg[1] : "";
        }
      } else if (t.tdDepth) {
        t.tdDepth--;
        if (t.tdDepth === 0 && t.cur) {
          const cellText = t.parts.join(" ").replace(/\s+/g, " ").trim();
          t.cur.push({ t: cellText, bg: t.bg || "" });
        }
      }
    } else if (tag === "img" && stack.length && stack[stack.length - 1].tdDepth) {
      stack[stack.length - 1].parts.push("[img]");
    }
  }
  let best = null, bestN = 0;
  for (const t of tables) {
    let n = 0;
    for (const row of t.rows) for (const c of row) if (slotParse(c.t)) n++;
    if (n > bestN) { bestN = n; best = t; }
  }
  if (!best || !best.rows.length) return null;
  const grid = best.rows;
  const ncol = Math.max(0, ...grid.map(r => r.length));
  const cols = [];
  for (let c = 0; c < ncol; c++) {
    let names = 0, reserved = 0;
    for (const row of grid) {
      if (c >= row.length) continue;
      if (slotParse(row[c].t)) names++;
      else {
        const bg = String(row[c].bg || "").toLowerCase();
        if (!row[c].t && bg && bg !== "ffffff" && bg !== "white" && bg !== "#ffffff") reserved++;
      }
    }
    if (names || reserved) cols.push(c);
  }
  if (cols.length < 2) return null;
  const slots = (col, includeEmpty) => {
    const out = [];
    grid.forEach((row, r) => {
      if (col >= row.length) return;
      const s = slotParse(row[col].t);
      if (s) { out.push({ ...s, row: r, empty: false }); return; }
      if (includeEmpty) {
        const bg = String(row[col].bg || "").toLowerCase();
        if (!row[col].t && bg && bg !== "ffffff" && bg !== "white" && bg !== "#ffffff")
          out.push({ row: r, seed: "", name: "", bye: false, empty: true });
      }
    });
    return out;
  };
  const matches = [];
  for (let ri = 0; ri < cols.length - 1; ri++) {
    const feeders = slots(cols[ri], false);
    const winners = slots(cols[ri + 1], true);
    if (!feeders.length || !winners.length) continue;
    const groups = winners.map(() => []);
    for (const f of feeders) {
      let bi = 0, bd = Infinity;
      winners.forEach((w, i) => {
        const d = Math.abs(w.row - f.row);
        if (d < bd || (d === bd && w.row < winners[bi].row)) { bd = d; bi = i; }
      });
      groups[bi].push(f);
    }
    winners.forEach((w, i) => {
      const actual = groups[i].filter(f => !f.bye);
      if (actual.length < 2) return;
      const players = actual.map(f => f.name);
      let winner = null;
      if (!w.empty && w.name && !w.bye) {
        const hit = players.find(n => n.toLowerCase() === w.name.toLowerCase());
        if (hit) winner = hit;
      }
      matches.push({ round: ri + 1, players, winner });
    });
  }
  return matches;
}
async function fetchStandingsMatches(tid) {
  for (const srv of ["cgi6", "plus2"]) {
    try {
      const page = await (await fetch(`https://${srv}.igl.net/tourneysystem/standings.php?tcount=${encodeURIComponent(tid)}&path=diamondspaders`, { headers: { "User-Agent": UA } })).text();
      if (/invalid\s+tourney/i.test(page)) return { standings: "expired", matches: [] };
      const matches = parseStandingsHtml(page);
      if (matches) return { standings: "ok", matches };
    } catch (_) {}
  }
  return null;
}
function tourLabelOf(t) {
  const raw = String((t && t.label) || "").trim();
  // Only the six official board labels; never coerce an unlabeled/SPADES tour into CUT.
  return SIX_LABELS.includes(raw) ? raw : "";
}
function inPeriod(date, from, to) {
  if (from && date < from) return false;
  if (to && date > to) return false;
  return true;
}
function fmtHM(hhmm) {
  const [h, m] = String(hhmm || "0:0").split(":").map(Number);
  return fmtTime(h || 0, m || 0);
}
async function headToHead(q, intent, now, ctx) {
  if (intent.needMe) return { info: unknownMeMessage(), final: true };
  let a = intent.a, b = intent.b;
  const meName = (ctx && ctx.me) || "";
  if (meName && b.toLowerCase() === meName.toLowerCase()) { a = intent.b; b = intent.a; }
  const cfg = await loadCfg(ctx);
  const keysA = rateNameKeys(a, cfg), keysB = rateNameKeys(b, cfg);
  const shownA = shownOf(a, cfg, a), shownB = shownOf(b, cfg, b);
  const want = officialize(intent.game, officialNames()) || "";
  const per = h2hPeriod(q, now);
  const from = per ? per[0] : "", to = per ? per[1] : "";
  const whenWords = (from && to) ? periodWords(q, from, to, now) : "";
  const rates = await loadRates(ctx);
  const h2h = await loadH2H(ctx);
  const byId = Object.assign({}, (h2h && h2h.tours) || {});
  const tours = Array.isArray(rates && rates.tours) ? rates.tours : [];
  const both = [];
  for (const t of tours) {
    const lab = tourLabelOf(t);
    if (want && !labelsMatch(want, lab)) continue;
    if (!SIX_LABELS.includes(lab)) continue;
    if (!inPeriod(t.date, from, to)) continue;
    if (!playerIn(t.players, keysA) || !playerIn(t.players, keysB)) continue;
    both.push({ ...t, label: lab, id: String(t.id) });
  }
  // Live-refresh open or uncached tours they both played (cap 8, newest first).
  const refresh = both
    .filter(t => {
      const rec = byId[t.id];
      const open = !tourIsFinished(t) || String(t.status || "") === "open";
      return open || !rec || rec.standings === "error" || rec.standings === "missing";
    })
    .sort((x, y) => (y.date + y.time).localeCompare(x.date + x.time))
    .slice(0, 8);
  if (refresh.length) {
    const got = await Promise.all(refresh.map(t => fetchStandingsMatches(t.id).then(r => [t.id, r]).catch(() => [t.id, null])));
    for (const [id, r] of got) {
      if (!r) continue;
      const prev = byId[id] || {};
      // Never replace a good cached bracket with a failed or expired fetch.
      if (r.standings === "ok")
        byId[id] = { ...prev, id, standings: "ok", matches: r.matches || [] };
      else if (prev.standings !== "ok")
        byId[id] = { ...prev, id, standings: r.standings, matches: prev.matches || [] };
    }
  }
  const games = [];
  const metIds = new Set();
  const expired = [];
  const noMeet = [];
  for (const t of both) {
    const rec = byId[t.id] || {};
    const st = rec.standings || "missing";
    if (st !== "ok") { expired.push(t); continue; }
    const hits = (rec.matches || []).filter(m => playerIn(m.players, keysA) && playerIn(m.players, keysB));
    if (hits.length) {
      metIds.add(t.id);
      for (const m of hits) games.push({ t, m });
    } else noMeet.push(t);
  }
  const done = games.filter(g => g.m && g.m.winner);
  const openGames = games.filter(g => !g.m || !g.m.winner);
  let aWins = 0, bWins = 0, third = 0;
  const thirdNames = [];
  for (const g of done) {
    const w = g.m.winner;
    if (namesMatch(keysA, w)) aWins++;
    else if (namesMatch(keysB, w)) bWins++;
    else { third++; thirdNames.push(shownOf(w, cfg, w)); }
  }
  const kind = want || "tour";
  const kindBit = want ? ` ${want}` : "";
  const span = whenWords ? ` ${whenWords}` : (from || to ? ` ${fmtRange(from, to)}` : "");
  const lines = [];
  const sorted = [...games].sort((x, y) => (y.t.date + y.t.time).localeCompare(x.t.date + x.t.time));
  for (const g of sorted) {
    const when = `${fmtDate(g.t.date)} ${fmtHM(g.t.time)} ${g.t.label}`;
    const others = (g.m.players || []).filter(n => !namesMatch(keysA, n) && !namesMatch(keysB, n) && !namesMatch(rateNameKeys(g.m.winner || "", cfg), n));
    const extra = others.length ? ` (also at the table: ${others.map(n => shownOf(n, cfg, n)).join(", ")})` : "";
    if (!g.m.winner) lines.push(`• ${when}: in progress${extra}`);
    else lines.push(`• ${when}: ${shownOf(g.m.winner, cfg, g.m.winner)} won${extra}`);
  }
  if (!games.length && !expired.length && !noMeet.length) {
    const who = `${shownA} and ${shownB}`;
    const perBit = span ? span : "";
    return { info: want
      ? `There are no recorded ${want} games that both ${who} played${perBit}.`
      : `There are no recorded games that both ${who} played${perBit}.`, final: true, player: shownA, player2: shownB };
  }
  let lead;
  if (done.length || openGames.length) {
    const thirdBit = third ? `, and a third player won ${third}` : "";
    const openBit = openGames.length ? ` ${openGames.length} ${openGames.length === 1 ? "game is" : "games are"} still in progress.` : "";
    const whenBit = whenWords ? ` ${whenWords}` : "";
    lead = `${shownA} and ${shownB} have played each other in ${games.length}${kindBit} game${games.length === 1 ? "" : "s"}${whenBit}, from MyLeague standings. ${shownA} has won ${aWins}, ${shownB} has won ${bWins}${thirdBit}.`.replace(/\s+/g, " ");
    if (openBit) lead = lead.replace(/\.\s*$/, ".") + openBit;
  } else {
    lead = `${shownA} and ${shownB} have no recorded head-to-head${kindBit} games${whenWords ? " " + whenWords : ""} in the standings still available.`;
  }
  const parts = [lead];
  if (lines.length) parts.push("The games:\n" + lines.join("\n"));
  if (noMeet.length) {
    parts.push(`They also both played in ${noMeet.length} other${kindBit} tour${noMeet.length === 1 ? "" : "s"} without meeting at the same table.`);
  }
  if (expired.length) {
    const dates = expired.map(t => t.date).sort();
    const aTour = expired.filter(t => playerIn(t.winners, keysA)).length;
    const bTour = expired.filter(t => playerIn(t.winners, keysB)).length;
    const posted = expired.filter(t => (t.winners || []).length).length;
    const none = expired.length - posted;
    const fromD = fmtDate(dates[0]), toD = fmtDate(dates[dates.length - 1]);
    const when = dates[0] === dates[dates.length - 1] ? ` on ${fromD}` : ` (${fromD} to ${toD})`;
    const labs = [...new Set(expired.map(t => t.label).filter(l => l && l !== want))];
    const labBit = !want && labs.length ? ` (${labs.join(", ")})` : "";
    const inAsked = !!(from && to && dates[0] >= from && dates[dates.length - 1] <= to);
    let note = inAsked && whenWords
      ? `Standings for ${expired.length}${kindBit} tour${expired.length === 1 ? "" : "s"} they both entered ${whenWords}${labBit} are not available, so those individual games are not in this head-to-head.`
      : `Standings for ${expired.length} older${kindBit} tour${expired.length === 1 ? "" : "s"} they both entered${when} are no longer available, so those individual games are not in this head-to-head.`;
    if (aTour || bTour) {
      note += ` Of those tours, ${shownA} was posted as the tour winner in ${aTour} and ${shownB} in ${bTour}`;
      note += none ? `; ${none} ha${none === 1 ? "s" : "ve"} no posted winner in the records.` : ".";
    } else if (none) {
      note += ` ${none} of those ha${none === 1 ? "s" : "ve"} no posted winner in the records.`;
    }
    parts.push(note);
  }
  return { info: parts.join("\n\n"), final: true, player: shownA, player2: shownB, game: want, aWins, bWins, third, games: done.length, open: openGames.length };
}
export { h2hIntent, headToHead, parseStandingsHtml, h2hPeriod, namedPlayersInQ };


// ---------------- handler
// ---------------- league members (daily snapshots of the MyLeague standings, /ask/members/YYYY-MM-DD.json)
// Each snapshot: members [[name, rank, member_since]]; member_since = the profile's league join date.
function membersIntent(q) {
  if (/\b\d{1,2}:\d{2}\b/.test(q)) return null;                       // "who joined the 7:15" = a tour
  if (/\bteam\s+members?\b|\bpartners?\b/i.test(q)) return null;
  const memberWord = /\bmembers?\b|\bmembership\b|\broster\b/i.test(q);
  const joinWord = /\b(?:joined|join(?:s|ing)?|signed\s+up|sign[\s-]*ups?|new\s+(?:players?|people|faces|folks|members?))\b/i.test(q);
  const leftWord = /\b(?:left|leave|leaving|quit|dropped|gone|departed|removed|no\s+longer)\b/i.test(q);
  const sizeWord = /\bhow\s+(?:big|large)\s+is\s+(?:the|our|this|diamond)\b|\bleague\s+size\b|\bhow\s+many\s+(?:people|players)\s+(?:are\s+)?(?:in|on|at)\s+(?:the|our|this|diamond)\s*(?:league|spaders)?\b/i.test(q);
  const leftLeague = leftWord && /\b(?:league|diamond|spaders)\b/i.test(q);
  if (!memberWord && !joinWord && !sizeWord && !leftLeague) return null;
  if (!memberWord && joinWord && !/\b(?:league|diamond|spaders|this\s+(?:month|week)|last\s+(?:month|week)|since|in\s+\w+|recently|lately)\b/i.test(q) && !/\bwho\s+(?:joined|signed\s+up)\b/i.test(q)) return null;
  if (memberWord && /\b(?:tours?|tournaments?)\b/i.test(q) && !/\bnew\b|\bjoin|\bleft\b|\bleague\b/i.test(q)) return null;
  let kind = "count";
  if (leftWord && !/\bleft\s+(?:in|of)\b/i.test(q)) kind = "left";
  else if (joinWord || /\bnew\b/i.test(q)) kind = "joined";
  return { kind, wantNames: /\bwho\b|\bwhich\b|\bnames?\b|\blist\b|\bshow\b/i.test(q) };
}
async function loadAskAsset(ctx, rel) {
  try {
    const r = await ctx.env.ASSETS.fetch(new Request(new URL(rel, ctx.url)));
    if (r.ok) return await r.json();
  } catch (_) {}
  return null;
}
function membersPeriod(q, now) {
  const [y, mo] = now.date.split("-").map(Number);
  const since = q.match(/\bsince\s+(.+?)(?:\?|$)/i);
  if (since) {
    const t = since[1];
    if (/\b(?:the\s+)?(?:start|beginning)\s+of\s+(?:the\s+|this\s+)?month\b|\blast\s+month\b|\bend\s+of\s+last\s+month\b/i.test(t)) { const [f] = monthSpan(y, mo, now.date); return [f, now.date, true]; }
    const d = dayFromQ(t, now);
    if (d) return [addDays(d, 1), now.date, true];
    const m = t.match(/\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b/i);
    if (m) { const mn = MONTH_NUM[m[1].toLowerCase()] || 5; const yy = mn > mo ? y - 1 : y; return [`${yy}-${pad2(mn)}-01`, now.date, true]; }
  }
  if (/\b(?:all[\s-]*time|ever|total|altogether|right\s+now|currently|now)\b/i.test(q) && !/\bnew\b|\bjoin|\bleft\b/i.test(q)) return null;
  const hasPeriod = /\b(?:today|yesterday|week|month|year|days?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec|recently|lately)\b/i.test(q);
  if (!hasPeriod) { const [f] = monthSpan(y, mo, now.date); return [f, now.date, false]; }
  if (/\bthis\s+year\b/i.test(q)) return [`${y}-01-01`, now.date, true];
  if (/\brecently|lately\b/i.test(q)) return [addDays(now.date, -29), now.date, true];
  const [f, t] = boardPeriod(q, now, {});
  return [f, t, true];
}
function nameList(names, cap = 40) {
  if (names.length <= cap) return names.join(", ");
  return `${names.slice(0, cap).join(", ")}, and ${names.length - cap} more`;
}
async function leagueMembers(q, intent, now, ctx) {
  const idx = await loadAskAsset(ctx, "/ask/members/index.json");
  const dates = (idx && Array.isArray(idx.dates)) ? idx.dates.filter(validDate).sort() : [];
  if (!dates.length) return { info: "The member list hasn't been saved yet, so member questions can't be answered right now.", final: true };
  const latestD = dates[dates.length - 1];
  const cur = await loadAskAsset(ctx, `/ask/members/${latestD}.json`);
  if (!cur || !Array.isArray(cur.members)) return { info: "The saved member list could not be read right now.", final: true };
  const lname = leagueName(REG.default);
  const asOf = fmtDate(latestD);
  const members = cur.members.map(m => ({ name: m[0], rank: m[1], since: m[2] || "" }));
  if (intent.kind === "count") {
    const per = membersPeriod(q, now);
    if (/\bnew\b/i.test(q) && per) intent = { ...intent, kind: "joined" };
    else return { info: `${lname} has ${members.length} members on the MyLeague standings (list saved ${asOf}).`, final: true, count: members.length };
  }
  const per = membersPeriod(q, now) || [monthSpan(...now.date.split("-").map(Number).slice(0, 2), now.date)[0], now.date, false];
  const [from, to] = per;
  const base = addDays(from, -1);
  const span = `${fmtDate(base)} and ${asOf}`;
  if (intent.kind === "joined") {
    // MyLeague's own join date ("Member Since" on each profile) decides who is new.
    const rates = await loadRates(ctx).catch(() => null);
    const playedBefore = name => {
      const k = String(name).toLowerCase(), since = members.find(m => m.name === name).since;
      return !!(rates && rates.tours && rates.tours.some(t => t.date < since && (t.players || []).some(p => String(p).toLowerCase() === k)));
    };
    const joined = members.filter(m => m.since && m.since >= from && m.since <= to).sort((a, b) => a.since < b.since ? -1 : a.since > b.since ? 1 : a.name.localeCompare(b.name));
    // A saved snapshot from the base date also catches anyone missing a join date.
    const baseSnap = dates.includes(base) ? await loadAskAsset(ctx, `/ask/members/${base}.json`) : null;
    if (baseSnap && Array.isArray(baseSnap.members)) {
      const had = new Set(baseSnap.members.map(m => String(m[0]).toLowerCase()));
      for (const m of members) if (!had.has(m.name.toLowerCase()) && !joined.includes(m)) joined.push(m);
    }
    const how = baseSnap ? `Compared the saved member lists from ${fmtDate(base)} and ${asOf}.`
      : `Compared the current member list (${asOf}) with the list as of ${fmtDate(base)}, rebuilt from each member's MyLeague join date (no list was saved that day).`;
    const when = /\bsince\b/i.test(q) ? `since ${fmtDate(base)}` : periodWords(q, from, to, now);
    if (!joined.length) return { info: `No new members joined ${lname} ${per[2] ? when : `this month (${fmtRange(from, to)})`}. ${how}`, final: true, joined: [] };
    const md = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
    const back = joined.filter(m => m.since && playedBefore(m.name)).map(m => m.name);
    const list = nameList(joined.map(m => m.since ? `${m.name} (${md(m.since)})` : m.name));
    let txt = `${joined.length} new member${joined.length === 1 ? "" : "s"} joined ${lname} ${per[2] ? when : `this month (${fmtRange(from, to)})`}: ${list}.`;
    if (back.length) txt += ` ${joinAnd(back)} played ${lname} tours before that join date (rejoined, or played before becoming a member).`;
    txt += ` ${how} ${lname} now has ${members.length} members.`;
    return { info: txt, final: true, joined: joined.map(m => m.name) };
  }
  // left: needs a saved list from on/before the base date
  const older = dates.filter(d => d <= base);
  const baseD = older.length ? older[older.length - 1] : dates[0];
  if (baseD === latestD) {
    return { info: `I can't tell who left yet: the ${lname} member list has only been saved since ${fmtDate(dates[0])}, and MyLeague doesn't show former members. From now on the list is saved daily, so departures after ${fmtDate(dates[0])} will show up. ${lname} has ${members.length} members today.`, final: true };
  }
  const old = await loadAskAsset(ctx, `/ask/members/${baseD}.json`);
  if (!old || !Array.isArray(old.members)) return { info: "The earlier saved member list could not be read right now.", final: true };
  const nowSet = new Set(members.map(m => m.name.toLowerCase()));
  const gone = old.members.map(m => m[0]).filter(n => !nowSet.has(String(n).toLowerCase())).sort((a, b) => a.localeCompare(b));
  const note = baseD !== base ? ` (no list was saved for ${fmtDate(base)}; the closest earlier saved list is ${fmtDate(baseD)})` : "";
  if (!gone.length) return { info: `No members left ${lname} between ${fmtDate(baseD)} and ${asOf}${note}. It has ${members.length} members now.`, final: true };
  return { info: `${gone.length} member${gone.length === 1 ? "" : "s"} left ${lname} between ${fmtDate(baseD)} and ${asOf}${note}: ${nameList(gone)}. It has ${members.length} members now.`, final: true, left: gone };
}

// "top ten", "top10", "best 7", "a dozen", "twenty-five best" -> N (normalizeQuestion turns words into "top N"); cap 50
const TOP_CAP = 50;
function topN(q, dflt = 5) {
  const m = String(q || "").match(/\btop\s*(\d{1,3})\b/i);
  const n = m ? +m[1] : +dflt || 5;
  return Math.max(1, Math.min(TOP_CAP, n));
}
function topHead(top, ranked, word = "Top") {
  const people = new Set((ranked || []).map(r => r.name)).size;
  return people < top ? `${word} ${top} (only ${people} ${people === 1 ? "player qualifies" : "players qualify"})` : `${word} ${top}`;
}
const NUM_WORDS = (() => {
  const u = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
    "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
  const m = {};
  u.forEach((w, i) => { if (w) m[w] = i; });
  const tens = { twenty: 20, thirty: 30, forty: 40, fifty: 50 };
  for (const [t, v] of Object.entries(tens)) { m[t] = v; if (v < 50) for (let i = 1; i <= 9; i++) { m[`${t}-${u[i]}`] = v + i; m[`${t} ${u[i]}`] = v + i; } }
  Object.assign(m, { tenn: 10, dozen: 12, "a dozen": 12, "half a dozen": 6, "half dozen": 6 });
  return m;
})();
const NUM_RX = Object.keys(NUM_WORDS).sort((a, b) => b.length - a.length).map(w => w.replace(/[- ]/g, "[-\\s]")).join("|");
function spelledTopN(q) {
  const lead = "(?:top|best|first|worst|lowest|bottom|highest|leading)";
  const val = w => NUM_WORDS[String(w).toLowerCase().replace(/\s+/g, " ")] ?? NUM_WORDS[String(w).toLowerCase().replace(/[-\s]+/g, "-")] ?? NUM_WORDS[String(w).toLowerCase().replace(/[-\s]+/g, " ")];
  return String(q || "")
    .replace(/\btop(\d{1,3})\b/gi, "top $1")
    .replace(new RegExp(`\\b(?:the\\s+)?${lead}\\s+(?:a\\s+)?(${NUM_RX})\\b`, "gi"), (m0, n) => {
      const w = m0.match(/top|best|first|worst|lowest|bottom|highest|leading/i)[0].toLowerCase();
      const v = val(n); if (!v) return m0;
      return w === "top" || w === "first" || w === "leading" ? `top ${v}` : `top ${v} ${w}`;
    })
    .replace(new RegExp(`\\b(?:the\\s+)?(${NUM_RX})\\s+(best|top|worst|highest|lowest|biggest|leading|most)\\b`, "gi"), (m0, n, w) => {
      const v = val(n); if (!v) return m0;
      return w.toLowerCase() === "top" ? `top ${v}` : `top ${v} ${w}`;
    })
    .replace(/\b(best|worst|highest|lowest)\s+(\d{1,3})\b(?!\s*(?:days?|:|games?\s+or|tours?\s+or))/gi, "top $2 $1");
}

// ---------------- question clean-up: typos + synonyms (runs before every intent check)
const ASK_VOCAB = ("record records stats wins win won winner winners winning winnings played play plays playing player players " +
  "tour tours tournament tournaments game games match matches singles single partners partner pards cuts cut loser losers " +
  "suicide pass random mirrors today tonight yesterday week weeks month months year years days day last this past ever " +
  "time times many much most people entered entrants teams team hosted host rate percent percentage overall total " +
  "lost loss losses best worst morning night evening afternoon january february march april june july august september " +
  "october november december monday tuesday wednesday thursday friday saturday sunday what whats which when where " +
  "with without have does doing done did were been being from that than then them they their there these those " +
  "about after before since between against mine myself your yours ours most more less least only just also every " +
  "each other first second third place placed league leagues diamond spaders hardwood count number again into over " +
  "under show tell give list name named same some much long like know want need help please thanks thank good well " +
  "anyone someone everyone nobody whos average often still members member membership joined join joins left quit signed signup roster newest recently lately").split(" ");
const ASK_VOCAB_SET = new Set(ASK_VOCAB);
// Words a typo may be corrected TO (the question words the parser keys on).
const ASK_TARGETS = ("record stats wins won winner winners winning played playing players tours tournament tournaments " +
  "games singles partners cuts loser today tonight yesterday week month year people entered hosted percentage overall " +
  "january february march april june july august september october november december monday tuesday wednesday " +
  "thursday friday saturday sunday what many wins most members joined percent").split(" ");
const ASK_COMMON_TYPOS = { hwo: "how", hw: "how", woh: "who", whp: "who", waht: "what", wat: "what", whta: "what", wht: "what",
  teh: "the", precent: "percent", percnt: "percent", perecnt: "percent", pecent: "percent", prcent: "percent", percet: "percent", precentage: "percentage", percantage: "percentage", percentige: "percentage", gmaes: "games", gmae: "game", gaems: "games", gams: "games", gamse: "games", tuors: "tours", toursn: "tours", turs: "tours", neww: "new", nwe: "new", enw: "new", mebers: "members", membrs: "members", memebers: "members", hte: "the", mny: "many", mnay: "many", manny: "many", wn: "won", wo: "won", wom: "won", wins: "wins", mi: "my", ym: "my",
  ct: "cut", cutt: "cut", ctu: "cut", sui: "sui", siu: "sui", pab: "pab", pba: "pab", todya: "today", tday: "today", yday: "yesterday",
  yest: "yesterday", tmrw: "tomorrow", wk: "week", mo: "month", mth: "month", mnth: "month", yr: "year", rec: "record", sngls: "singles",
  singls: "singles", sngles: "singles", prtners: "partners", partnes: "partners", parnters: "partners", pardners: "partners" };
function osaDistance(a, b) {
  const m = a.length, n = b.length, d = Array.from({ length: m + 1 }, (_, i) => [i, ...new Array(n).fill(0)]);
  for (let j = 0; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
    const c = a[i - 1] === b[j - 1] ? 0 : 1;
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[m][n];
}
// Real words that happen to be close to a parser word ("present" is near "percent"). They must never be "corrected".
const ASK_REAL_WORDS = new Set(("present presents presently presence presentation monthly hours hour placing placings names named near " +
  "must lower numbers number overlap posted posts recorded recording running starts start status starter statuses tours " +
  "joined rejoined partnered percentages winners winning played players lose loses losing").split(/\s+/));
function fixTypos(q) {
  let known = null;
  try { known = knownPlayerIndex().map; } catch (_) { known = new Map(); }
  return String(q || "").replace(/[A-Za-z]+(?:'[A-Za-z]+)?/g, w => {
    const lw = w.toLowerCase();
    if (ASK_COMMON_TYPOS[lw] && !known.has(lw)) return ASK_COMMON_TYPOS[lw];
    if (lw.length < 4 || lw.includes("'") || ASK_VOCAB_SET.has(lw) || ASK_REAL_WORDS.has(lw) || known.has(lw)) return w;
    const lim = lw.length >= 7 ? 2 : 1;
    let best = "", bd = 99, tie = false;
    for (const t of ASK_TARGETS) {
      if (Math.abs(t.length - lw.length) > lim) continue;
      const d = osaDistance(lw, t);
      if (d < bd) { bd = d; best = t; tie = false; } else if (d === bd && t !== best) tie = true;
    }
    if (!best || bd > lim || tie) return w;
    return best;
  });
}
function normalizeQuestion(raw) {
  let q = String(raw || "").replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, " ").trim();
  q = String(q).replace(/\b(at|in|on|for)\s+hw\b/gi, "$1 hardwood").replace(/\bhw\s+(league|tours?)\b/gi, "hardwood $1");
  q = fixTypos(q);
  q = spelledTopN(q);
  q = q
    .replace(/\bwhat'?s\b/gi, "what is")
    .replace(/\b(?:stats|statistics|win[\s-]*loss(?:\s+record)?|w\s*\/\s*l|w-l)\b/gi, m => /loss|w\s*\/\s*l|w-l/i.test(m) ? "win/loss record" : "record")
    .replace(/\bhow\s+(?:am|have|did)\s+i\s+(?:been\s+)?(?:doing|done|do|did|playing|played)\b/gi, "what is my record")
    .replace(/\bhow\s+(?:is|has|did|was)\s+(@?[A-Za-z][\w.\-]{1,24})\s+(?:been\s+)?(?:doing|done|do|playing|played)\b/gi, "what is the record for $1")
    .replace(/\bwinning\s+(?:rate|percentage|pct|%)\b/gi, "win rate")
    .replace(/\bloser\s+win\b(?!s)/gi, "loser wins")
    .replace(/\breg\s+partner\b(?!s)/gi, "reg partners");
  return q;
}
// Record / win-count questions about one player that the rate engine can answer straight from player_tours.json.
function recordCountIntent(q, Q, me) {
  if (/\b\d{1,2}:\d{2}\b/.test(q)) return false;
  if (/\bwho\b|\bwhich\s+player|\bmost\b|\btop\s+\d+/i.test(q)) return false;
  if (/\b(?:last|latest|most\s+recent)\s+(?:tour|win|time)\b|\bwhen\s+(?:did|was)\b/i.test(q)) return false;
  if (/\b(?:what|which)\s+tours\b|\blist\b/i.test(q)) return false;
  const named = SAYS_ME.test(q) || !!resolveAskPlayer(q, Q || {}, me || "x") || namedPlayersInQ(q).length > 0;
  if (!named) return false;
  if (/\brecord\b/i.test(q)) return true;
  if (/\b(?:my|his|her)\s+(?:\w+\s+){0,2}wins\b|\bwins\s+(?:for|by)\b|\bwin\s*count\b/i.test(q)) return true;
  return /\bhow\s+many\b|\bnumber\s+of\b|\bcount\b/i.test(q) && /\b(?:win|wins|won|played|play|entered|tours?|games?)\b/i.test(q);
}

// Dennis (Dec 9, 2026): "Who's the best TD addition since SilkySparkle?" (and similar: best new TD,
// best TD addition, best TD since SilkySparkle) is answered with egammeR, before any cache or AI.
function tdAdditionIntent(q) {
  const s = String(q || "");
  if (!/\b(?:tds?|tournament\s+directors?)\b/i.test(s)) return false;
  if (!/\b(?:best|greatest|top)\b/i.test(s)) return false;
  return /\b(?:additions?|added|new|newest|since)\b/i.test(s);
}


// ---------------- hosting by a named player (Dec 17, 2026)
// "has ms_ace_1 hosted at ams in the past month", "how many tours has EgammeR hosted this week",
// "when did X last host", "which tours did I run at hardwood". Source: /ask/hosts.json (host/TD per tour,
// built by ask_hosts.py from the calendar feed, which matches the TD on each tour's main page) plus the
// live calendar for the recent weeks, so newly added tours are included.
const HOST_VERB = "(?:host(?:ed|ing|s)?|r[au]n|running|td'?d|directed|direct)";
function hostPlayerIntent(q) {
  const s = String(q || "");
  if (!new RegExp("\\b" + HOST_VERB + "\\b", "i").test(s)) return false;
  if (/\bwho\b|\bwhich\s+(?:td|host|player)\b/i.test(s)) return false;            // "who hosted ..." = tour / leaderboard question
  if (/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\b\d{1,2}:\d{2}\b/i.test(s)) return false; // a specific tour time
  if (/\bmost\b|\btop\s+\d*\b|\bleaderboard\b/i.test(s)) return false;
  const V = HOST_VERB;
  return new RegExp("\\b(?:has|have|had|did|does|do|will|is|was|are)\\s+\\S+(?:\\s+\\S+){0,2}?\\s+(?:ever\\s+|never\\s+)?" + V + "\\b", "i").test(s)
    || new RegExp("\\bhow\\s+(?:many|often)\\b[\\s\\S]*\\b" + V + "\\b", "i").test(s)
    || new RegExp("\\bwhen\\s+(?:did|was|has|will|is)\\b[\\s\\S]*\\b" + V + "\\b", "i").test(s)
    || new RegExp("\\b(?:what|which|list)\\b[\\s\\S]*\\btours?\\b[\\s\\S]*\\b" + V + "\\b", "i").test(s)
    || new RegExp("^\\s*@?[A-Za-z][\\w.\\-]{1,24}(?:'s)?\\s+(?:has\\s+|have\\s+)?" + V + "\\b", "i").test(s)
    || /\b(?:tours?\s+)?(?:hosted|run|directed)\s+by\s+@?\w/i.test(s)
    || /\b(?:my|his|her|their)\s+(?:hosted\s+tours|hosting)\b/i.test(s);
}
function leaguesInQ(q) {
  const s = " " + String(q || "").toLowerCase().replace(/[^a-z0-9]+/g, " ") + " ";
  const hits = [];
  for (const [slug, names] of Object.entries(REG.leagues)) {
    for (const n of [slug, ...names]) {
      const k = n.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!k) continue;
      const i = s.indexOf(" " + k + " ");
      if (i >= 0) { hits.push({ slug, i }); break; }
    }
  }
  return [...new Set(hits.sort((a, b) => a.i - b.i).map(h => h.slug))];
}
const HOST_STOP = /^(?:the|a|an|any|all|ever|never|tours?|tournaments?|at|in|on|for|of|by|to|this|last|past|today|yesterday|week|month|year|hosted|host|run|ran|td|be|been|being|scheduled|upcoming|next|most|many|often|recently|lately)$/i;
function hostPlayerFromQ(q, me) {
  const V = HOST_VERB;
  const pats = [
    new RegExp("\\b(?:has|have|had|did|does|do|will|is|was|are)\\s+@?([A-Za-z0-9][\\w.\\-]{0,24})\\s+(?:ever\\s+|never\\s+)?" + V + "\\b", "i"),
    new RegExp("\\b(?:hosted|run|directed)\\s+by\\s+@?([A-Za-z0-9][\\w.\\-]{0,24})", "i"),
    new RegExp("\\b(?:when|what|which)\\s+(?:did|was|has|will|is)\\s+@?([A-Za-z0-9][\\w.\\-]{0,24})\\s+(?:last\\s+|ever\\s+)?" + V + "\\b", "i"),
    new RegExp("^\\s*@?([A-Za-z0-9][\\w.\\-]{0,24})(?:'s)?\\s+(?:has\\s+|have\\s+)?" + V + "\\b", "i"),
    new RegExp("\\bhow\\s+many\\s+(?:tours?\\s+)?(?:did|has|have|does)\\s+@?([A-Za-z0-9][\\w.\\-]{0,24})\\s+" + V + "\\b", "i"),
    new RegExp("\\b([A-Za-z0-9][\\w.\\-]{0,24})'s\\s+(?:hosted|hosting)\\b", "i"),
  ];
  for (const rx of pats) {
    const m = q.match(rx);
    if (!m) continue;
    const n = m[1];
    if (isMePronoun(n) || /^we$/i.test(n)) return { me: true, name: me || "" };
    if (HOST_STOP.test(n) || NOT_PLAYER.test(n) || leaguesInQ(n).length) continue;
    return { name: n };
  }
  if (SAYS_ME.test(q)) return { me: true, name: me || "" };
  const np = namedPlayersInQ(q).filter(n => !leaguesInQ(n).length);
  if (np.length === 1) return { name: np[0] };
  return { name: "" };
}
function hostPeriod(q, now) {
  const y = +now.date.slice(0, 4);
  const PERIOD = /\b(today|tonight|yesterday|night|week|month|year|since|between|before|after|until|days?|ago|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|20\d\d)\b|\d{1,2}\/\d{1,2}/i;
  const future = /\b(?:upcoming|scheduled|will\s+\S+\s+host|going\s+to\s+host|next\s+(?:week|month)|future)\b/i.test(q);
  if (/\bnext\s+week\b/i.test(q)) {
    const wd = new Date(now.date + "T12:00:00Z").getUTCDay(), mon = addDays(now.date, -((wd + 6) % 7));
    return { from: addDays(mon, 7), to: addDays(mon, 13), future: true, all: false };
  }
  if (/\bnext\s+month\b/i.test(q)) {
    const [yy, mm] = now.date.split("-").map(Number);
    const ny = mm === 12 ? yy + 1 : yy, nm = mm === 12 ? 1 : mm + 1;
    return { from: ny + "-" + pad2(nm) + "-01", to: ny + "-" + pad2(nm) + "-" + pad2(monthLast(ny, nm)), future: true, all: false };
  }
  if (!PERIOD.test(q)) return { from: "", to: "", future, all: true };
  if (/\bthis\s+year\b/i.test(q)) return { from: y + "-01-01", to: future ? y + "-12-31" : now.date, future, all: false };
  if (/\bsince\s+/i.test(q)) {
    const m = q.match(/\bsince\s+(.+)$/i);
    const d = m ? dayFromQ(m[1], now) : null;
    if (d) return { from: d, to: now.date, future, all: false };
  }
  let [from, to] = boardPeriod(q, now, {});
  const wholeCurrent = /\bthis\s+(?:week|month)\b/i.test(q);
  if (!future && !wholeCurrent && to > now.date) to = now.date;
  if (wholeCurrent && !future) {
    // "this week"/"this month": include the rest of the period only as upcoming (handled by caller)
  }
  return { from, to, future, all: false };
}
const hkey = n => String(n || "").toLowerCase().replace(/\s+/g, "");
async function playerHosted(q, now, me, ctx) {
  const who = hostPlayerFromQ(q, me);
  if (who.me && !who.name) return { info: unknownMeMessage(), final: true };
  if (!who.name) return { info: 'Name the player, like "has EgammeR hosted at Diamond Spaders this week".', final: true };
  const H = await loadAskAsset(ctx, "/ask/hosts.json");
  const stored = (H && Array.isArray(H.tours)) ? H.tours : [];
  let slugs = leaguesInQ(q);
  if (!slugs.length || /\b(?:any|all|every|each)\s+(?:of\s+the\s+)?leagues?\b/i.test(q)) slugs = Object.keys(REG.leagues);
  const P = hostPeriod(q, now);
  const cfg = await loadCfg(ctx);
  const graph = aliasGraph(cfg);
  const want = new Set([...groupOf(who.name, graph)].map(hkey));
  for (const k of playerKeys(who.name)) want.add(hkey(k));
  const isWant = td => want.has(hkey(td)) || [...groupOf(td, graph)].some(x => want.has(hkey(x)));

  const map = new Map();
  for (const r of stored) if (r && r.length >= 6) map.set(r[0] + "|" + r[1], { slug: r[0], id: String(r[1]), date: r[2], time: r[3], td: r[4], status: r[5] });
  const liveFrom = addDays(now.date, -34);
  await Promise.all(slugs.map(async slug => {
    try {
      const live = await range(slug, liveFrom, addDays(now.date, 14));
      for (const t of live) map.set(slug + "|" + t.id, { slug, id: String(t.id), date: t.date,
        time: String(t.h).padStart(2, "0") + ":" + String(t.m).padStart(2, "0"), td: t.td,
        status: t.status === "cancelled" ? "c" : t.status === "finished" ? "f" : "u" });
    } catch (_) {}
  }));
  const hidden = new Set(((cfg && cfg.hidden) || []).map(String));
  const nowHM = String(now.time || "00:00").slice(0, 5);
  const started = t => t.date < now.date || (t.date === now.date && t.time <= nowHM);
  const all = [...map.values()].filter(t => slugs.includes(t.slug) && t.status !== "c" && t.td && !(t.slug === "diamondspaders" && hidden.has(t.id)))
    .sort((a, b) => (a.date + a.time) < (b.date + b.time) ? -1 : (a.date + a.time) > (b.date + b.time) ? 1 : 0);

  const dates = stored.map(r => r[2]).sort();
  const earliest = dates.length ? dates[0] : liveFrom;
  const from = P.all ? earliest : P.from;
  let to = P.all ? (P.future ? "9999-12-31" : now.date) : P.to;
  if (!P.all && !P.future && to > now.date && !/\bthis\s+(?:week|month)\b/i.test(q)) to = now.date;
  const inWin = t => t.date >= from && t.date <= to;
  const win = all.filter(inWin);
  const past = win.filter(t => started(t) && t.date <= now.date);
  const upcoming = win.filter(t => !(started(t) && t.date <= now.date));
  const pool = P.future ? win : past;
  const mine = pool.filter(t => isWant(t.td));
  const mineUpcoming = P.future ? [] : upcoming.filter(t => isWant(t.td));

  const disp = mine.length ? mine[mine.length - 1].td : (all.filter(t => isWant(t.td)).slice(-1)[0] || {}).td || who.name;
  const multi = slugs.length > 1;
  const where = multi ? "in any league" : "at " + leagueName(slugs[0]);
  const line = t => {
    const [hh, mm] = t.time.split(":").map(Number);
    return fmtDate(t.date) + " " + fmtTime(hh || 0, mm || 0) + (multi ? " at " + leagueName(t.slug) : "")
      + (!(started(t) && t.date <= now.date) ? " (upcoming)" : "");
  };
  const listLines = (arr, cap = 25) => {
    const show = arr.length > cap ? arr.slice(-cap) : arr;
    return (arr.length > cap ? "(latest " + cap + " of " + arr.length + ")\n" : "") + show.map(t => "- " + line(t)).join("\n");
  };
  const toursWord = k => k + " tour" + (k === 1 ? "" : "s");
  const per = P.all ? "in all recorded tours (since " + fmtDate(earliest) + ")" : periodWords(q, from, to, now);

  const wantsLast = /\bwhen\b/i.test(q) && /\b(?:last|latest|most\s+recent(?:ly)?)\b/i.test(q) || /\blast\s+(?:host|hosted|run|ran|td)/i.test(q);
  const notes = [];
  const gapBy = {};
  // For "when did X last host", a gap only matters if it comes after the last hosted tour found.
  const lastFound = wantsLast ? all.filter(t => isWant(t.td) && started(t) && t.date <= now.date && (P.all || inWin(t))).slice(-1)[0] : null;
  for (const g of ((H && Array.isArray(H.gaps)) ? H.gaps : []))
    if (slugs.includes(g.league) && !(g.to < from || g.from > to) && !(lastFound && g.to < lastFound.date))
      (gapBy[g.from + "|" + g.to] ||= []).push(leagueName(g.league));
  for (const [k, names] of Object.entries(gapBy)) {
    const [a, b] = k.split("|");
    notes.push("Host records are missing for " + joinAnd(names) + " for " + fmtRange(a, b) + ", so that stretch could not be checked.");
  }
  if (from < earliest) notes.push("Host records start on " + fmtDate(earliest) + ".");
  if (!H) notes.push("(The saved host history could not be read; only the recent calendar was checked.)");

  const n = mine.length;
  let ans;
  if (wantsLast) {
    const hist = all.filter(t => isWant(t.td) && started(t) && t.date <= now.date && (P.all || inWin(t)));
    if (hist.length) ans = disp + " last hosted " + where + " on " + line(hist[hist.length - 1]) + ".";
    else {
      const any = all.filter(t => isWant(t.td) && started(t) && t.date <= now.date);
      ans = disp + " did not host any tours " + where + " " + per + "." + (any.length ? " The most recent hosted tour on record " + where + " was " + line(any[any.length - 1]) + "." : " No hosted tours " + where + " are on record for " + disp + ".");
    }
  } else if (n) {
    ans = (/\bhow\s+many\b/i.test(q) ? "" : "Yes. ") + disp + " hosted " + toursWord(n) + " " + where + " " + per + ":\n" + listLines(mine);
  } else {
    ans = "No. " + disp + " did not host any tours " + where + " " + per + ".";
    if (!multi) {
      const cnt = {};
      for (const t of pool) cnt[t.td] = (cnt[t.td] || 0) + 1;
      const top = Object.entries(cnt).sort((a, b) => b[1] - a[1]);
      if (top.length) ans += " The " + (top.length === 1 ? "host" : "hosts") + " listed for " + leagueName(slugs[0]) + " tours in that period: " + top.slice(0, 6).map(([k, v]) => k + " (" + v + ")").join(", ") + (top.length > 6 ? ", and others" : "") + ".";
    } else {
      const parts = slugs.map(s => {
        const c2 = {};
        for (const t of pool) if (t.slug === s) c2[t.td] = (c2[t.td] || 0) + 1;
        const e = Object.entries(c2).sort((a, b) => b[1] - a[1]).slice(0, 3);
        return e.length ? leagueName(s) + ": " + e.map(([k, v]) => k + " (" + v + ")").join(", ") : "";
      }).filter(Boolean);
      if (parts.length) ans += " Hosts listed in that period: " + parts.join("; ") + ".";
    }
    if (!multi) {
      const elsewhere = [...map.values()].filter(t => !slugs.includes(t.slug) && t.status !== "c" && isWant(t.td) && inWin(t) && started(t) && t.date <= now.date);
      if (elsewhere.length) {
        const by = {};
        for (const t of elsewhere) by[leagueName(t.slug)] = (by[leagueName(t.slug)] || 0) + 1;
        ans += " " + disp + " did host " + Object.entries(by).map(([k, v]) => v + " at " + k).join(", ") + " in that period.";
      }
    }
    if (!P.all) {
      const ever = all.filter(t => isWant(t.td) && started(t) && t.date <= now.date);
      if (ever.length) ans += " " + disp + "'s most recent hosted tour " + where + " on record: " + line(ever[ever.length - 1]) + ".";
    }
  }
  if (mineUpcoming.length)
    ans += "\n" + disp + " is also scheduled to host " + toursWord(mineUpcoming.length) + (P.all ? "" : " in that period") + ":\n" + listLines(mineUpcoming, 10);
  if (notes.length) ans += "\n" + [...new Set(notes)].join(" ");
  return { info: ans.trim(), final: true, player: disp, leagues: slugs, from, to, hosted: n, upcoming: mineUpcoming.length };
}

export async function onRequestPost({ request, env, waitUntil }) {
  let q = "";
  try { q = String((await request.json()).q || "").trim().slice(0, 300); } catch (_) {}
  if (!q) return json({ answer: "No question was asked." });
  const rawQ = q;
  q = normalizeQuestion(q);
  ASK_Q = q;
  {
    const peer = await peerLeagueAsk(rawQ, request);
    if (peer) return json(peer);
  }
  if (tdAdditionIntent(q)) return json({ answer: "egammeR", query: { ask: "td_addition" } });
  if (hostPlayerIntent(q)) {
    const ctx = { env, url: request.url, debug: !!env.DEBUG, me: await signedInHandle(request, env) };
    let hd;
    try { hd = await playerHosted(q, etNow(), ctx.me, ctx); } catch (_) { hd = { info: "The host records could not be read right now.", final: true }; }
    return json({ answer: hd.info, query: { ask: "player_hosted", player: hd.player || "", leagues: hd.leagues || [], date_from: hd.from || "", date_to: hd.to || "" }, data: hd });
  }
  const now = etNow();
  const me = await signedInHandle(request, env);
  const ansKey = `ans/v23/${now.date}/${now.time.slice(0, 4)}/${(me || "-").toLowerCase()}/${q.toLowerCase().replace(/\s+/g, " ")}`;
  const c = caches.default, ak = new Request("https://ask-cache.local/" + encodeURIComponent(ansKey));
  const hit = await c.match(ak);
  if (hit) return json(await hit.json());
  // rate limit per IP (best effort, edge cache)
  const ip = request.headers.get("cf-connecting-ip") || "x", hr = new Date().toISOString().slice(0, 13);
  const rk = new Request(`https://ask-cache.local/rl/${encodeURIComponent(ip)}/${hr}`);
  const n = +(await (await c.match(rk))?.text() || 0);
  if (!env.DEBUG && n >= RATE_PER_HOUR) return json({ answer: "Too many questions from this connection this hour." }, 429);
  await c.put(rk, new Response(String(n + 1), { headers: { "cache-control": "max-age=3600" } }));

  let Q, data, answer;
  // Fast path first — never block these on Workers AI.
  const stub = { ask: "", player: "", date_from: "", date_to: "", league: "", game: "", time: "", td: "", metric: "", top: 5 };
  stub.player = resolveAskPlayer(q, stub, me);
  if (!stub.player && !SAYS_ME.test(q)) { const np = namedPlayersInQ(q); if (np.length === 1) stub.player = np[0]; }
  const h2hQ = h2hIntent(q, me);
  if (h2hQ) {
    Q = stub;
    Q.ask = "head_to_head";
    Q.player = h2hQ.needMe ? "" : h2hQ.a;
    Q.player2 = h2hQ.needMe ? "" : h2hQ.b;
    Q.game = h2hQ.game || "";
    const ctx = { env, url: request.url, debug: !!env.DEBUG, me };
    try { data = await headToHead(q, h2hQ, now, ctx); } catch (_) { data = { info: "MyLeague's standings data could not be read right now.", final: true }; }
    answer = data.info || "The answer could not be produced.";
    const out = { answer, query: { ...Q, ask: "head_to_head" }, data };
    if (shouldCacheAnswer(out.answer)) waitUntil(c.put(ak, new Response(JSON.stringify(out), { headers: { "cache-control": "max-age=300" } })));
    return json(out);
  }
  const memQ = membersIntent(q);
  if (memQ) {
    const ctx = { env, url: request.url, debug: !!env.DEBUG, me };
    try { data = await leagueMembers(q, memQ, now, ctx); } catch (_) { data = { info: "The saved member list could not be read right now.", final: true }; }
    answer = data.info || "The answer could not be produced.";
    const out = { answer, query: { ...stub, ask: "members", kind: memQ.kind }, data };
    if (shouldCacheAnswer(out.answer)) waitUntil(c.put(ak, new Response(JSON.stringify(out), { headers: { "cache-control": "max-age=300" } })));
    return json(out);
  }
  const rateBoardQ = rateBoardIntent(q, stub);
  const rateIntent = rateBoardQ ? null : successRateIntent(q, stub) || (recordCountIntent(q, stub, me) ? { worst: false, unit: rateUnit(q) } : null);
  if (rateIntent) {
    Q = stub;
    Q.ask = "player_rate";
    const ctx = { env, url: request.url, debug: !!env.DEBUG, me };
    try { data = await playerRate(q, Q, now, rateIntent, ctx); } catch (_) { data = { info: "The tour-entry records this page uses for win rates could not be read right now.", final: true }; }
    answer = data.info || "The answer could not be produced.";
    const out = { answer, query: { ...Q, ask: "player_rate", player: data.player || Q.player }, data };
    if (shouldCacheAnswer(out.answer)) waitUntil(c.put(ak, new Response(JSON.stringify(out), { headers: { "cache-control": "max-age=300" } })));
    return json(out);
  }
  const lb = rateBoardQ || leaderboardIntent(q, stub) || (stub.ask === "leaderboard" ? { metric: /played|hosted/.test(String(stub.metric||"")) ? stub.metric : "wins", top: topN(q, +stub.top || 5) } : null);
  if (lb) {
    Q = stub;
    const ctx = { env, url: request.url, debug: !!env.DEBUG, me };
    try { data = await leaderboard(q, Q, now, lb, ctx); } catch (_) { data = { info: "MyLeague's tour data could not be reached right now.", final: true }; }
    answer = data.info || "The answer could not be produced.";
    const out = { answer, query: { ...Q, ask: "leaderboard", metric: lb.metric, top: lb.top }, data };
    if (shouldCacheAnswer(out.answer)) waitUntil(c.put(ak, new Response(JSON.stringify(out), { headers: { "cache-control": "max-age=300" } })));
    return json(out);
  }
  const simple = simpleTourQ(q, now);
  if (simple) {
    Q = simple;
    const ctx = { env, url: request.url, debug: !!env.DEBUG, me };
    try { data = await run(Q, now, ctx); } catch (_) { data = { info: "MyLeague's tour data could not be reached right now.", final: true }; }
    answer = phraseTour(Q, data) || data.info || "The answer could not be produced.";
    const out = { answer, query: Q, data };
    if (shouldCacheAnswer(out.answer)) waitUntil(c.put(ak, new Response(JSON.stringify(out), { headers: { "cache-control": "max-age=300" } })));
    return json(out);
  }

  // Other questions still use Workers AI to classify, then to phrase if needed.
  if (!env.AI) return json({ answer: "The answer service is not configured." }, 500);
  let perr = "";
  try { Q = await parse(env, q, now); } catch (e) { perr = String(e && e.message || e).slice(0, 200); }
  if (!Q) return json({ answer: "The question could not be read.", error: perr });
  if (isMePronoun(Q.player) || (!Q.player && SAYS_ME.test(q))) {
    if (me) Q.player = me;
    else return json({ answer: unknownMeMessage() });
  }
  // Player-history questions with no period in the question: search the whole log, never a default window
  const PERIOD = /\b(today|tonight|yesterday|night|morning|afternoon|evening|week|month|year|since|between|before|after|until|days?|ago|jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|20\d\d)\b|\d{1,2}\/\d{1,2}/i;
  if (Q.ask === "player_tours" && !PERIOD.test(q)) { Q.date_from = ""; Q.date_to = ""; }
  // Tours-played questions: "any/all/every league" or no league named -> search every league
  if (Q.ask === "player_tours" && (/\b(any|all|every|each)\s+(of\s+the\s+)?leagues?\b|\bleagues\b/i.test(q) || !String(Q.league || "").trim())) { Q.all_leagues = true; Q.league = ""; }
  if (Q.ask === "player_tours" && /\b(last|latest|most\s+recent(ly)?|recent|newest)\b/i.test(q) && !/\b(all|every|list|how many)\b/i.test(q)) Q.latest = true;
  // Player-participation questions: which tours did X play / win in a period, who played in a given tour
  if (Q.ask === "unsupported" && /\b(play(ed|ing)?|entered|joined|participat\w*)\b/i.test(q)) {
    const m = q.match(/\b(?:did|has|have|was|is|does)\s+@?([\w.\-]+)\s+(?:play|enter|join|participate|win|won)/i);
    if (!Q.player && m && !/^(i|we|you|anyone|anybody|everyone|he|she|they)$/i.test(m[1])) Q.player = m[1];
    if (Q.player) Q.ask = "player_tours"; else if (Q.time) Q.ask = "participants";
  }
  if (Q.ask === "participants" && Q.player) Q.ask = "player_tours";
  if (Q.ask === "player_wins" && Q.player && (/\b(any|all|every|each)\s+(of\s+the\s+)?leagues?\b|\bleagues\b/i.test(q) || !String(Q.league || "").trim())) { Q.all_leagues = true; Q.league = ""; }
  if (Q.player && (Q.ask === "player_tours" || Q.ask === "player_wins") && !Q.latest) {
    const per = periodFromQ(q, now);
    let f = validDate(Q.date_from) ? Q.date_from : "", t2 = validDate(Q.date_to) ? Q.date_to : f;
    if (per) [f, t2] = per;
    if (Q.ask === "player_wins" && !PERIOD.test(q)) { f = addDays(now.date, -29); t2 = now.date; }
    if (f && t2 && t2 >= f && f >= addDays(now.date, -MAX_DAYS) && Math.round((Date.parse(t2) - Date.parse(f)) / 864e5) <= 31 && (Q.ask === "player_wins" || PERIOD.test(q))) {
      Q.detail = true; Q.date_from = f; Q.date_to = t2; Q.ask = "player_tours"; Q.wins = /\b(win|won|wins|winner|winners|winning)\b/i.test(q) && !/\bplay(ed)?\b/i.test(q);
      if (!Q.all_leagues && !String(Q.league || "").trim()) Q.all_leagues = true;
    }
  }
  if (Q.ask === "participants" && !Q.player) { const per = periodFromQ(q, now); if (per) { Q.date_from = per[0]; Q.date_to = per[1]; } }
  const ctx = { env, url: request.url, debug: !!env.DEBUG, me };
  try {
    if (Q.ask === "members" || (Q.ask === "unsupported" && /\bmembers?\b|\bjoin/i.test(q))) {
      const kind = /\bleft\b|\bquit\b|\bleave\b/i.test(q) ? "left" : /\bnew\b|\bjoin|\bsigned\s+up\b/i.test(q) ? "joined" : "count";
      data = await leagueMembers(q, { kind, wantNames: true }, now, ctx);
    }
    else if (Q.ask === "player_rate") data = await playerRate(q, Q, now, { worst: /\bworst|weakest\b/i.test(q), unit: rateUnit(q) }, ctx);
    else if (Q.ask === "leaderboard" && (Q.metric === "rate" || rateBoardIntent(q, {}))) data = await leaderboard(q, Q, now, rateBoardIntent(q, {}) || { metric: "rate", worst: !!Q.worst || /\b(?:worst|lowest)\b/i.test(q), top: topN(q, +Q.top || 5), unit: Q.unit === "games" || rateUnit(q) === "games" ? "games" : "tours" }, ctx);
    else if (Q.ask === "leaderboard") data = await leaderboard(q, Q, now, { metric: /played|hosted/.test(String(Q.metric || "")) ? Q.metric : "wins", top: topN(q, +Q.top || 5), unit: Q.unit === "games" || rateUnit(q) === "games" ? "games" : "tours" }, ctx);
    else if (Q.ask === "head_to_head") { const hq = h2hIntent(q, me); data = hq ? await headToHead(q, hq, now, ctx) : { info: "Name both players for a head-to-head, like \"my CUT record against REALLY_WHY this month\".", final: true }; }
    else data = await run(Q, now, ctx);
  } catch (_) { data = { info: "MyLeague's tour data could not be reached right now." }; }
  if (data.final) answer = data.info;
  else if (data.info && Object.keys(data).every(k => ["info", "league", "dates", "player"].includes(k))) answer = data.info;
  else try {
    answer = await ai(env, ANSWER_SYS, `QUESTION: ${q}\nDATA: ${JSON.stringify(data)}`, 350);
  } catch (_) {}
  if (!answer) answer = data.info || "The answer could not be produced.";
  const out = { answer, query: Q, data };
  if (shouldCacheAnswer(out.answer)) waitUntil(c.put(ak, new Response(JSON.stringify(out), { headers: { "cache-control": "max-age=300" } })));
  return json(out);
}
export const onRequestGet = (ctx) => {
  const q = new URL(ctx.request.url).searchParams.get("q");
  if (!q) return json({ answer: "Use POST with {\"q\": \"your question\"}, or GET /api/ask?q=your+question." });
  const req = new Request(ctx.request.url, { method: "POST", headers: ctx.request.headers, body: JSON.stringify({ q }) });
  return onRequestPost({ ...ctx, request: req });
};
