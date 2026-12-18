// Unit tests: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { simplify, chaikin, clipPolyline, dashPolyline, polylineLength, pathData, signedArea, resample, gaussianSmooth, strokeOutline, lineMask, knockout } from '../js/render/geometry.js';
import { isolines, niceInterval } from '../js/render/contours.js';
import { DemGrid } from '../js/render/dem-grid.js';
import { buildScene, DEFAULT_VIEW, uphillBearing, cleanVisibility } from '../js/render/scene.js';
import { buildModel, attachElevation, computeStats, groupTrails, joinRuns } from '../js/data/model.js';
import { formatCoords, elevationParts, difficultyInfo, difficultyClass, slugify, placeLabel } from '../js/format.js';
import { buildContent, currentSeason } from '../js/content.js';
import { loadFont } from '../js/fonts.js';
import { textPath, arcTextPath, fitSize, layoutText } from '../js/render/text.js';
import { composeDesign } from '../js/render/compose.js';
import { TEMPLATES } from '../js/render/templates.js';
import { buildSvg } from '../js/render/svg.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const fontLoader = (p) => Promise.resolve(fs.readFileSync(path.join(ROOT, 'fonts', p))).then((b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

// A synthetic cone-shaped mountain: summit at (sx, sy), 900 m relief.
function coneDem([sx, sy] = [0, 0], n = 121, half = 3000) {
  const cell = (2 * half) / (n - 1);
  const data = new Float32Array(n * n);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = -half + i * cell;
      const y = -half + j * cell;
      data[j * n + i] = 1000 + 900 * Math.max(0, 1 - Math.hypot(x - sx, y - sy) / 2500);
    }
  }
  return new DemGrid({ nx: n, ny: n, x0: -half, y0: -half, cell, data });
}

test('simplify keeps endpoints and drops collinear points', () => {
  const line = [[0, 0], [1, 0.001], [2, 0], [3, 0]];
  assert.deepEqual(simplify(line, 0.01), [[0, 0], [3, 0]]);
});

test('chaikin preserves endpoints', () => {
  const out = chaikin([[0, 0], [10, 0], [10, 10]], 2);
  assert.deepEqual(out[0], [0, 0]);
  assert.deepEqual(out[out.length - 1], [10, 10]);
  assert.ok(out.length > 3);
});

test('clipPolyline clips to rect and subtracts holes', () => {
  const rect = { type: 'rect', x: 0, y: 0, w: 10, h: 10 };
  assert.deepEqual(clipPolyline([[-5, 5], [15, 5]], { shape: rect }), [[[0, 5], [10, 5]]]);
  const parts = clipPolyline([[-5, 5], [15, 5]], { shape: rect, holes: [{ type: 'rect', x: 4, y: 0, w: 2, h: 10 }] });
  assert.deepEqual(parts, [[[0, 5], [4, 5]], [[6, 5], [10, 5]]]);
  const circ = clipPolyline([[-10, 0], [10, 0]], { shape: { type: 'circle', cx: 0, cy: 0, r: 5 } });
  assert.equal(circ.length, 1);
  assert.ok(Math.abs(circ[0][0][0] + 5) < 1e-9 && Math.abs(circ[0][1][0] - 5) < 1e-9);
});

test('clipPolyline keeps continuous inside runs as one polyline', () => {
  const parts = clipPolyline([[1, 1], [2, 2], [3, 1], [4, 2]], { shape: { type: 'rect', x: 0, y: 0, w: 10, h: 10 } });
  assert.equal(parts.length, 1);
  assert.equal(parts[0].length, 4);
});

test('dashPolyline produces real dash segments', () => {
  const dashes = dashPolyline([[0, 0], [10, 0]], 1, 1);
  assert.equal(dashes.length, 5);
  for (const d of dashes) assert.ok(Math.abs(polylineLength(d) - 1) < 1e-9);
});

test('pathData formats compactly', () => {
  assert.equal(pathData([[[0, 0], [1.23456, -0.00001]]]), 'M0 0L1.235 0');
});

test('signedArea is positive for clockwise (screen) polygons', () => {
  assert.ok(signedArea([[0, 0], [1, 0], [1, 1], [0, 1]]) > 0);
});

test('isolines of a cone are closed rings at the right radius', () => {
  const dem = coneDem();
  const lines = isolines(dem.data, dem.nx, dem.ny, 1450);
  assert.equal(lines.length, 1);
  const ring = lines[0];
  const first = ring[0];
  const last = ring[ring.length - 1];
  assert.ok(Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-9, 'ring is closed');
  const r = Math.hypot(dem.x0 + ring[5][0] * dem.cell, dem.y0 + ring[5][1] * dem.cell);
  assert.ok(Math.abs(r - 1250) < 60, `radius ${r}`);
});

test('niceInterval picks round numbers', () => {
  assert.equal(niceInterval(700, 15), 50);
  assert.equal(niceInterval(120, 12), 10);
});

test('format helpers', () => {
  assert.deepEqual(elevationParts(1097.28, 'ft'), { value: '3,600', unit: 'FT' });
  assert.deepEqual(elevationParts(1097.28, 'm'), { value: '1,097', unit: 'M' });
  assert.deepEqual(formatCoords(42.96021, -72.92043), { lat: '42.9602° N', lon: '72.9204° W' });
  assert.deepEqual(formatCoords(42.5, -72.25, 'dms'), { lat: '42°30′00″ N', lon: '72°15′00″ W' });
  assert.equal(difficultyInfo('expert').symbol, 'double');
  assert.equal(difficultyInfo('intermediate', 'europe').short, 'Red');
  assert.equal(difficultyClass('freeride'), 'expert');
  assert.equal(slugify('Mürren – Schilthorn!'), 'murren-schilthorn');
  assert.equal(placeLabel({ region: 'Vermont', country: 'United States', countryCode: 'US' }), 'Vermont · USA');
  assert.equal(currentSeason(new Date(2026, 9, 19)), '2026/27');
  assert.equal(currentSeason(new Date(2027, 1, 1)), '2026/27');
});

test('groupTrails merges named segments and drops short unnamed connectors', () => {
  const runs = [
    { name: 'Ego Alley', difficulty: 'advanced', pts: [[0, 0], [0, 300]] },
    { name: 'ego alley ', difficulty: 'expert', pts: [[0, 300], [0, 600]] },
    { name: null, difficulty: 'easy', pts: [[0, 0], [0, 100]] },
    { name: null, difficulty: 'easy', pts: [[0, 0], [0, 400]] },
  ];
  const trails = groupTrails(runs);
  assert.equal(trails.length, 2);
  assert.equal(trails[0].difficulty, 'expert');
});

