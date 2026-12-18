// End-to-end smoke test in headless Chromium with all network APIs mocked.
//
//   node tests/e2e.mjs [--shots <dir>]
//
// Builds bundled trail data from the synthetic fixture (scripts/build-data.mjs
// on OpenSkiMap-format files), serves the app locally, and serves terrain tiles
// from tests/.cache/tiles (downloaded on first use with curl). The main flow
// runs with every third-party trail API blocked; later steps remove the bundle
// to exercise the API / Overpass fallbacks. Requires the `playwright` package.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { writeOpenSkiMapFixture } from './helpers/openskimap-fixture.mjs';

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require('playwright'));
} catch {
  const globalRoot = execFileSync('npm', ['root', '-g']).toString().trim();
  ({ chromium } = require(path.join(globalRoot, 'playwright')));
}

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TILE_CACHE = path.join(ROOT, 'tests/.cache/tiles');
const shotsArg = process.argv.indexOf('--shots');
const SHOTS = shotsArg > 0 ? path.resolve(process.argv[shotsArg + 1]) : null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic-area.json'), 'utf8'));
const AREA_ID = fixture.area.id;

// Bundled data, built the same way the Pages workflow does.
const DATA_SRC = path.join(ROOT, 'tests/.cache/openskimap-src');
const DATA_DIR = path.join(ROOT, 'tests/.cache/data');
writeOpenSkiMapFixture(DATA_SRC, fixture);
execFileSync('node', [path.join(ROOT, 'scripts/build-data.mjs'), '--source-dir', DATA_SRC, '--out', DATA_DIR, '--wikipedia', 'none'], { stdio: 'ignore' });
// Published figures as the build adds them from Wikipedia (fetching is covered by the unit tests).
const PUBLISHED = { source: 'Wikipedia', title: 'Test Peak', top: [3600, 'ft'], base: [1900, 'ft'], trails: 86, lifts: 19 };
const areaFile = path.join(DATA_DIR, 'areas', `${AREA_ID}.json`);
fs.writeFileSync(areaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(areaFile, 'utf8')), published: PUBLISHED }));
let bundle = true; // serve /data/ (the self-hosted trail data)

const areaFeature = {
  type: 'Feature',
  geometry: fixture.area.geometry,
  properties: {
    type: 'skiArea',
    id: AREA_ID,
    name: fixture.area.name,
    activities: ['downhill'],
    runConvention: 'north_america',
    statistics: null,
    places: [{ iso3166_1Alpha2: 'US', iso3166_2: 'US-VT', localized: { en: { country: 'United States', region: 'Vermont', locality: 'Testville' } } }],
  },
};
const skiAreas = [{ type: 'Feature', geometry: fixture.area.geometry, properties: { type: 'skiArea', id: AREA_ID, name: fixture.area.name } }];
const featureCollection = {
  type: 'FeatureCollection',
  features: [
    ...fixture.features.runs.map((r) => ({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: r.coords },
      properties: { type: 'run', uses: ['downhill'], name: r.name, difficulty: r.difficulty, skiAreas },
    })),
    ...fixture.features.lifts.map((l) => ({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: l.coords },
      properties: { type: 'lift', liftType: l.type, name: l.name, skiAreas },
    })),
  ],
};

function tile(z, x, y) {
  const file = path.join(TILE_CACHE, `${z}`, `${x}_${y}.png`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      execFileSync('curl', ['-sSf', '-m', '30', '-o', file, `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`]);
    } catch {
      return null;
    }
  }
  return fs.readFileSync(file);
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff': 'font/woff', '.json': 'application/json', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath.startsWith('/data/')) {
    const file = path.join(DATA_DIR, urlPath.slice('/data/'.length));
    if (!bundle || !file.startsWith(DATA_DIR) || !fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return fs.createReadStream(file).pipe(res);
  }
  const p = path.join(ROOT, urlPath);
  const file = p.endsWith('/') ? path.join(p, 'index.html') : p;
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined });
const page = await browser.newPage({ viewport: { width: 1360, height: 900 }, acceptDownloads: true });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

const CORS = { 'Access-Control-Allow-Origin': '*' };
// Which third-party behaviour the mocks simulate (bundle aside):
//   blocked  – every trail/search API is unreachable (default: bundle only)
//   api      – OpenSkiMap search + bbox API work
//   overpass – OpenSkiMap down; overpass-api.de hangs, a mirror answers
//   hang     – every trail source hangs (OpenSkiMap search still works)
let mode = 'blocked';
const never = () => new Promise(() => {});

