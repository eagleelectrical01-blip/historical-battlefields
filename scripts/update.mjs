#!/usr/bin/env node
// Historical Battlefields of South Africa - daily data updater.
// Runs on GitHub Actions (Node 18+, no dependencies). Writes data/updates.json.
//
//  1. Reads the YouTube feeds listed in FEEDS (new videos).
//  2. Matches each video to a battlefield in data/battles.json (or flags it "unmatched").
//  3. Asks Wikidata for battles/sieges inside South Africa + Lesotho + Eswatini and
//     keeps the ones that are NOT already in data/battles.json  ->  "discovered" (unverified).
//  4. Only rewrites data/updates.json when something actually changed.
//
// Usage:
//   node scripts/update.mjs                      normal run
//   node scripts/update.mjs --fixtures test/fix  offline test (reads rss.xml / sparql.json from that folder)
//   node scripts/update.mjs --out /tmp/x.json    write somewhere else
//
// Optional secret YT_API_KEY (YouTube Data API v3, free): lets the job read the WHOLE playlist
// instead of only the 15 newest videos the public RSS feed gives.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const argVal = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const FIXTURES = argVal("--fixtures");
const OUT = argVal("--out") || join(ROOT, "data", "updates.json");

// ---------------------------------------------------------------- config
const FEEDS = [
  // type: "playlist" or "channel". Add more lines here to watch more playlists / channels.
  { type: "playlist", id: "PLcMqTypPJHD0fmxL3sQZiay3SGJbYIvJi", label: "History Africa - Battlefields Series" },
];

// South Africa, Lesotho, Eswatini
const ALLOWED_COUNTRIES = new Set(["Q258", "Q1013", "Q1050"]);
const BOX = { swLon: 16.3, swLat: -35.0, neLon: 33.1, neLat: -22.0 };

const UA = "HistoricalBattlefieldsSA-updater/1.0 (+https://github.com/eagleelectrical01-blip)";
const MAX_CHANGES = 60;

// ---------------------------------------------------------------- helpers
const log = (...a) => console.log(...a);

async function fetchText(url, opts = {}, tries = 3, timeoutMs = 60000) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, signal: ctrl.signal, headers: { "User-Agent": UA, ...(opts.headers || {}) } });
      if (res.ok) return await res.text();
      lastErr = new Error(`HTTP ${res.status} for ${url.slice(0, 90)}`);
      if (res.status !== 429 && res.status < 500) break; // not worth retrying
    } catch (e) { lastErr = e; }
    finally { clearTimeout(t); }
    await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
  }
  throw lastErr;
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, "utf8")); } catch { return fallback; }
}

const norm = (s) =>
  String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

const PREFIX = /^(the )?((first|second|third|fourth|1st|2nd|3rd|4th) )?(battle|siege|action|skirmish|affair|massacre|defence|defense|relief|fall|capture|storming|raid|campaign) (of|at|for) /;
const GENERIC_KEYS = new Set(["concentration camp", "camp", "fort", "war", "campaign", "boer war", "zulu war", "south africa", "frontier war"]);

/** The distinctive place-name keys of a battle, e.g. "Battle of Rorke's Drift" -> ["rorke s drift"] */
function coreKeys(b) {
  const keys = new Set();
  for (const raw of [b.name, b.wikiTitle]) {
    if (!raw) continue;
    const noParen = String(raw).replace(/\(.*?\)/g, " ");
    for (const part of noParen.split(/\s*[\/–—]\s*|\s+-\s+/)) {
      let n = norm(part).replace(PREFIX, "").replace(/\b(1[0-9]{3})\b/g, "").replace(/\s+/g, " ").trim();
      if (n.length >= 5 && !GENERIC_KEYS.has(n)) keys.add(n);
    }
  }
  return [...keys];
}

function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

const sharesBigWord = (a, b) => {
  const wa = new Set(a.split(" ").filter((w) => w.length >= 5));
  return b.split(" ").some((w) => wa.has(w));
};