function coneModel() {
  // Runs descending the east face of the cone; lift up the middle.
  const mk = (name, difficulty, a) => ({
    name,
    difficulty,
    coords: Array.from({ length: 30 }, (_, i) => {
      const r = 100 + i * 70;
      const x = r * Math.cos(a);
      const y = r * Math.sin(a);
      return [-72.9 + x / 81500, 43 + y / 110574];
    }),
  });
  const features = {
    runs: [mk('A', 'easy', -0.4), mk('B', 'intermediate', 0), mk('C', 'expert', 0.4)],
    lifts: [{ name: 'L', type: 'chair_lift', coords: [[-72.9 + 2000 / 81500, 43], [-72.9 + 150 / 81500, 43]] }],
  };
  const model = buildModel(features);
  model.summitLocal = model.proj.toLocal([-72.9, 43]);
  return model;
}

function coneFor(model) {
  return coneDem(model.summitLocal);
}

test('model + stats on a synthetic mountain', () => {
  const model = coneModel();
  const dem = coneFor(model);
  attachElevation(model, dem);
  const stats = computeStats({ center: model.center, statistics: null }, model, dem);
  assert.equal(stats.trailCount, 3);
  assert.equal(stats.maxDifficulty, 'expert');
  assert.ok(stats.summit > stats.base);
  assert.equal(stats.liftCount, 1);
});

test('uphill bearing faces the summit from the base', () => {
  const model = coneModel();
  const dem = coneFor(model);
  // Runs go east (downhill), so looking uphill means looking roughly west.
  const az = uphillBearing(model, dem);
  assert.ok(az > 240 && az < 300, `bearing ${az}`);
});

test('3D scene hides trails behind the mountain', () => {
  const model = coneModel();
  const dem = coneFor(model);
  attachElevation(model, dem);
  const front = buildScene(model, dem, { ...DEFAULT_VIEW, azimuth: 270, terrain: 'ridges' });
  const back = buildScene(model, dem, { ...DEFAULT_VIEW, azimuth: 90, terrain: 'outline' });
  const len = (s) => s.trails.reduce((a, t) => a + t.lines.reduce((b, l) => b + l.length, 0), 0);
  assert.ok(len(front) > len(back) * 1.5, `front ${len(front)} vs back ${len(back)}`);
  assert.ok(front.terrain.length > 10);
  assert.ok(back.terrain.length >= 1);
});

test('map scene draws contours', () => {
  const model = coneModel();
  const dem = coneFor(model);
  attachElevation(model, dem);
  const scene = buildScene(model, dem, { ...DEFAULT_VIEW, mode: 'map', terrain: 'contours' });
  assert.ok(scene.terrain.length > 5);
  assert.equal(scene.trails.length, 3);
});

test('text renders to outline paths, fits and bends', async () => {
  const font = await loadFont('cinzel', fontLoader);
  const t = textPath(font, 'Mount Snow', { x: 50, y: 50, size: 10 });
  assert.ok(t.d.startsWith('M') && t.width > 20);
  assert.ok(fitSize(font, 'A very long resort name indeed', 40, 12) < 12);
  const arc = arcTextPath(font, 'Zürich', { cx: 50, cy: 50, r: 40, size: 6, side: 'top' });
  assert.ok(arc.d.length > 100);
  // Fallback glyphs: prime → apostrophe when missing.
  assert.ok(layoutText(font, '42°57′', { size: 10 }).placed.length === 6);
});

test('every template composes into a laser-safe SVG', async () => {
  const model = coneModel();
  const dem = coneFor(model);
  attachElevation(model, dem);
  const stats = computeStats({ center: model.center, statistics: null }, model, dem);
  const fonts = {
    title: await loadFont('cinzel', fontLoader),
    body: await loadFont('montserrat', fontLoader),
    bold: await loadFont('montserrat-bold', fontLoader),
    script: await loadFont('great-vibes', fontLoader),
  };
  for (const tpl of TEMPLATES) {
    const size = tpl.sizes[0];
    const scene = buildScene(model, dem, { ...DEFAULT_VIEW, ...tpl.defaults, azimuth: 270 });
    const content = buildContent(stats, {
      texts: { title: 'Cone Mountain', subtitle: 'Vermont · USA', personal: 'Est. 1954', header: 'Lift Ticket', stub: 'Admit One' },
      stats: { summit: true, vertical: true, trails: true, difficulty: true },
      overrides: { trails: '86' },
      units: 'ft',
      coordStyle: 'decimal',
      coordSource: 'center',
      showCoords: true,
      showSerial: true,
      convention: 'north_america',
    });
    assert.equal(content.stats.find((s) => s.id === 'trails').value, '86');
    const doc = composeDesign({ template: tpl, W: size.w, H: size.h, scene, content, fonts, options: { titleScale: 1, smallCaps: true, border: true, dividers: true, cornerRadius: 3 }, artOptions: { highlight: 'B' } });
    const svg = buildSvg(doc, { mode: 'export', colorMode: 'layers', includeCut: true });
    assert.match(svg, new RegExp(`width="${size.w}mm" height="${size.h}mm"`), tpl.id);
    assert.doesNotMatch(svg, /<text|<use|clipPath|<mask|dasharray|<style|NaN|undefined|Infinity/, tpl.id);
    assert.match(svg, /<g id="trails" fill="#0000FF" stroke="none"/, tpl.id);
    assert.match(svg, /<g id="highlight"/, tpl.id);
    assert.match(svg, /<g id="cut"/, tpl.id);
    // Everything except the optional cut guide is a filled shape: no hairline scores.
    const strokeGroups = [...svg.matchAll(/<g id="([^"]+)"[^>]*stroke="(?!none)[^"]+"/g)].map((m) => m[1]);
    assert.deepEqual(strokeGroups, ['cut'], tpl.id);
    // Everything must sit on the blank.
    const nums = [...svg.matchAll(/d="([^"]+)"/g)].flatMap((m) => (m[1].match(/-?\d+(\.\d+)?/g) || []).map(Number));
    assert.ok(Math.min(...nums) > -1 && Math.max(...nums) < Math.max(size.w, size.h) + 1, tpl.id);
  }
});

