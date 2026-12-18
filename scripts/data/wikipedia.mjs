// Published resort statistics from English Wikipedia's "Infobox ski area":
// summit and base elevation, vertical drop and trail and lift counts, as the
// resorts advertise them. OpenStreetMap-derived numbers (runs split into
// segments, elevations from the terrain) rarely match those, and the
// published ones are what customers expect on a product.
//
// Every article using the infobox is fetched (lead section only, 50 per
// request) and matched to ski areas by Wikidata ID, or by name and distance.

import { norm } from './common.mjs';

const API = 'https://en.wikipedia.org/w/api.php';
const UA = 'fall-line-studio data build (https://github.com/brandonsroberts1-oss/Mountain-Silhouette-Engraved-)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WAIT = Number(process.env.WIKIPEDIA_RETRY_WAIT_MS ?? 30000);

async function request(apiUrl, params, { tries = Number(process.env.WIKIPEDIA_TRIES ?? 8) } = {}) {
  const url = `${apiUrl}?${new URLSearchParams({ format: 'json', formatversion: '2', maxlag: '5', ...params })}`;
  for (let attempt = 1; ; attempt++) {
    let wait = WAIT * attempt;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60e3) });
      const text = await res.text();
      // Rate limited (429, with Retry-After) or lagging: wait as told, then retry.
      const retryAfter = Number(res.headers.get('retry-after'));
      if ((res.status === 429 || res.status === 503) && retryAfter > 0) wait = retryAfter * 1000 + 2000;
      if (!res.ok || !text.startsWith('{')) throw new Error(`Wikipedia: ${res.status} ${text.slice(0, 80).replace(/\s+/g, ' ')}`);
      const json = JSON.parse(text);
      if (json.error) throw new Error(`Wikipedia: ${json.error.info || json.error.code}`);
      return json;
    } catch (err) {
      if (attempt >= tries) throw err;
      await sleep(wait);
    }
  }
}

// ---------------------------------------------------------------------------
// Wikitext parsing