const overpassJson = {
  elements: [
    ...fixture.features.runs.map((r, i) => ({ type: 'way', id: i + 1, tags: { 'piste:type': 'downhill', name: r.name, 'piste:difficulty': r.difficulty }, geometry: r.coords.map(([lon, lat]) => ({ lat, lon })) })),
    ...fixture.features.lifts.map((l, i) => ({ type: 'way', id: 1000 + i, tags: { aerialway: 'chair_lift', name: l.name }, geometry: l.coords.map(([lon, lat]) => ({ lat, lon })) })),
  ],
};

await page.route('https://api.openskimap.org/**', (route) => {
  const url = new URL(route.request().url());
  if (mode === 'blocked') return route.abort();
  if (url.pathname === '/search') return route.fulfill({ json: [areaFeature], headers: CORS });
  if (mode === 'hang') return never();
  if (url.pathname === '/features.geojson' && mode === 'api') return route.fulfill({ json: featureCollection, headers: CORS });
  return route.fulfill({ status: 404, body: '', headers: CORS });
});
await page.route('https://tiles.openskimap.org/**', (route) => route.abort());
await page.route(/overpass-api\.de|overpass\.private\.coffee|overpass\.kumi\.systems|maps\.mail\.ru/, (route) => {
  if (mode === 'overpass' && route.request().url().includes('private.coffee')) return route.fulfill({ json: overpassJson, headers: CORS });
  if (mode === 'overpass' || mode === 'hang') return never();
  return route.abort();
});
await page.route(/nominatim\.openstreetmap\.org/, (route) => route.abort());
await page.route('https://s3.amazonaws.com/elevation-tiles-prod/**', (route) => {
  const m = route.request().url().match(/terrarium\/(\d+)\/(\d+)\/(\d+)\.png/);
  const body = m && tile(m[1], m[2], m[3]);
  return body ? route.fulfill({ body, contentType: 'image/png', headers: CORS }) : route.fulfill({ status: 404, body: '', headers: CORS });
});

