// Manual crop: keep only the runs and lifts inside a loop the user draws, so a
// neighbouring resort (or another peak of the same one) stays off the design.

import { pointInRing } from './geo.js';

const M_PER_DEG = 111320;

/** Share (0–1) of a line's length that lies inside ring; both in lon/lat. */
export function insideShare(coords, ring) {
  if (coords.length < 2) return coords.length && pointInRing(coords[0], ring) ? 1 : 0;
  const k = Math.cos((coords[0][1] * Math.PI) / 180);
  let inside = 0;
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    const [x0, y0] = coords[i - 1];
    const [x1, y1] = coords[i];
    const len = Math.hypot((x1 - x0) * k, y1 - y0) * M_PER_DEG;
    // Long straight segments (lift lines) are sampled every ~50 m.
    const n = Math.max(1, Math.min(40, Math.ceil(len / 50)));
    for (let s = 0; s < n; s++) {
      const t = (s + 0.5) / n;
      if (pointInRing([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t], ring)) inside += len / n;
    }
    total += len;
  }
  return total ? inside / total : 0;
}

/** Runs and lifts with at least half their length inside ring. No ring: everything. */
export function cropFeatures(features, ring) {
  if (!ring || ring.length < 3) return features;
  const keep = (f) => insideShare(f.coords, ring) >= 0.5;
  return { ...features, runs: features.runs.filter(keep), lifts: features.lifts.filter(keep) };
}

/** Key under which a ski area's crop is remembered between visits. */
export function cropKey(area) {
  const c = area.center;
  return c ? `${area.name}|${c[0].toFixed(2)},${c[1].toFixed(2)}` : String(area.name);
}