/** The body of the first {{Infobox ski area ...}} template, or null. */
function infoboxBody(text) {
  const m = /\{\{\s*infobox[ _]ski[ _](?:area|resort)\s*(?=[|}])/i.exec(text);
  if (!m) return null;
  let depth = 0;
  for (let i = m.index; i < text.length - 1; i++) {
    if (text[i] === '{' && text[i + 1] === '{') {
      depth++;
      i++;
    } else if (text[i] === '}' && text[i + 1] === '}') {
      depth--;
      i++;
      if (depth === 0) return text.slice(m.index + m[0].length, i - 1);
    }
  }
  return null;
}

/** Top-level "key = value" parameters of a template body. */
function templateParams(body) {
  const out = {};
  let depth = 0;
  let start = 0;
  const parts = [];
  for (let i = 0; i < body.length; i++) {
    const two = body.slice(i, i + 2);
    if (two === '{{' || two === '[[') {
      depth++;
      i++;
    } else if (two === '}}' || two === ']]') {
      depth--;
      i++;
    } else if (body[i] === '|' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  for (const p of parts) {
    const eq = p.indexOf('=');
    if (eq < 0) continue;
    out[p.slice(0, eq).trim().toLowerCase().replace(/\s+/g, '_')] = p.slice(eq + 1).trim();
  }
  return out;
}

/** Remove comments, references and file links, which hold unrelated numbers. */
function clean(v) {
  return String(v || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<ref[^>]*\/>/gi, '')
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, '')
    .replace(/\[\[(?:file|image):[^\]]*\]\]/gi, '')
    .replace(/&nbsp;|&#160;/g, ' ');
}

const LIST_TEMPLATES = /^(?:ubl|unbulleted[ _]list|bulleted[ _]list|plainlist|plain[ _]list|flatlist|hlist)$/i;
const KEEP_TEMPLATES = /^(?:nowrap|nobr|small|big)$/i;

/**
 * Plain text: templates resolved innermost first ({{convert|4083|ft}} becomes
 * "4083 ft", list templates become lines, others are dropped), links reduced
 * to their labels, tags and list bullets removed, <br> as new lines.
 */
function plain(v) {
  let s = clean(v).replace(/<br\s*\/?>/gi, '\n');
  for (let i = 0; i < 8 && s.includes('{{'); i++) {
    s = s.replace(/\{\{([^{}]*)\}\}/g, (_, inner) => {
      const parts = inner.split('|').map((x) => x.trim());
      const name = parts[0].toLowerCase();
      if (name === 'convert' || name === 'cvt') {
        // {{convert|2000|-|3000|m}} is a range: the unit follows the second number.
        const unit = /^(-|–|to|and)$/.test(parts[2] || '') ? parts[4] : parts[2];
        return ` ${parts[1] || ''} ${unit || ''} `;
      }
      if (LIST_TEMPLATES.test(name)) return `\n${parts.slice(1).filter((x) => !/^\w+\s*=/.test(x)).join('\n')}\n`;
      if (KEEP_TEMPLATES.test(name)) return parts.slice(1).join(' ');
      return ' ';
    });
  }
  return s
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/\[(?:https?:)?\/\/[^\s\]]+\s*([^\]]*)\]/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/'{2,}/g, '')
    .replace(/^[ \t*#:;]+/gm, '');
}

const UNITS = { ft: 'ft', feet: 'ft', foot: 'ft', m: 'm', metre: 'm', metres: 'm', meter: 'm', meters: 'm' };
const num = (s) => Number(String(s).replace(/,/g, ''));

const HEIGHT = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(ft|feet|foot|metres|meters|metre|meter|m)\b/i;

/**
 * A height in a value: [number, 'ft' | 'm'], or null. Normally the first one
 * ("4,083 ft (1,244 m)"); when the value lists one per line (two peaks of a
 * resort), the highest (pick 'max') or lowest (pick 'min') of them.
 */
export function parseHeight(v, pick = 'max') {
  const text = plain(v);
  const perLine = text.split('\n').map((l) => HEIGHT.exec(l)).filter(Boolean).map((m) => [num(m[1]), UNITS[m[2].toLowerCase()]]);
  if (perLine.length >= 2) {
    const m = (h) => (h[1] === 'ft' ? h[0] * 0.3048 : h[0]);
    return perLine.reduce((a, b) => (pick === 'min' ? m(b) < m(a) : m(b) > m(a)) ? b : a);
  }
  const m = HEIGHT.exec(text);
  return m ? [num(m[1]), UNITS[m[2].toLowerCase()]] : null;
}

/** A bare number with no unit ("2750"), or null. */
function bareNumber(v) {
  const m = /^\s*(\d{1,3}(?:,\d{3})+|\d+)\s*$/.exec(plain(v));
  return m ? num(m[1]) : null;
}

/**
 * Number of trails: an explicit total ("300 total", "Over 100 trails"), else
 * the leading number ("111", "155 – 28% beginner…", ">50", "ca. 356").
 * `plus` marks a lower bound ("50+", "over 100").
 */
export function parseTrails(v) {
  const text = plain(v);
  const kw = /(\d[\d,]*)(\+?)\s*(?:total|trails|runs|pistes|slopes|named trails|marked trails)\b|total\W*(\d[\d,]*)/i.exec(text);
  const first = text.split('\n').map((l) => l.trim()).find(Boolean) || '';
  const lead = /^(over|more than|>|about|approx\.?|ca\.?|~)?\s*(\d[\d,]*)(\+)?(?!\s*%|[\d.])/i.exec(first);
  if (kw) return { n: num(kw[1] || kw[3]), plus: kw[2] === '+' || /(over|more than|>)\s*$/i.test(text.slice(0, kw.index)) };
  if (lead) return { n: num(lead[2]), plus: !!lead[3] || /^(over|more than|>)$/i.test(lead[1] || '') };
  return null;
}

const LIFT_WORDS =
  'lifts?|chairs?|chairlifts?|chair lifts?|gondolas?|trams?|cable cars?|t-bars?|j-bars?|platters?|platter lifts?|drag lifts?|surface lifts?|' +
  'rope tows?|tows?|magic carpets?|carpets?|conveyors?|quads?|triples?|doubles?|six(?:-| )?packs?|hsq|funiculars?|poma';

/**
 * Lifts: an explicit total ("19 lifts", "214 total", "16 chairs: …", "69"),
 * else the sum of an itemised list ("4 chairs, 4 t-bars, 2 gondolas"), leaving
 * out indented sub-items ("- 2 quads") that break a line down further.
 */
export function parseLifts(v) {
  const text = plain(v).trim();
  if (!text) return null;
  const total = /(\d+)\s*total\b|(\d+)\s*(?:ski lifts|lifts)\b(?!\s*[,;])|total\W*(\d+)/i.exec(text);
  const totalN = total && num(total[1] || total[2] || total[3]);
  if (total && total.index === text.search(/\d/)) return totalN;
  if (/^\d+$/.test(text)) return num(text);
  // "16 chairs: 5 high-speed quads, …" or "3 (2 tow bar, 1 chairlift)".
  const first = text.split('\n')[0].trim();
  const head = new RegExp(`^(\\d+)\\s*(?:(?:${LIFT_WORDS})\\s*)?(?::|\\()`, 'i').exec(first);
  if (head) return num(head[1]);
  let sum = 0;
  let items = 0;
  for (const line of text.split('\n')) {
    if (/^\s*[-–—]/.test(line)) continue;
    for (const part of line.split(/[,;]/)) {
      const m = new RegExp(`^\\s*(\\d+)\\s*(?:x\\s*)?(?:[\\w-]+\\s+){0,3}?(?:${LIFT_WORDS})\\b`, 'i').exec(part);
      if (m) {
        sum += num(m[1]);
        items++;
      }
    }
  }
  if (items) return sum;
  return total ? totalN : null;
}

const toM = ([v, u]) => (u === 'ft' ? v * 0.3048 : v);

/** Published stats from an article's lead wikitext, or null without the infobox. */
export function parseInfobox(text) {
  const body = infoboxBody(text);
  if (!body) return null;
  const p = templateParams(body);
  const out = { name: plain(p.name || '').trim() || null };
  let top = parseHeight(p.top_elevation, 'max');
  let base = parseHeight(p.base_elevation, 'min');
  const vertical = parseHeight(p.vertical, 'max');
  // Unitless "top_elevation = 2750": take the vertical's unit if the numbers agree.
  const bareTop = top ? null : bareNumber(p.top_elevation);
  const bareBase = base ? null : bareNumber(p.base_elevation);
  if (vertical && bareTop != null && bareBase != null && Math.abs(bareTop - bareBase - vertical[0]) <= 0.05 * vertical[0]) {
    top = [bareTop, vertical[1]];
    base = [bareBase, vertical[1]];
  }
  // Sanity limits weed out misparsed values (a year, a distance in miles).
  if (top && toM(top) > -100 && toM(top) < 7000) out.top = top;
  if (base && toM(base) > -100 && toM(base) < 7000) out.base = base;
  if (out.top && out.base && toM(out.base) >= toM(out.top)) delete out.base;
  if (vertical && toM(vertical) >= 10 && toM(vertical) < 4000) out.vertical = vertical;
  const trails = parseTrails(p.number_trails || p.trails || p.runs);
  if (trails && trails.n >= 1 && trails.n <= 1500) {
    out.trails = trails.n;
    if (trails.plus) out.trailsPlus = true;
  }
  const lifts = parseLifts(p.lift_system || p.liftsystem || p.lifts);
  if (lifts >= 1 && lifts <= 300) out.lifts = lifts;
  return out;
}

// ---------------------------------------------------------------------------
// Fetching

/** Every article using the infobox: { title, wikidata, lat, lon, stats }. */
export async function fetchInfoboxArticles({ api: apiUrl = API, log = console.log, pause = Number(process.env.WIKIPEDIA_PAUSE_MS ?? 1500) } = {}) {
  const api = (params) => request(apiUrl, params);
  const ids = [];
  let cont = {};
  for (;;) {
    const r = await api({ action: 'query', list: 'embeddedin', eititle: 'Template:Infobox ski area', einamespace: '0', eilimit: '500', ...cont });
    ids.push(...r.query.embeddedin.map((p) => p.pageid));
    if (!r.continue) break;
    cont = { eicontinue: r.continue.eicontinue };
  }
  const articles = [];
  for (let i = 0; i < ids.length; i += 50) {
    const r = await api({
      action: 'query',
      pageids: ids.slice(i, i + 50).join('|'),
      prop: 'revisions|coordinates|pageprops',
      rvprop: 'content',
      rvslots: 'main',
      rvsection: '0',
      ppprop: 'wikibase_item',
      coprimary: 'all',
      colimit: 'max',
    });
    for (const page of r.query.pages) {
      const stats = parseInfobox(page.revisions?.[0]?.slots?.main?.content || '');
      if (!stats) continue;
      const coords = page.coordinates || [];
      const c = coords.find((x) => x.primary) || coords[0];
      articles.push({ title: page.title, wikidata: page.pageprops?.wikibase_item || null, lat: c ? c.lat : null, lon: c ? c.lon : null, stats });
    }
    await sleep(pause);
  }
  log(`Wikipedia: ${articles.length} ski area articles`);
  return articles;
}

// ---------------------------------------------------------------------------
// Matching

const STOP = new Set([
  'ski', 'skiing', 'resort', 'resorts', 'area', 'areas', 'the', 'mt', 'mount', 'mountain', 'station', 'center', 'centre',
  'and', 'at', 'of', 'club', 'skigebiet', 'domaine', 'skiable', 'estacion', 'esqui', 'stazione', 'sciistica',
]);

function tokens(name) {
  const all = norm(String(name || '').replace(/\([^)]*\)/g, ' ')).split(' ').filter(Boolean);
  const kept = all.filter((t) => !STOP.has(t));
  return new Set(kept.length ? kept : all);
}

/** [jaccard, containment] of two names' significant words. */
export function nameScore(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return [0, 0];
  let common = 0;
  for (const t of A) if (B.has(t)) common++;
  return [common / (A.size + B.size - common), common / Math.min(A.size, B.size)];
}

function km(lat1, lon1, lat2, lon2) {
  const k = Math.cos((((lat1 + lat2) / 2) * Math.PI) / 180);
  return Math.hypot((lon2 - lon1) * k, lat2 - lat1) * 111.2;
}

const better = (x, y) => y[0] > x[0] || (y[0] === x[0] && (y[1] > x[1] || (y[1] === x[1] && y[2] > x[2])));

/**
 * areas: Map id → { name, lon, lat, wikidata? }. Returns Map id → article for
 * areas with a confident match: the same Wikidata item (within 60 km), or a
 * similar name within a few kilometres.
 */
export function matchArticles(areas, articles) {
  const byWikidata = new Map(articles.filter((a) => a.wikidata).map((a) => [a.wikidata, a]));
  const grid = new Map();
  for (const a of articles) {
    if (a.lat == null) continue;
    const k = `${Math.floor(a.lon * 4)},${Math.floor(a.lat * 4)}`;
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(a);
  }
  const out = new Map();
  for (const [id, area] of areas) {
    const byId = area.wikidata && byWikidata.get(area.wikidata);
    if (byId && byId.lat != null && km(area.lat, area.lon, byId.lat, byId.lon) < 60) {
      out.set(id, byId);
      continue;
    }
    let best = null;
    const gx = Math.floor(area.lon * 4);
    const gy = Math.floor(area.lat * 4);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (const a of grid.get(`${gx + dx},${gy + dy}`) || []) {
          const d = km(area.lat, area.lon, a.lat, a.lon);
          if (d > 15) continue;
          const t = nameScore(area.name, a.title);
          const n = nameScore(area.name, a.stats.name);
          const [jac, contain] = better(t.concat(0), n.concat(0)) ? n : t;
          const ok = (jac >= 0.99 && d < 15) || (jac >= 0.5 && d < 8) || (contain >= 1 && d < 4);
          if (!ok) continue;
          const rank = [jac, contain, -d];
          if (!best || better(best.rank, rank)) best = { a, rank };
        }
      }
    }
    if (best) out.set(id, best.a);
  }
  return out;
}

/** Compact form stored in an area file: heights as [value, unit] as published. */
export function publishedStats(article) {
  const { top, base, vertical, trails, trailsPlus, lifts } = article.stats;
  const p = { source: 'Wikipedia', title: article.title };
  if (top) p.top = top;
  if (base) p.base = base;
  if (vertical) p.vertical = vertical;
  if (trails) p.trails = trails;
  if (trailsPlus) p.trailsPlus = true;
  if (lifts) p.lifts = lifts;
  return p.top || p.base || p.vertical || p.trails ? p : null;
}