let failures = 0;
async function step(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}\n     ${err.message}`);
  }
}

console.log(`serving ${base}`);
await page.goto(base);
await page.evaluate(() => localStorage.clear());
await page.reload();
console.log('page loaded');

await step('search returns the fixture area', async () => {
  await page.fill('#search-input', 'Test Peak');
  await page.click('#search-form button[type=submit]');
  await page.waitForSelector('#search-results button', { timeout: 10000 });
  assert.match(await page.textContent('#search-results'), /Test Peak/);
});

await step('selecting an area renders a preview with stats', async () => {
  await page.click('#search-results button');
  await page.waitForSelector('#preview svg', { timeout: 30000 });
  await page.waitForFunction(() => document.querySelectorAll('#preview svg path').length > 20);
  assert.match(await page.textContent('#search-status'), /bundled OpenSkiMap data/);
  const facts = await page.textContent('#facts');
  assert.match(facts, /Summit\s*3,600 FT/, 'published summit, exactly');
  assert.match(facts, /Base\s*1,900 FT/);
  assert.match(facts, /Vertical\s*1,700 FT/);
  assert.match(facts, /Trails\s*86/);
  assert.match(facts, /Lifts\s*19/);
  assert.match(facts, /42\.\d{4}° N/);
  const source = await page.textContent('#stats-source');
  assert.match(source, /Published figures \(summit, base, vertical, trail count, lift count\) from Wikipedia: Test Peak/);
  assert.match(source, /Map estimate: [\d,]+ ft summit, [\d,]+ ft base, 34 trails, 7 lifts/);
  assert.equal(await page.getAttribute('#stats-source a', 'href'), 'https://en.wikipedia.org/wiki/Test_Peak');
});

await step('published figures print exactly on the design and can be switched off', async () => {
  const printed = await page.evaluate(() => window.__fallLine.content.stats.map((s) => `${s.value} ${s.unit}`.trim()));
  assert.ok(printed.includes('3,600 FT') && printed.includes('1,700 FT') && printed.includes('86'), printed.join(', '));
  await page.click('#usePublished');
  await page.waitForFunction(() => /Trails\s*34/.test(document.querySelector('#facts').textContent));
  assert.match(await page.textContent('#stats-source'), /switched off/);
  assert.doesNotMatch(await page.textContent('#facts'), /Summit\s*3,600 FT/);
  await page.click('#usePublished');
  await page.waitForFunction(() => /Trails\s*86/.test(document.querySelector('#facts').textContent));
});

for (const id of ['summit', 'topo', 'badge', 'ticket']) {
  await step(`template ${id} renders`, async () => {
    await page.click(`.tpl[data-id="${id}"]`);
    await page.waitForTimeout(400);
    const n = await page.$$eval('#preview svg path', (els) => els.length);
    assert.ok(n > 20, `only ${n} paths`);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `app-${id}.png`) });
  });
}

await step('rotating and switching to ridgelines re-renders', async () => {
  await page.click('.tpl[data-id="summit"]');
  await page.selectOption('#terrain', 'ridges');
  await page.fill('#azimuth', '40');
  await page.dispatchEvent('#azimuth', 'input');
  await page.waitForTimeout(400);
  assert.ok((await page.$$eval('#preview svg #terrain-lines path, #preview svg #terrain path', (e) => e.length)) > 0);
});

await step('overrides and text edits flow into the design', async () => {
  await page.fill('#t-title', 'Mt. Test');
  await page.fill('[data-override="trails"]', '86');
  await page.waitForTimeout(300);
  const doc = await page.evaluate(() => window.__fallLine.current.overrides.trails);
  assert.equal(doc, '86');
});

await step('exported SVG is laser friendly', async () => {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-export-svg')]);
  const file = await download.path();
  const svg = fs.readFileSync(file, 'utf8');
  assert.match(download.suggestedFilename(), /^mt-test-summit-102x102mm\.svg$/);
  assert.match(svg, /width="101.6mm" height="101.6mm" viewBox="0 0 101.6 101.6"/);
  assert.doesNotMatch(svg, /<text|<use|clipPath|<mask|stroke-dasharray|<style|<filter/);
  assert.match(svg, /<g id="trails"/);
  assert.match(svg, /<g id="text" fill="#000000"/);
  if (SHOTS) fs.copyFileSync(file, path.join(SHOTS, 'export.svg'));
});

await step('every layer engraves (no score lines) and line width is adjustable', async () => {
  const legend = await page.textContent('#legend');
  assert.match(legend, /Engrave/);
  assert.doesNotMatch(legend, /Score/);
  await page.fill('#lineWidth', '0.4');
  await page.dispatchEvent('#lineWidth', 'input');
  await page.waitForTimeout(300);
  const widths = await page.evaluate(() => window.__fallLine.doc.items.filter((i) => i.layer === 'frame').map((i) => i.width));
  assert.ok(widths.length && widths.every((w) => Math.abs(w - 0.4) < 1e-9), `frame widths ${widths}`);
});

await step('PNG mockup downloads', async () => {
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btn-export-png')]);
  const buf = fs.readFileSync(await download.path());
  assert.equal(buf.subarray(1, 4).toString(), 'PNG');
});

await step('top-down map mode with contours', async () => {
  await page.click('#view-mode button[data-value="map"]');
  await page.waitForTimeout(500);
  assert.ok((await page.$$eval('#preview svg #terrain-lines path, #preview svg #terrain path', (e) => e.length)) > 0);
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'app-map.png') });
});

await step('settings persist across reloads', async () => {
  await page.reload();
  await page.waitForSelector('#preview svg path', { timeout: 30000 });
  assert.equal(await page.evaluate(() => window.__fallLine.settings.view.mode), 'map');
});

const trailsFact = async () => Number((await page.textContent('#facts')).match(/Trails\s*(\d+)/)[1]);

await step('crop: a loop drawn on the trail map keeps only the trails inside it', async () => {
  await page.click('#view-mode button[data-value="3d"]');
  // Published figures belong to the resort and stay put; compare map counts.
  if (await page.isChecked('#usePublished')) await page.click('#usePublished');
  await page.waitForFunction(() => /Trails\s*34/.test(document.querySelector('#facts').textContent));
  await page.click('#crop-open');
  await page.waitForSelector('#crop-editor:not(.hidden) #crop-map path.crop-run');
  assert.match(await page.textContent('#crop-summary'), /All \d+ trails/);
  const before = await trailsFact();
  const box = await page.locator('#crop-map').boundingBox();
  // Press, drag around the left half of the map, release.
  const at = ([fx, fy]) => [box.x + box.width * fx, box.y + box.height * fy];
  await page.mouse.move(...at([0.02, 0.02]));
  await page.mouse.down();
  for (const p of [[0.5, 0.02], [0.5, 0.98], [0.02, 0.98], [0.02, 0.04]]) await page.mouse.move(...at(p), { steps: 12 });
  await page.mouse.up();
  assert.match(await page.textContent('#crop-summary'), /Keeping \d+ of \d+ trails/);
  assert.ok((await page.$$eval('#crop-map path.out', (e) => e.length)) > 0, 'trails outside the loop are greyed out');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'app-crop-editor.png') });
  await page.click('#crop-apply');
  await page.waitForFunction((n) => +(document.querySelector('#facts').textContent.match(/Trails\s*(\d+)/) || [])[1] < n, before);
  const after = await trailsFact();
  assert.ok(after > 0 && after < before, `${after} of ${before} trails`);
  assert.match(await page.textContent('#crop-status'), /Cropped/);
  assert.equal(await page.textContent('#crop-open'), 'Edit crop…');
  assert.ok(await page.isHidden('#crop-editor'));
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'app-cropped.png') });
});

await step('crop: is remembered for the ski area', async () => {
  const cropped = await trailsFact();
  await page.reload();
  await page.waitForFunction(() => /Cropped/.test(document.querySelector('#crop-status').textContent), null, { timeout: 30000 });
  assert.equal(await trailsFact(), cropped);
  assert.match(await page.textContent('#search-status'), /saved crop is applied/);
});

await step('crop: Escape closes the editor without changes, Show all restores every trail', async () => {
  const cropped = await trailsFact();
  await page.click('#crop-open');
  await page.click('#crop-clear');
  await page.keyboard.press('Escape');
  assert.ok(await page.isHidden('#crop-editor'));
  assert.equal(await trailsFact(), cropped);
  await page.click('#crop-reset');
  await page.waitForFunction(() => /Trails\s*34/.test(document.querySelector('#facts').textContent));
  assert.match(await page.textContent('#crop-status'), /every trail/);
  assert.deepEqual(await page.evaluate(() => Object.keys(window.__fallLine.crops)), []);
  await page.click('#usePublished');
  await page.waitForFunction(() => /Trails\s*86/.test(document.querySelector('#facts').textContent));
});

await step('no console errors', async () => {
  assert.deepEqual(errors, []);
});

// --- Fallback paths. These deliberately fail requests, so they run after the
// console-error check. Timeouts are scaled down so the hang cases are quick.
async function loadFixture() {
  await page.click('#view-mode button[data-value="3d"]');
  await page.fill('#search-input', 'Test Peak');
  await page.click('#search-form button[type=submit]');
  await page.waitForSelector('#search-results button');
  await page.evaluate(() => (document.querySelector('#search-status').textContent = ''));
  await page.click('#search-results button');
}
const statusText = () => page.textContent('#search-status');

await step('without bundled data, falls back to the OpenSkiMap API', async () => {
  bundle = false;
  mode = 'api';
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await loadFixture();
  await page.waitForFunction(() => /Loaded|Couldn't/.test(document.querySelector('#search-status').textContent), null, { timeout: 30000 });
  assert.match(await statusText(), /Loaded .*from OpenSkiMap/);
  assert.match(await page.textContent('#facts'), /Trails\s*34/);
});

await step('falls back to an Overpass mirror when the main server hangs', async () => {
  mode = 'overpass';
  await page.evaluate(() => (window.__FALL_LINE_TIMEOUT_SCALE = 0.05));
  await loadFixture();
  await page.waitForFunction(() => /Loaded|Couldn't/.test(document.querySelector('#search-status').textContent), null, { timeout: 30000 });
  assert.match(await statusText(), /Loaded .*OpenStreetMap \(Overpass\)/);
  assert.match(await page.textContent('#facts'), /Trails\s*34/);
});

await step('shows a clear error instead of spinning forever when every source hangs', async () => {
  mode = 'hang';
  await loadFixture();
  await page.waitForFunction(() => /Couldn't load/.test(document.querySelector('#search-status').textContent), null, { timeout: 30000 });
  const msg = await statusText();
  assert.match(msg, /didn't respond within/);
  assert.ok(await page.$eval('#busy', (el) => el.classList.contains('hidden')), 'spinner hidden');
});

await step('Cancel stops a slow load', async () => {
  mode = 'hang';
  await page.evaluate(() => (window.__FALL_LINE_TIMEOUT_SCALE = 1));
  await loadFixture();
  await page.waitForSelector('#busy-cancel:not(.hidden)', { timeout: 5000 });
  await page.click('#busy-cancel');
  await page.waitForFunction(() => /cancelled/i.test(document.querySelector('#search-status').textContent), null, { timeout: 5000 });
  assert.ok(await page.$eval('#busy', (el) => el.classList.contains('hidden')));
});

await browser.close();
server.close();
console.log(failures ? `\n${failures} failing` : '\nall passing');
process.exit(failures ? 1 : 0);