test('joinRuns chains split OSM ways into continuous trails', () => {
  const runs = joinRuns([
    { name: 'A', difficulty: 'easy', pts: [[0, 0], [0, 100]] },
    { name: 'A', difficulty: 'expert', pts: [[0, 300], [0, 200]] },
    { name: 'A ', difficulty: 'easy', pts: [[0, 100], [0, 200]] },
    { name: 'B', difficulty: 'easy', pts: [[0, 100], [90, 100]] },
  ]);
  const a = runs.find((r) => r.name === 'A');
  assert.equal(runs.length, 2);
  assert.equal(a.difficulty, 'expert');
  assert.equal(polylineLength(a.pts), 300);
});

test('resample + gaussianSmooth remove jitter but keep endpoints', () => {
  const noisy = Array.from({ length: 101 }, (_, i) => [i * 5, i % 2 ? 3 : -3]);
  const smooth = gaussianSmooth(resample(noisy, 5), 4);
  assert.deepEqual(smooth[0], noisy[0]);
  assert.deepEqual(smooth[smooth.length - 1], noisy[noisy.length - 1]);
  const mid = smooth.slice(10, -10).map((p) => Math.abs(p[1]));
  assert.ok(Math.max(...mid) < 0.5, `residual wobble ${Math.max(...mid)}`);
});

test('cleanVisibility fills flicker gaps and drops specks', () => {
  const T = true;
  const F = false;
  assert.deepEqual(cleanVisibility([T, T, T, T, T, F, T, T, T, T, T], 3, 5), Array(11).fill(T));
  assert.deepEqual(cleanVisibility([F, F, F, F, T, T, F, F, F, F], 1, 5), Array(10).fill(F));
});

test('strokeOutline makes a closed shape of the requested width', () => {
  const o = strokeOutline([[0, 0], [10, 0]], [0.5, 0.5]);
  const ys = o.map((p) => p[1]);
  assert.ok(Math.abs(Math.max(...ys) - 0.5) < 1e-9 && Math.abs(Math.min(...ys) + 0.5) < 1e-9);
  const xs = o.map((p) => p[0]);
  assert.ok(Math.min(...xs) < 0 && Math.max(...xs) > 10, 'round caps extend past the ends');
});

test('knockout cuts lines where they pass near trails', () => {
  const mask = lineMask([[[0, 5], [20, 5]]], 1, 20, 20);
  const parts = knockout([[[10, 0], [10, 10]]], mask);
  assert.equal(parts.length, 2);
  assert.ok(parts[0][parts[0].length - 1][1] < 4.1 && parts[1][0][1] > 5.9);
});

// Bounding box of path data; arcs counted by endpoint ± radius.
function pathBox(d) {
  const toks = d.match(/[MLCQAZ]|-?\d*\.?\d+(?:e-?\d+)?/g) || [];
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const add = (x, y) => {
    b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
  };
  let i = 0;
  let cmd = '';
  const n = () => +toks[i++];
  while (i < toks.length) {
    if (/[A-Z]/.test(toks[i])) cmd = toks[i++];
    if (cmd === 'Z') continue;
    if (cmd === 'M' || cmd === 'L') add(n(), n());
    else if (cmd === 'Q') { add(n(), n()); add(n(), n()); }
    else if (cmd === 'C') { add(n(), n()); add(n(), n()); add(n(), n()); }
    else if (cmd === 'A') { const r = n(); n(); n(); n(); n(); const x = n(); const y = n(); add(x - r, y - r); add(x + r, y + r); }
    else i++;
  }
  return b;
}

test('lift ticket keeps every element on the ticket and clear of the notches', async () => {
  const model = coneModel();
  const dem = coneFor(model);
  attachElevation(model, dem);
  const stats = computeStats({ center: model.center, statistics: null }, model, dem);
  const fonts = {
    title: await loadFont('cinzel', fontLoader),
    body: await loadFont('montserrat', fontLoader),
    bold: await loadFont('montserrat-bold', fontLoader),
    script: await loadFont('great-vibes', fontLoader),
  };
  const tpl = TEMPLATES.find((t) => t.id === 'ticket');
  const sizes = [...tpl.sizes, { w: 101.6, h: 101.6 }, { w: 76.2, h: 127 }];
  for (const size of sizes) {
    for (const many of [false, true]) {
      const scene = buildScene(model, dem, { ...DEFAULT_VIEW, azimuth: 270 });
      const content = buildContent(stats, {
        texts: { title: many ? 'Whistler Blackcomb Resort' : 'Cone', subtitle: 'British Columbia · Canada', personal: many ? 'Our first run together · 2026' : '', header: 'Lift Ticket · 2026/27 Season', stub: 'Admit One' },
        stats: many ? { summit: true, base: true, vertical: true, trails: true, lifts: true, difficulty: true } : { summit: true, trails: true, difficulty: true },
        overrides: {}, units: 'ft', coordStyle: many ? 'dms' : 'decimal', coordSource: 'center', showCoords: true, showSerial: true, convention: 'north_america',
      });
      const doc = composeDesign({ template: tpl, W: size.w, H: size.h, scene, content, fonts, options: { titleScale: many ? 1.4 : 1, smallCaps: true, border: true, cornerRadius: 3 }, artOptions: {} });
      const { w: W, h: H } = size;
      // Same proportions as the template: notches are cut into the blank,
      // centred on its top and bottom edges at the perforation.
      const u = Math.min(H, W / 1.55);
      const border = u * 0.065; // outline inset + inner border offset
      const px = Math.min(W * 0.215, u * 0.36);
      const notchBorder = u * 0.075 + border; // the border's notch arc radius
      for (const it of doc.items) {
        if (it.layer === 'frame') continue;
        const [x0, y0, x1, y1] = pathBox(it.d);
        const where = `${W}x${H} ${many ? 'busy' : 'plain'} ${it.layer} [${x0.toFixed(1)},${y0.toFixed(1)},${x1.toFixed(1)},${y1.toFixed(1)}]`;
        assert.ok(x0 >= border && y0 >= border && x1 <= W - border && y1 <= H - border, `outside the border: ${where}`);
        for (const [cx, cy] of [[px, 0], [px, H]]) {
          const nx = Math.max(x0, Math.min(cx, x1));
          const ny = Math.max(y0, Math.min(cy, y1));
          assert.ok(Math.hypot(nx - cx, ny - cy) >= notchBorder + u * 0.01, `crosses a notch: ${where}`);
        }
      }
    }
  }
});

