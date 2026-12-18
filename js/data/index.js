// Data facade: search + load a ski area with graceful fallbacks.

import { searchSkiAreas, getSkiArea, fetchAreaFeatures, areaBbox } from './openskimap.js';
import { searchLocal, fetchLocalArea, bundledInfo } from './local.js';
import { polygonRings, bboxAround } from './geo.js';
import { fetchOverpassFeatures, nominatimSearch } from './overpass.js';
import { buildModel, attachElevation, computeStats } from './model.js';
import { loadDem } from './dem.js';
import { cropFeatures } from './crop.js';

export async function search(query, { signal } = {}) {
  // Bundled data first: same-origin, so it works on any network.
  const local = await searchLocal(query, { signal });
  if (local && local.length) return { results: local, source: `bundled ${bundledInfo().sourceName} data` };

  let primaryError = null;
  try {
    const results = await searchSkiAreas(query, { signal });
    if (results.length) return { results, source: 'OpenSkiMap' };
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    primaryError = err;
  }
  try {
    const results = await nominatimSearch(query, { signal });
    return { results, source: 'OpenStreetMap Nominatim', warning: primaryError ? `OpenSkiMap unavailable (${primaryError.message})` : null };
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw primaryError || err;
  }
}

/**
 * Load everything needed to draw an area.
 * onProgress(message) is called as steps complete. cropFor(area), if given,
 * returns a saved crop ring for the loaded area (or null).
 */
export async function loadArea(area, { signal, onProgress = () => {}, cropFor = () => null, usePublished = true } = {}) {
  if (area.source === 'openskimap' && area.partial) {
    try {
      area = { ...(await getSkiArea(area.id, { signal })), partial: false };
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }
  }

  // Trail sources, most reliable first. Each has its own deadline, so a slow
  // server moves on to the next source instead of hanging.
  const sources = [];
  sources.push(['Bundled data', 'Loading trails…', async () => {
    const local = await fetchLocalArea(area, { signal });
    if (!local) return { runs: [], lifts: [], missing: true };
    area = local.area;
    return local;
  }]);
  if (area.source === 'openskimap') {
    sources.push(['OpenSkiMap', 'Fetching trails from OpenSkiMap…', () => fetchAreaFeatures(area, { signal })]);
  }
  sources.push(['OpenStreetMap', 'Fetching trails from OpenStreetMap (Overpass)…', () => {
    // Without a ski-area polygon there's no membership filter, so stay close to the point.
    const bbox = polygonRings(area.geometry).length ? areaBbox(area) : bboxAround(area.center, 3500);
    return fetchOverpassFeatures(area, bbox, { signal });
  }]);

  let features = null;
  const notes = [];
  for (const [name, message, load] of sources) {
    onProgress(message);
    try {
      const f = await load();
      if (f.runs.length) {
        features = f;
        break;
      }
      if (!f.missing) notes.push(`${name}: no downhill runs found`);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      notes.push(`${name}: ${err.message}`);
    }
  }
  if (!features) {
    throw new Error(`no trail data could be loaded (${notes.join(' · ')})`);
  }

  const built = await buildArea(area, features, { crop: cropFor(area), usePublished, signal, onProgress });
  return { area, features, notes, ...built };
}

/**
 * Model, terrain and stats for an area's runs and lifts, keeping only those
 * inside `crop` (a lon/lat ring) when given. A crop that keeps no runs is
 * ignored (returned crop: null).
 */
export async function buildArea(area, features, { crop = null, usePublished = true, signal, onProgress = () => {} } = {}) {
  let model = null;
  if (crop) {
    const kept = cropFeatures(features, crop);
    model = kept.runs.length ? buildModel(kept) : null;
    if (!model || !model.runs.length) {
      model = null;
      crop = null;
    }
  }
  model = model || buildModel(features);
  onProgress('Loading terrain…');
  const dem = await loadDem(model.proj, model.radius * Math.SQRT2 * 1.03, { signal });
  attachElevation(model, dem);
  const stats = computeStats(area, model, dem, { cropped: !!crop, usePublished });
  return { model, dem, stats, crop };
}
