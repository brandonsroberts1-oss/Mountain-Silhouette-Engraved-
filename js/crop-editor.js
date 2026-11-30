// Crop editor: a north-up plan of every run and lift of the loaded ski area.
// The user draws a loop around the trails to keep; runs and lifts mostly
// outside it are greyed out here and left off the design once applied.

import { makeProjection, bboxOfCoords } from './data/geo.js';
import { cropFeatures } from './data/crop.js';
import { groupTrails } from './data/model.js';
import { difficultyClass } from './format.js';

const NS = 'http://www.w3.org/2000/svg';
const W = 1000;
const H = 700;
const PAD = 36;
const COLORS = { easy: '#2f9e44', intermediate: '#1c6dd0', advanced: '#1b1f24', expert: '#1b1f24', other: '#7a8591' };

const el = (name, attrs = {}) => {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
};

/** Trails as the design counts them (grouped by name), from lon/lat runs. */
function trailCount(runs) {
  const k = runs.length ? Math.cos((runs[0].coords[0][1] * Math.PI) / 180) : 1;
  const len = (c) => c.slice(1).reduce((a, p, i) => a + Math.hypot((p[0] - c[i][0]) * k, p[1] - c[i][1]) * 111320, 0);
  return groupTrails(runs.map((r) => ({ name: r.name, difficulty: r.difficulty, lengthM: len(r.coords) }))).length;
}

/**
 * Wire the editor's elements: { root, map, summary, clear, cancel, apply }.
 * open(features, ring, onApply) shows it; onApply(ring | null) gets the result.
 */
export function createCropEditor(els) {
  let state = null; // { features, proj, scale, pending, onApply, paths }

  const toSvg = ([lon, lat]) => {
    const [x, y] = state.proj.toLocal([lon, lat]);
    return [W / 2 + x * state.scale, H / 2 - y * state.scale];
  };
  const toLonLat = ([sx, sy]) => state.proj.toLonLat([(sx - W / 2) / state.scale, -(sy - H / 2) / state.scale]);
  const pathD = (pts) => pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('');

  function draw() {
    const { features } = state;
    els.map.replaceChildren();
    els.map.setAttribute('viewBox', `0 0 ${W} ${H}`);
    const all = [...features.runs, ...features.lifts].map((f) => f.coords);
    const b = bboxOfCoords(all);
    state.proj = makeProjection((b.minLon + b.maxLon) / 2, (b.minLat + b.maxLat) / 2);
    const [x0, y0] = state.proj.toLocal([b.minLon, b.minLat]);
    const [x1, y1] = state.proj.toLocal([b.maxLon, b.maxLat]);
    state.scale = Math.min((W - 2 * PAD) / Math.max(x1 - x0, 1), (H - 2 * PAD) / Math.max(y1 - y0, 1));

    const runs = el('g', { class: 'crop-runs' });
    const lifts = el('g', { class: 'crop-lifts' });
    state.paths = [];
    for (const [kind, list, group] of [['run', features.runs, runs], ['lift', features.lifts, lifts]]) {
      for (const f of list) {
        const p = el('path', {
          d: pathD(f.coords.map(toSvg)),
          class: `crop-${kind}`,
          stroke: kind === 'run' ? COLORS[difficultyClass(f.difficulty)] : '#6b7480',
        });
        if (f.name) p.append(Object.assign(el('title'), { textContent: f.name }));
        group.append(p);
        state.paths.push([f, p]);
      }
    }
    state.lasso = el('path', { class: 'crop-lasso' });
    const north = el('g', { class: 'crop-north', transform: `translate(${W - 26} 34)` });
    north.append(el('path', { d: 'M0 -16 L7 6 L0 1 L-7 6 Z' }), Object.assign(el('text', { y: 22, 'text-anchor': 'middle' }), { textContent: 'N' }));
    els.map.append(runs, lifts, state.lasso, north);
    show();
  }

  /** Grey out what the pending loop leaves out and update the summary. */
  function show() {
    const { features, pending } = state;
    const kept = cropFeatures(features, pending);
    const keep = new Set([...kept.runs, ...kept.lifts]);
    for (const [f, p] of state.paths) p.classList.toggle('out', !keep.has(f));
    state.lasso.setAttribute('d', pending ? `${pathD(pending.map(toSvg))}Z` : '');
    const total = trailCount(features.runs);
    if (!pending) {
      els.summary.textContent = `All ${total} trails and ${features.lifts.length} lifts. Draw a loop around the ones to keep.`;
    } else if (!kept.runs.length) {
      els.summary.textContent = 'No trails inside the loop. Draw around the trails you want on the design.';
    } else {
      els.summary.textContent = `Keeping ${trailCount(kept.runs)} of ${total} trails and ${kept.lifts.length} of ${features.lifts.length} lifts.`;
    }
    els.apply.disabled = !!pending && !kept.runs.length;
    els.clear.disabled = !pending;
  }

  // Drawing: press, drag around the trails, release. The loop closes itself.
  let drawing = null;
  const point = (e) => {
    const m = els.map.getScreenCTM().inverse();
    const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(m);
    return [p.x, p.y];
  };
  els.map.addEventListener('pointerdown', (e) => {
    if (!state || e.button !== 0) return;
    e.preventDefault();
    els.map.setPointerCapture(e.pointerId);
    drawing = [point(e)];
    state.lasso.setAttribute('d', '');
  });
  els.map.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = point(e);
    const last = drawing[drawing.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 4) return;
    drawing.push(p);
    state.lasso.setAttribute('d', pathD(drawing));
  });
  const finish = () => {
    if (!drawing) return;
    const pts = drawing;
    drawing = null;
    // Shoelace area in svg units: ignore clicks and accidental scribbles.
    let area = 0;
    for (let i = 0; i < pts.length; i++) {
      const [ax, ay] = pts[i];
      const [bx, by] = pts[(i + 1) % pts.length];
      area += ax * by - bx * ay;
    }
    if (pts.length >= 3 && Math.abs(area) / 2 > 600) {
      state.pending = pts.map(toLonLat).map(([lon, lat]) => [Math.round(lon * 1e6) / 1e6, Math.round(lat * 1e6) / 1e6]);
    }
    show();
  };
  els.map.addEventListener('pointerup', finish);
  els.map.addEventListener('pointercancel', finish);

  const close = () => {
    els.root.classList.add('hidden');
    document.removeEventListener('keydown', onKey);
    state = null;
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  els.clear.addEventListener('click', () => {
    state.pending = null;
    show();
  });
  els.cancel.addEventListener('click', close);
  els.apply.addEventListener('click', () => {
    const { pending, onApply } = state;
    close();
    onApply(pending);
  });

  return {
    open(features, ring, onApply) {
      state = { features, pending: ring || null, onApply };
      els.root.classList.remove('hidden');
      draw();
      document.addEventListener('keydown', onKey);
      els.root.scrollIntoView({ block: 'nearest' });
    },
    close,
    get isOpen() {
      return !!state;
    },
  };
}