test('bold trail style engraves trails as filled shapes', async () => {
  const model = coneModel();
  const dem = coneFor(model);
  attachElevation(model, dem);
  const scene = buildScene(model, dem, { ...DEFAULT_VIEW, azimuth: 270 });
  const { Doc, placeArt } = await import('../js/render/art.js');
  const bold = new Doc(100, 100);
  placeArt(bold, scene, { x: 5, y: 5, w: 90, h: 60 }, null, { trailStyle: 'bold' });
  assert.ok(bold.items.some((i) => i.layer === 'trails' && i.kind === 'fill'));
  const line = new Doc(100, 100);
  placeArt(line, scene, { x: 5, y: 5, w: 90, h: 60 }, null, { trailStyle: 'line' });
  assert.ok(line.items.some((i) => i.layer === 'trails' && i.kind === 'stroke'));
  assert.ok(!line.items.some((i) => i.layer === 'trails' && i.kind === 'fill'));
});

test('every line is engraved at its width (outlined, not scored)', async () => {
  const { strokeToFill, flattenPath } = await import('../js/render/outline.js');
  const d = strokeToFill('M0 0L10 0', 0.3);
  const pts = flattenPath(d).flatMap((s) => s.pts);
  const ys = pts.map((p) => p[1]);
  assert.ok(Math.abs(Math.max(...ys) - 0.15) < 0.01 && Math.abs(Math.min(...ys) + 0.15) < 0.01, 'band is 0.3 mm wide');
  // A closed ring outlines to an outer and an inner contour.
  assert.equal(flattenPath(strokeToFill('M0 5A5 5 0 1 0 10 5A5 5 0 1 0 0 5Z', 0.3)).length, 2);
  // Overlapping lines merge into one shape (no double burn).
  assert.equal(flattenPath(strokeToFill('M0 0L10 0M5 -1L5 1', 0.3)).length, 1);
});

test('compose gives every line a physical width from the line-width setting', async () => {
  const model = coneModel();
  const dem = coneFor(model);
  attachElevation(model, dem);
  const stats = computeStats({ center: model.center, statistics: null }, model, dem);
  const fonts = {
    title: await loadFont('cinzel', fontLoader),
    body: await loadFont('montserrat', fontLoader),
    bold: await loadFont('montserrat-bold', fontLoader),
    script: await loadFont('great-vibes', fontLoader),
  };
  const tpl = TEMPLATES.find((t) => t.id === 'badge');
  const scene = buildScene(model, dem, { ...DEFAULT_VIEW, azimuth: 270, terrain: 'ridges' });
  const content = buildContent(stats, { texts: { title: 'Cone' }, stats: { summit: true }, overrides: {}, units: 'ft', convention: 'north_america' });
  const doc = composeDesign({ template: tpl, W: 101.6, H: 101.6, scene, content, fonts, options: { titleScale: 1, border: true, lineWidth: 0.4 } });
  const strokes = doc.items.filter((i) => i.kind === 'stroke');
  assert.ok(strokes.length > 0);
  assert.ok(strokes.every((i) => i.width >= 0.3), 'no line thinner than 0.3 mm at a 0.4 mm setting (terrain is 0.8×)');
  assert.ok(strokes.some((i) => i.layer === 'frame' && Math.abs(i.width - 0.4) < 1e-9));
});

test('exported art layers never overlap (no spot is burned twice)', async () => {
  const { fillPaths, clip, area } = await import('../js/render/outline.js');
  const { engraveDoc } = await import('../js/render/svg.js');
  const model = coneModel();
  const dem = coneFor(model);
  attachElevation(model, dem);
  const stats = computeStats({ center: model.center, statistics: null }, model, dem);
  const fonts = {
    title: await loadFont('cinzel', fontLoader),
    body: await loadFont('montserrat', fontLoader),
    bold: await loadFont('montserrat-bold', fontLoader),
    script: await loadFont('great-vibes', fontLoader),
  };
  const tpl = TEMPLATES.find((t) => t.id === 'summit');
  const scene = buildScene(model, dem, { ...DEFAULT_VIEW, azimuth: 270, terrain: 'ridges' });
  const content = buildContent(stats, { texts: { title: 'Cone' }, stats: { summit: true }, overrides: {}, units: 'ft', convention: 'north_america' });
  const doc = composeDesign({ template: tpl, W: 101.6, H: 101.6, scene, content, fonts, options: { titleScale: 1, border: true }, artOptions: { highlight: 'B', knockout: false } });
  const layers = engraveDoc(doc).filter((e) => e.layer !== 'text');
  assert.ok(layers.some((l) => l.layer === 'lifts') && layers.some((l) => l.layer === 'highlight'));
  for (let i = 0; i < layers.length; i++) {
    for (let j = i + 1; j < layers.length; j++) {
      const overlap = Math.abs(area(clip('intersection', fillPaths(layers[i].d), fillPaths(layers[j].d))));
      assert.ok(overlap < 0.01, `${layers[i].layer} overlaps ${layers[j].layer} by ${overlap.toFixed(3)} mm²`);
    }
  }
});

// ---------------------------------------------------------------------------
// Data loading: tile decoding, deadlines and Overpass mirror racing.

import http from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import { writeOpenSkiMapFixture } from './helpers/openskimap-fixture.mjs';
import { writeOsmPistesFixture } from './helpers/osm-fixture.mjs';