/** Same battle? (name similarity + distance rules) */
function isDuplicate(c, other) {
  const d = haversineKm(c.lat, c.lon, other.lat, other.lon);
  if (d < 0.5) return true;
  if (c.wikiTitle && other.wikiTitle && norm(c.wikiTitle) === norm(other.wikiTitle) && d < 100) return true;
  const ck = c._keys || (c._keys = coreKeys(c));
  const ok = other._keys || (other._keys = coreKeys(other));
  const nameMatch = ck.some((a) => ok.some((b) => a === b || (a.length >= 6 && b.length >= 6 && (a.includes(b) || b.includes(a)))));
  if (nameMatch && d < 30) return true;
  if (d < 5 && ck.some((a) => ok.some((b) => sharesBigWord(a, b)))) return true;
  return false;
}

function guessWar(year, lat, lon) {
  if (year >= 1899 && year <= 1902) return "BOER";
  if (year >= 1880 && year <= 1881) return "BOER1";
  if (year === 1879) return "ZULU";
  if (year >= 1779 && year <= 1879 && lon >= 24.5 && lon <= 30 && lat <= -31 && lat >= -34.5) return "FRONTIER";
  return "OTHER";
}

// ---------------------------------------------------------------- YouTube
const decodeXml = (s) =>
  String(s || "").replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

function parseFeed(xml, label) {
  const out = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1];
    const id = (e.match(/<yt:videoId>([^<]+)<\/yt:videoId>/) || [])[1];
    const title = decodeXml((e.match(/<title>([\s\S]*?)<\/title>/) || [])[1]);
    const published = (e.match(/<published>([^<]+)<\/published>/) || [])[1] || null;
    const channel = decodeXml((e.match(/<author>\s*<name>([\s\S]*?)<\/name>/) || [])[1]);
    if (id && title) out.push({ id, title: title.trim(), published, channel: channel || label || "" });
  }
  return out;
}

async function fetchFeedApi(feed, key) {
  // Full playlist through the YouTube Data API (playlists only).
  const out = [];
  let page = "";
  for (let i = 0; i < 40; i++) {
    const url = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=50&playlistId=${feed.id}&key=${key}` + (page ? `&pageToken=${page}` : "");
    const j = JSON.parse(await fetchText(url));
    for (const it of j.items || []) {
      const s = it.snippet || {};
      const id = s.resourceId?.videoId;
      if (!id || /^(private|deleted) video$/i.test(s.title || "")) continue;
      out.push({ id, title: s.title, published: s.publishedAt || null, channel: s.videoOwnerChannelTitle || feed.label || "" });
    }
    if (!j.nextPageToken) break;
    page = j.nextPageToken;
  }
  return out;
}

async function fetchVideos() {
  const all = [];
  let okAny = false;
  for (const f of FEEDS) {
    try {
      let vids;
      if (FIXTURES) {
        vids = parseFeed(await readFile(join(FIXTURES, "rss.xml"), "utf8"), f.label);
      } else if (process.env.YT_API_KEY && f.type === "playlist") {
        vids = await fetchFeedApi(f, process.env.YT_API_KEY);
        log(`YouTube API: ${vids.length} videos from "${f.label}"`);
      } else {
        const url = `https://www.youtube.com/feeds/videos.xml?${f.type}_id=${f.id}`;
        vids = parseFeed(await fetchText(url), f.label);
        log(`YouTube RSS: ${vids.length} videos from "${f.label}"`);
      }
      vids.forEach((v) => all.push({ ...v, feed: f.label }));
      okAny = true;
    } catch (e) {
      console.error(`YouTube feed failed (${f.label}): ${e.message}`);
    }
  }
  return { ok: okAny, videos: all };
}