/** Local test servers: 'hang' never answers, 'fail' returns 500, else JSON. */
async function testServer(behaviour) {
  const srv = http.createServer((req, res) => {
    if (behaviour === 'hang') return;
    if (behaviour === 'fail') return res.writeHead(500).end('boom');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(behaviour));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/api/interpreter`, close: () => { srv.closeAllConnections(); srv.close(); } };
}

test('requests time out with a clear message instead of hanging', async () => {
  const { fetchWithTimeout } = await import('../js/data/net.js');
  globalThis.__FALL_LINE_TIMEOUT_SCALE = 0.02;
  const s = await testServer('hang');
  try {
    const t0 = Date.now();
    await assert.rejects(fetchWithTimeout(s.url), (err) => err.name === 'TimeoutError' && /didn't respond within/.test(err.message));
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    s.close();
    delete globalThis.__FALL_LINE_TIMEOUT_SCALE;
  }
});

test('Overpass: a silent or failing server hands over to the next mirror', async () => {
  const { overpass } = await import('../js/data/overpass.js');
  globalThis.__FALL_LINE_TIMEOUT_SCALE = 0.02;
  const hang = await testServer('hang');
  const fail = await testServer('fail');
  const busy = await testServer({ remark: 'runtime error: Query timed out in "query" at line 3', elements: [] });
  const ok = await testServer({ elements: [{ type: 'way', id: 1 }] });
  try {
    assert.deepEqual((await overpass('q', { endpoints: [hang.url, ok.url] })).elements, [{ type: 'way', id: 1 }]);
    assert.deepEqual((await overpass('q', { endpoints: [fail.url, busy.url, ok.url] })).elements, [{ type: 'way', id: 1 }]);
    await assert.rejects(overpass('q', { endpoints: [hang.url, fail.url] }), /Overpass\) failed: .*(didn't respond|500)/);
    const ctl = new AbortController();
    const p = overpass('q', { endpoints: [hang.url], signal: ctl.signal });
    ctl.abort();
    await assert.rejects(p, (err) => err.name === 'AbortError');
  } finally {
    [hang, fail, busy, ok].forEach((s) => s.close());
    delete globalThis.__FALL_LINE_TIMEOUT_SCALE;
  }
});

test('build-data turns OpenSkiMap downloads into an index and per-area files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fls-data-'));
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic-area.json'), 'utf8'));
  writeOpenSkiMapFixture(path.join(tmp, 'src'), fixture);
  // Tiny read chunks: features must be reassembled across chunk boundaries.
  execFileSync('node', [path.join(ROOT, 'scripts/build-data.mjs'), '--source-dir', path.join(tmp, 'src'), '--out', path.join(tmp, 'out'), '--wikipedia', 'none'], {
    env: { ...process.env, BUILD_DATA_CHUNK: '97' },
    stdio: 'ignore',
  });
  const meta = JSON.parse(fs.readFileSync(path.join(tmp, 'out/index.json'), 'utf8'));
  const at = Object.fromEntries(meta.fields.map((f, i) => [f, i]));
  const ids = meta.areas.map((a) => a[at.id]);
  assert.deepEqual(ids.sort(), ['synthetic-test-area', 'zurs'], 'nordic-only and unnamed areas are left out');
  const peak = meta.areas.find((a) => a[at.id] === 'synthetic-test-area');
  assert.equal(peak[at.region], 'Vermont');
  assert.equal(peak[at.maxElevation], 1094);
  const area = JSON.parse(fs.readFileSync(path.join(tmp, 'out/areas/synthetic-test-area.json'), 'utf8'));
  assert.equal(area.runs.length, fixture.features.runs.length);
  assert.equal(area.lifts.length, fixture.features.lifts.length, 'magic carpets and abandoned lifts are dropped');
  assert.ok(area.runs.every((r) => r.c.every((p) => p.length === 2)), 'elevation stripped');
  const zurs = JSON.parse(fs.readFileSync(path.join(tmp, 'out/areas/zurs.json'), 'utf8'));
  assert.deepEqual(zurs.runs.map((r) => r.n), ['Madloch'], 'line runs preferred over area outlines');
  assert.ok(fs.existsSync(path.join(tmp, 'out/LICENSE.txt')));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('build-data retries a 524 and a cut-off download, and gives up on a 404', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fls-dl-'));
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic-area.json'), 'utf8'));
  writeOpenSkiMapFixture(path.join(tmp, 'src'), fixture);
  const hits = {};
  const srv = http.createServer((req, res) => {
    const name = path.basename(req.url);
    const n = (hits[name] = (hits[name] || 0) + 1);
    const file = path.join(tmp, 'src', name);
    if (req.url.startsWith('/missing/') || !fs.existsSync(file)) return res.writeHead(404).end();
    const body = fs.readFileSync(file);
    if (name === 'ski_areas.geojson' && n === 1) return res.writeHead(524).end();
    if (name === 'runs.geojson' && n === 1) {
      // Promise the whole file, send half, then drop the connection.
      res.writeHead(200, { 'Content-Length': body.length });
      res.write(body.subarray(0, body.length >> 1));
      return setTimeout(() => res.destroy(), 20);
    }
    res.writeHead(200, { 'Content-Length': body.length }).end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const run = (url, extra = []) =>
    promisify(execFile)('node', [path.join(ROOT, 'scripts/build-data.mjs'), '--source-base-url', url, '--download-dir', path.join(tmp, 'dl'), '--out', path.join(tmp, 'out'), '--wikipedia', 'none', ...extra], {
      env: { ...process.env, BUILD_DATA_RETRY_WAITS: '0,0' },
    });
  try {
    const { stdout } = await run(base);
    assert.match(stdout, /failed after .*524.*retrying/);
    assert.match(stdout, /runs\.geojson \(attempt 2\)/);
    assert.deepEqual(hits, { 'ski_areas.geojson': 2, 'runs.geojson': 2, 'lifts.geojson': 1 });
    const meta = JSON.parse(fs.readFileSync(path.join(tmp, 'out/index.json'), 'utf8'));
    assert.equal(meta.areas.length, 2);
    for (const k of Object.keys(hits)) delete hits[k];
    await assert.rejects(run(`${base}/missing`, ['--source', 'openskimap']), (err) => /404 Not Found/.test(err.stderr));
    assert.equal(hits['ski_areas.geojson'], 1, 'a 404 is not retried');
  } finally {
    srv.closeAllConnections();
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

/** Serves files from dir under /files/; anything else answers 502. */
async function fileServer(dir) {
  const srv = http.createServer((req, res) => {
    const file = path.join(dir, path.basename(req.url));
    if (!req.url.startsWith('/files/') || !fs.existsSync(file)) return res.writeHead(502).end();
    const body = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Length': body.length }).end(body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => (srv.closeAllConnections(), srv.close()) };
}

const readIndex = (dir) => {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  const at = Object.fromEntries(meta.fields.map((f, i) => [f, i]));
  return { meta, at, byName: Object.fromEntries(meta.areas.map((a) => [a[at.name], a])) };
};

test('build-data falls back to the OpenSnowMap OSM extract when OpenSkiMap is down', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fls-osm-'));
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic-area.json'), 'utf8'));
  writeOsmPistesFixture(path.join(tmp, 'src'), fixture);
  const s = await fileServer(path.join(tmp, 'src'));
  try {
    const { stdout } = await promisify(execFile)(
      'node',
      [
        path.join(ROOT, 'scripts/build-data.mjs'),
        '--source-base-url', `${s.base}/openskimap`,
        '--opensnowmap-url', `${s.base}/files/planet_pistes.osm.gz`,
        '--admin-url', `${s.base}/files/admin1.geojson`,
        '--download-dir', path.join(tmp, 'dl'),
        '--out', path.join(tmp, 'out'),
        '--wikipedia', 'none',
      ],
      { env: { ...process.env, BUILD_DATA_RETRY_WAITS: '0' } }
    );
    assert.match(stdout, /OpenSkiMap data unavailable \(502.*using OpenSnowMap/);
    const { meta, at, byName } = readIndex(path.join(tmp, 'out'));
    assert.equal(meta.sourceName, 'OpenSnowMap');
    assert.deepEqual(Object.keys(byName).sort(), ['Duplicate Peak', 'Niseko Grand Hirafu', 'Split Mountain', 'Test Peak', 'Zürs am Arlberg'], 'unnamed outlines are left out, same-named outline joins its site, Latin names preferred');
    const peak = byName['Test Peak'];
    assert.deepEqual([peak[at.region], peak[at.country], peak[at.cc], peak[at.convention]], ['Vermont', 'United States of America', 'US', 'north_america']);
    assert.equal(peak[at.runs], fixture.features.runs.length, 'route-only runs included, nordic left out');
    assert.equal(peak[at.lifts], fixture.features.lifts.length, 'magic carpets and abandoned lifts left out');
    const zurs = byName['Zürs am Arlberg'];
    assert.deepEqual([zurs[at.cc], zurs[at.convention], zurs[at.website]], ['AT', 'europe', 'https://example.at']);
    const area = (a) => JSON.parse(fs.readFileSync(path.join(tmp, 'out/areas', `${a[at.id]}.json`), 'utf8'));
    const runs = area(peak).runs;
    const named = Object.fromEntries(runs.map((r) => [r.n, r.d]));
    assert.equal(named["Bear's Den & Glades"], fixture.features.runs[2].difficulty, 'XML entities decoded');
    assert.equal(named[fixture.features.runs[0].name], fixture.features.runs[0].difficulty, 'name and difficulty from a route relation');
    assert.equal(named[fixture.features.runs[3].name], fixture.features.runs[3].difficulty, 'difficulty filled in from a route relation');
    assert.deepEqual(area(zurs).runs.map((r) => r.n), ['Madloch']);
    assert.deepEqual(area(zurs).lifts.map((l) => l.n), ['Seekopf']);
    assert.deepEqual(area(byName['Split Mountain']).runs.map((r) => r.n), ['Split Run'], 'multipolygon outline assembled from two ways');
    assert.deepEqual(area(byName['Duplicate Peak']).runs.map((r) => r.n).sort(), ['Dup One', 'Dup Two']);
    assert.deepEqual(area(byName['Niseko Grand Hirafu']).runs.map((r) => r.n), ['Jumbo']);
    assert.match(fs.readFileSync(path.join(tmp, 'out/LICENSE.txt'), 'utf8'), /opensnowmap\.org/);
  } finally {
    s.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('OpenSnowMap reader handles uncompressed XML read in tiny chunks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fls-osm-'));
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic-area.json'), 'utf8'));
  writeOsmPistesFixture(path.join(tmp, 'src'), fixture, { gzip: false });
  const s = await fileServer(path.join(tmp, 'src'));
  try {
    await promisify(execFile)(
      'node',
      [path.join(ROOT, 'scripts/build-data.mjs'), '--source', 'opensnowmap', '--opensnowmap-url', `${s.base}/files/planet_pistes.osm`, '--admin-url', 'none', '--download-dir', path.join(tmp, 'dl'), '--out', path.join(tmp, 'out'), '--wikipedia', 'none'],
      { env: { ...process.env, BUILD_DATA_CHUNK: '61' } }
    );
    const { at, byName } = readIndex(path.join(tmp, 'out'));
    assert.equal(byName['Test Peak'][at.runs], fixture.features.runs.length);
    assert.equal(byName['Test Peak'][at.cc], '', 'no places without the admin file');
    assert.equal(Object.keys(byName).length, 5);
  } finally {
    s.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('crop keeps runs and lifts mostly inside the loop', async () => {
  const { cropFeatures, insideShare, cropKey } = await import('../js/data/crop.js');
  // Loop around x in [0, 1] (lon), y in [0, 1] (lat), near the equator.
  const ring = [[0, 0], [0.01, 0], [0.01, 0.01], [0, 0.01]];
  const inside = { name: 'In', coords: [[0.002, 0.002], [0.008, 0.008]] };
  const outside = { name: 'Neighbour', coords: [[0.02, 0.02], [0.03, 0.03]] };
  const mostlyIn = { name: 'Edge', coords: [[0.004, 0.005], [0.012, 0.005]] }; // 75% inside
  const mostlyOut = { name: 'Edge out', coords: [[0.008, 0.005], [0.016, 0.005]] }; // 25% inside
  const lift = { name: 'Long lift', type: 'chair_lift', coords: [[0.001, 0.001], [0.0115, 0.0015]] }; // straight, 2 points, ~86% in
  assert.ok(Math.abs(insideShare(inside.coords, ring) - 1) < 1e-9);
  assert.equal(insideShare(outside.coords, ring), 0);
  assert.ok(Math.abs(insideShare(mostlyIn.coords, ring) - 0.75) < 0.05);
  const kept = cropFeatures({ runs: [inside, outside, mostlyIn, mostlyOut], lifts: [lift], source: 'x' }, ring);
  assert.deepEqual(kept.runs.map((r) => r.name), ['In', 'Edge']);
  assert.deepEqual(kept.lifts.map((l) => l.name), ['Long lift'], 'long straight lifts are sampled along their length');
  assert.equal(kept.source, 'x');
  const all = { runs: [inside], lifts: [] };
  assert.equal(cropFeatures(all, null), all, 'no loop keeps everything');
  assert.equal(cropKey({ name: 'Sugarbush', center: [-72.9049, 44.1359] }), 'Sugarbush|-72.90,44.14');
});

test('cropped stats come from the kept trails, not the ski area totals', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic-area.json'), 'utf8'));
  const model = buildModel(fixture.features);
  const dem = { sample: (x, y) => 1000 + y * 0.1 };
  const area = { ...fixture.area, center: [-70, 40], statistics: { minElevation: 1, maxElevation: 9999 } };
  const full = computeStats(area, model, dem);
  assert.equal(full.summit, 9999);
  assert.deepEqual(full.centerLonLat, [-70, 40]);
  const cropped = computeStats(area, model, dem, { cropped: true });
  assert.ok(cropped.summit < 9999 && cropped.base > 1, 'summit and base from the terrain under the kept trails');
  assert.deepEqual(cropped.centerLonLat, model.center);
});

test('Wikipedia infobox values parse as published', async () => {
  const { parseHeight, parseTrails, parseLifts, parseInfobox } = await import('../scripts/data/wikipedia.mjs');
  // Real infobox values (Killington, Jackson Hole, Whistler, Sugarbush, Thredbo, …).
  const heights = [
    ['{{nowrap|{{convert|4241|ft|abbr=on}} {{NAVD88}}<ref>{{cite web|x=1}}</ref>}}', [4241, 'ft']],
    ["{{spaces|2}}''continuous''<br>{{spaces|2}}{{convert|4139|ft|abbr=on}}", [4139, 'ft']],
    ['{{Plainlist|\n* Whistler: {{convert|2,182|m|ft}}\n* Blackcomb: {{convert|2284|m}}}}', [2284, 'm']],
    ['4,083 ft (1,244 m)', [4083, 'ft']],
    ['{{cvt|1,200|ft}}', [1200, 'ft']],
    ['{{convert|2000|-|3000|m}}', [2000, 'm']],
    ['?? m', null],
    ['2750', null],
  ];
  for (const [v, want] of heights) assert.deepEqual(parseHeight(v), want, v);
  assert.deepEqual(parseHeight('{{Plainlist|\n* Whistler: {{convert|675|m}}\n* Blackcomb: {{convert|653|m}}}}', 'min'), [653, 'm']);
  const trails = [
    ['111', 111], ['155 <br />[[File:x.svg|13px]] – 28% beginner', 155], ['>50', 50], ['{{ubl|300 total<ref>{{cite web|url=x}}</ref>}}', 300],
    ['ca. 356 (760 km){{bulleted list|145 blue (275 km)|181 red}}', 356], ['[https://tamarackidaho.com/mountain-info 50]<br />– 17% novice', 50],
    ['Over 100 trails', 100], ['20% beginner, 50% intermediate', null], ['', null],
  ];
  for (const [v, want] of trails) assert.equal(parseTrails(v)?.n ?? null, want, v);
  assert.equal(parseTrails('>50').plus, true);
  assert.equal(parseTrails('111').plus, false);
  const lifts = [
    ['16 [[chairlift|chairs]]: 5 high-speed quads, 6 fixed grip quads, 1 triple, 1 double, 3 surface lifts', 16],
    ['19 lifts', 19], ['https://liftblog.com/killington-vt/', null], ['69', 69], ['5 total; 1 triple [[chairlift]], 4 [[surface lifts]]', 5],
    ['1 [[Aerial tramway|tram]] - (100)<br>2 [[Gondola lift|gondolas]] - (8)<br>10 [[chairlift]]s<br>- 5 high-speed quads<br>- 4 fixed-grip quads<br> 2 magic carpet<br>1 rope tow', 16],
    ['{{ubl|214 total|3 cable cars|10 [[Gondola lift|gondolas]]|76 [[chair lift]]s}}', 214],
    ['4 chairs, 4 t-bars, 2 gondolas, 2 rope tows', 12], ['5 [[chairlift|chairs]], 2 [[surface lift]]s', 7],
    ['7 [[chairlift]]s<br />- 3 hi-speed quad<br />- 2 fixed quad', 7], ['2 [[Chairlift]]s<br /> 1[[T-bar lift]]s<br />4 [[Ski tow]]s', 7],
  ];
  for (const [v, want] of lifts) assert.equal(parseLifts(v), want, v);
  const sugarbush = parseInfobox(`{{Infobox ski area
| name           = Sugarbush Resort
| coordinates    = {{coord|44.135098|-72.885962}}
| top_elevation  = {{convert|4083|ft|m}}
| base_elevation = {{convert|1483|ft|m}}
| vertical       = {{convert|2600|ft|m}}
| skiable_area   = {{convert|484|acre|km2|abbr=on}}
| number_trails  = 111
| lift_system    = 16 [[chairlift|chairs]]: 5 high-speed quads, 6 fixed grip quads, 1 triple, 1 double, 3 surface lifts
}}
'''Sugarbush Resort''' is a ski resort…`);
  assert.deepEqual(sugarbush, { name: 'Sugarbush Resort', top: [4083, 'ft'], base: [1483, 'ft'], vertical: [2600, 'ft'], trails: 111, lifts: 16 });
  // Unitless top/base take the vertical's unit when the numbers agree (Eaglecrest).
  assert.deepEqual(parseInfobox('{{Infobox ski area\n| vertical = {{cvt|1620|ft}}\n| top_elevation = 2750\n| base_elevation = 1130\n}}'), { name: null, top: [2750, 'ft'], base: [1130, 'ft'], vertical: [1620, 'ft'] });
  assert.equal(parseInfobox('{{Infobox mountain|name=X}}'), null);
});

test('Wikipedia articles match ski areas by Wikidata ID, or by name nearby', async () => {
  const { matchArticles, nameScore } = await import('../scripts/data/wikipedia.mjs');
  const art = (title, lat, lon, wikidata = null) => ({ title, lat, lon, wikidata, stats: { name: title, trails: 1 } });
  const articles = [art('Sugarbush Resort', 44.137, -72.907, 'Q7634969'), art('Mad River Glen', 44.202, -72.917), art('Snowmass (ski area)', 39.21, -106.95), art('Mount Snow', 42.959, -72.922, 'Q617699')];
  const areas = new Map([
    ['a', { name: 'Sugarbush Resort', lat: 44.12, lon: -72.9, wikidata: null }],
    ['b', { name: 'Mad River Glen', lat: 44.2, lon: -72.92, wikidata: null }],
    ['c', { name: 'Aspen Snowmass', lat: 39.2, lon: -106.95 }],
    ['d', { name: 'Mount Snow', lat: 42.96, lon: -72.92, wikidata: 'Q123853037' }], // OSM's tag points elsewhere: the name still matches
    ['e', { name: 'Sugarbush Resort', lat: 40.0, lon: -80.0 }], // same name, far away
    ['f', { name: 'Glen Ellen', lat: 44.19, lon: -72.91 }], // nearby, different name
    ['g', { name: 'Lincoln Peak', lat: 44.12, lon: -72.92, wikidata: 'Q7634969' }], // OSM tag names Sugarbush
  ]);
  const m = matchArticles(areas, articles);
  assert.equal(m.get('a').title, 'Sugarbush Resort');
  assert.equal(m.get('b').title, 'Mad River Glen', 'neighbouring resorts each get their own article');
  assert.equal(m.get('c').title, 'Snowmass (ski area)');
  assert.equal(m.get('d').title, 'Mount Snow');
  assert.equal(m.get('g').title, 'Sugarbush Resort');
  assert.ok(!m.has('e') && !m.has('f'));
  assert.deepEqual(nameScore('Killington Resort', 'Killington Ski Resort'), [1, 1]);
});

/** A tiny stand-in for the Wikipedia API: embeddedin + page batches, or `fail` (503). */
async function wikipediaMock(pages, { fail = false } = {}) {
  const srv = http.createServer((req, res) => {
    if (fail) return res.writeHead(503, { 'Retry-After': '0' }).end('down');
    const q = new URL(req.url, 'http://x').searchParams;
    if (q.get('list') === 'embeddedin') return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ query: { embeddedin: pages.map((p, i) => ({ pageid: i + 1 })) } }));
    const out = q.get('pageids').split('|').map(Number).map((id) => {
      const p = pages[id - 1];
      return { pageid: id, title: p.title, revisions: [{ slots: { main: { content: p.text } } }], coordinates: [{ lat: p.lat, lon: p.lon, primary: true }], pageprops: { wikibase_item: p.wikidata } };
    });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ query: { pages: out } }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/w/api.php`, close: () => (srv.closeAllConnections(), srv.close()) };
}

test('build-data adds published stats from Wikipedia, and reuses the last copy when it is down', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fls-wiki-'));
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic-area.json'), 'utf8'));
  writeOpenSkiMapFixture(path.join(tmp, 'src'), fixture);
  const [lon, lat] = fixture.area.center;
  const wiki = await wikipediaMock([
    { title: 'Test Peak Resort', lat: lat + 0.01, lon, wikidata: 'Q1', text: '{{Infobox ski area\n| top_elevation = {{convert|3600|ft|m}}\n| base_elevation = {{convert|1900|ft|m}}\n| number_trails = 86\n| lift_system = 19 lifts\n}}' },
    { title: 'Elsewhere', lat: 10, lon: 10, wikidata: 'Q2', text: '{{Infobox ski area\n| number_trails = 5\n}}' },
  ]);
  const down = await wikipediaMock([], { fail: true });
  const build = (out, api, extra = []) =>
    promisify(execFile)('node', [path.join(ROOT, 'scripts/build-data.mjs'), '--source-dir', path.join(tmp, 'src'), '--out', path.join(tmp, out), '--wikipedia', api, ...extra], {
      env: { ...process.env, WIKIPEDIA_PAUSE_MS: '0', WIKIPEDIA_RETRY_WAIT_MS: '0', WIKIPEDIA_TRIES: '2' },
    });
  const area = (out) => JSON.parse(fs.readFileSync(path.join(tmp, out, 'areas', `${fixture.area.id}.json`), 'utf8'));
  try {
    const first = await build('out1', wiki.url);
    assert.match(first.stdout, /published stats: 1 of 2 ski areas/);
    assert.deepEqual(area('out1').published, { source: 'Wikipedia', title: 'Test Peak Resort', top: [3600, 'ft'], base: [1900, 'ft'], trails: 86, lifts: 19 });
    assert.ok(fs.existsSync(path.join(tmp, 'out1', 'wikipedia.json')));
    assert.match(fs.readFileSync(path.join(tmp, 'out1', 'LICENSE.txt'), 'utf8'), /Wikipedia/);
    const second = await build('out2', down.url, ['--previous', path.join(tmp, 'out1')]);
    assert.match(second.stdout, /Wikipedia unavailable .* reusing 2 articles from the previous build/);
    assert.deepEqual(area('out2').published, area('out1').published);
    const third = await build('out3', down.url);
    assert.match(third.stdout, /continuing without published stats/);
    assert.equal(area('out3').published, undefined);
  } finally {
    wiki.close();
    down.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('published figures replace map estimates and print exactly', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/synthetic-area.json'), 'utf8'));
  const model = buildModel(fixture.features);
  const dem = { sample: (x, y) => 1000 + y * 0.1 };
  const published = { source: 'Wikipedia', title: 'Sugarbush Resort', top: [4083, 'ft'], base: [1483, 'ft'], trails: 111, trailsPlus: true };
  const area = { ...fixture.area, center: model.center, statistics: null, published };
  const st = computeStats(area, model, dem);
  assert.deepEqual(st.exact, { summit: [4083, 'ft'], base: [1483, 'ft'], vertical: [2600, 'ft'] }, 'vertical from top and base when not published');
  assert.equal(st.trailCount, 111);
  assert.equal(st.liftCount, model.lifts.length, 'lifts from the map when not published');
  assert.deepEqual(st.published.fields, ['summit', 'base', 'vertical', 'trails']);
  assert.equal(st.published.url, 'https://en.wikipedia.org/wiki/Sugarbush_Resort');
  assert.ok(st.measured.trailCount < 111);
  const off = computeStats(area, model, dem, { usePublished: false });
  assert.equal(off.published, null);
  assert.equal(off.trailCount, st.measured.trailCount);

  const settings = { texts: { title: 'X' }, stats: { summit: true, base: true, vertical: true, trails: true }, overrides: {}, units: 'ft', convention: 'north_america' };
  const values = (c) => Object.fromEntries(c.stats.map((x) => [x.id, `${x.value} ${x.unit}`.trim()]));
  assert.deepEqual(values(buildContent(st, settings)), { summit: '4,083 FT', base: '1,483 FT', vertical: '2,600 FT', trails: '111+' });
  assert.deepEqual(values(buildContent(st, { ...settings, units: 'm' })), { summit: '1,244 M', base: '452 M', vertical: '792 M', trails: '111+' });
  // Typed numbers print as typed (no rounding to 10 ft), and vertical follows them.
  assert.deepEqual(values(buildContent(st, { ...settings, overrides: { summit: '4,085', trails: '112' } })), { summit: '4,085 FT', base: '1,483 FT', vertical: '2,602 FT', trails: '112' });
  assert.equal(values(buildContent(off, { ...settings, overrides: { summit: '3613' } })).summit, '3,613 FT');
});

test('bundled search ranks name matches, ignores accents and finds places', async () => {
  const { rankAreas } = await import('../js/data/local.js');
  const mk = (name, region, runCount) => ({ name, key: name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, ''), placeKey: region.toLowerCase(), runCount });
  const index = [
    mk('Snow King Mountain', 'wyoming united states', 15),
    mk('Jackson Hole Mountain Resort', 'wyoming united states', 130),
    mk('Zurs am Arlberg', 'vorarlberg austria', 40),
    mk('Hole in the Wall', 'colorado united states', 3),
  ];
  assert.equal(rankAreas(index, 'jackson hole')[0].name, 'Jackson Hole Mountain Resort');
  assert.equal(rankAreas(index, 'Zürs')[0].name, 'Zurs am Arlberg');
  assert.deepEqual(rankAreas(index, 'wyoming').map((a) => a.name), ['Jackson Hole Mountain Resort', 'Snow King Mountain']);
  assert.deepEqual(rankAreas(index, 'zzz'), []);
});