/** Which battlefields does this video title mention? (earliest mention first, max 3) */
function matchVideo(title, battles, aliases) {
  const t = " " + norm(title) + " ";
  const hits = [];
  for (const b of battles) {
    const keys = [...coreKeys(b), ...(aliases[b.name] || []).map(norm)];
    let best = Infinity;
    for (const k of keys) {
      const at = t.indexOf(" " + k + " ");
      if (at >= 0 && at < best) best = at;
    }
    if (best < Infinity) hits.push({ name: b.name, at: best });
  }
  hits.sort((a, b) => a.at - b.at);
  return hits.slice(0, 3).map((h) => h.name);
}

function guessPlace(title) {
  const m = String(title).match(/\b(?:[Bb]attle|[Ss]iege|[Mm]assacre|[Ss]kirmish|[Ff]all|[Dd]efen[cs]e)\s+of\s+([A-Z][\w'\u2019 -]{2,40}?)(?=[:|,.\u2013\u2014(]|\s-\s|$|\s(?:\d|in\b|and\b))/);
  return m ? m[1].trim() : null;
}

// ---------------------------------------------------------------- Wikidata
const SPARQL = `SELECT ?item ?itemLabel ?coord ?date ?start ?country ?article WHERE {
  SERVICE wikibase:box {
    ?item wdt:P625 ?coord .
    bd:serviceParam wikibase:cornerSouthWest "Point(${BOX.swLon} ${BOX.swLat})"^^geo:wktLiteral .
    bd:serviceParam wikibase:cornerNorthEast "Point(${BOX.neLon} ${BOX.neLat})"^^geo:wktLiteral .
  }
  { ?item wdt:P31/wdt:P279* wd:Q178561 . }
  UNION { ?item wdt:P31/wdt:P279* wd:Q105150 . }
  UNION { ?item wdt:P31/wdt:P279* wd:Q188055 . }
  UNION { ?item wdt:P31/wdt:P279* wd:Q645883 . }
  OPTIONAL { ?item wdt:P585 ?date . }
  OPTIONAL { ?item wdt:P580 ?start . }
  OPTIONAL { ?item wdt:P17 ?country . }
  OPTIONAL { ?article schema:about ?item ; schema:isPartOf <https://en.wikipedia.org/> . }
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en". }
} LIMIT 3000`;

async function fetchWikidata() {
  try {
    const text = FIXTURES
      ? await readFile(join(FIXTURES, "sparql.json"), "utf8")
      : await fetchText("https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(SPARQL),
          { headers: { Accept: "application/sparql-results+json" } }, 3, 90000);
    const rows = JSON.parse(text)?.results?.bindings || [];
    const byQid = new Map();
    for (const r of rows) {
      const qid = (r.item?.value || "").split("/").pop();
      const label = r.itemLabel?.value || "";
      const m = (r.coord?.value || "").match(/Point\(([-\d.]+)\s+([-\d.]+)\)/);
      if (!qid || !m || /^Q\d+$/.test(label)) continue;
      const country = (r.country?.value || "").split("/").pop();
      let e = byQid.get(qid);
      if (!e) { e = { qid, name: label, lon: Number(m[1]), lat: Number(m[2]), year: null, countries: new Set(), article: "" }; byQid.set(qid, e); }
      if (country) e.countries.add(country);
      const y = parseInt((r.date?.value || r.start?.value || "").slice(0, 4), 10);
      if (y && (!e.year || y < e.year)) e.year = y;
      if (r.article?.value && !e.article) e.article = r.article.value;
    }
    const items = [];
    for (const e of byQid.values()) {
      if (e.countries.size && ![...e.countries].some((c) => ALLOWED_COUNTRIES.has(c))) continue;
      const title = e.article ? decodeURIComponent(e.article.split("/wiki/").pop() || "").replace(/_/g, " ") : "";
      items.push({
        qid: e.qid, name: e.name, lat: e.lat, lon: e.lon, year: e.year,
        war: guessWar(e.year, e.lat, e.lon),
        description: "",
        wikiTitle: title || e.name,
        itemUrl: e.article || `https://www.wikidata.org/wiki/${e.qid}`,
        source: "wikidata", status: "unverified",
      });
    }
    log(`Wikidata: ${items.length} battles/sieges inside the region`);
    return { ok: true, items };
  } catch (e) {
    console.error(`Wikidata failed: ${e.message}`);
    return { ok: false, items: [] };
  }
}

// ---------------------------------------------------------------- main
async function main() {
  const now = new Date().toISOString();
  const battles = await readJson(join(ROOT, "data", "battles.json"), []);
  if (!battles.length) throw new Error("data/battles.json is missing or empty");
  const overrides = await readJson(join(ROOT, "data", "overrides.json"), {});
  const rejected = new Set([...(overrides.rejected || [])].map((x) => String(x).toLowerCase()));
  const aliases = overrides.aliases || {};
  const prev = await readJson(OUT, { schema: 1, lastChange: null, videos: [], discovered: [], changes: [] });

  const changes = [];

  // ---- videos
  const yt = await fetchVideos();
  const vmap = new Map((prev.videos || []).map((v) => [v.id, v]));
  for (const v of yt.videos) {
    const old = vmap.get(v.id);
    vmap.set(v.id, { ...(old || {}), id: v.id, title: v.title, published: v.published || old?.published || null,
      channel: v.channel, firstSeen: old?.firstSeen || now });
    if (!old) changes.push({ date: now, type: "video", ref: v.id, text: `New video: ${v.title}` });
  }
  // ---- discovered battlefields
  const wd = await fetchWikidata();
  const keep = [];
  const isRejected = (d) => rejected.has(String(d.qid || "").toLowerCase()) || rejected.has(String(d.name).toLowerCase());
  const known = new Map((prev.discovered || []).map((d) => [d.qid, d]));
  const pool = wd.ok ? wd.items : (prev.discovered || []);   // if Wikidata is down, keep what we had
  const sorted = [...pool].sort((a, b) => (known.has(b.qid) - known.has(a.qid)) || String(a.qid).localeCompare(String(b.qid)));
  for (const d of sorted) {
    if (isRejected(d)) continue;
    if (battles.some((b) => isDuplicate(d, b))) continue;           // already in our database
    if (keep.some((k) => isDuplicate(d, k))) continue;              // duplicate Wikidata entry
    const old = known.get(d.qid);
    const entry = { ...d, firstSeen: old?.firstSeen || now };
    delete entry._keys;
    keep.push(entry);
    if (!old) changes.push({ date: now, type: "battle", ref: d.qid, text: `New battlefield found: ${d.name}${d.year ? " (" + d.year + ")" : ""}` });
  }
  const discovered = keep.sort((a, b) => a.name.localeCompare(b.name));

  // Re-match every stored video each run (the battle list may have grown or aliases changed)
  const videos = [...vmap.values()].map((v) => {
    const matched = matchVideo(v.title, [...battles, ...discovered], aliases);
    const out = { id: v.id, title: v.title, published: v.published, channel: v.channel, firstSeen: v.firstSeen, battles: matched };
    if (!matched.length) { const g = guessPlace(v.title); if (g) out.guess = g; }
    return out;
  }).sort((a, b) => String(b.published || b.firstSeen).localeCompare(String(a.published || a.firstSeen)));

  if (!yt.ok && !wd.ok) { console.error("Both sources failed - nothing updated."); process.exit(1); }

  // ---- write only if something changed
  const next = {
    schema: 1,
    lastChange: prev.lastChange || null,
    videos,
    discovered,
    changes: [...changes, ...(prev.changes || [])].slice(0, MAX_CHANGES),
  };
  const strip = (o) => JSON.stringify({ ...o, lastChange: null });
  if (strip(next) === strip(prev)) { log("No changes - file left untouched."); return; }
  next.lastChange = now;
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(next, null, 1) + "\n");
  log(`Wrote ${OUT}: ${videos.length} videos (${videos.filter((v) => !v.battles.length).length} unmatched), ` +
      `${discovered.length} discovered battlefields, ${changes.length} new change(s).`);
}

main().catch((e) => { console.error(e); process.exit(1); });
