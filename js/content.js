// Builds the text/stat content a template prints, from computed stats and the
// user's edits.

import * as icons from './render/icons.js';
import { heightParts, formatCoords, difficultyInfo, placeLabel, withCommas } from './format.js';

export const STAT_DEFS = [
  { id: 'summit', label: 'Summit' },
  { id: 'base', label: 'Base' },
  { id: 'vertical', label: 'Vertical' },
  { id: 'trails', label: 'Trails' },
  { id: 'lifts', label: 'Lifts' },
  { id: 'difficulty', label: 'Max difficulty' },
];

export function currentSeason(date = new Date()) {
  const y = date.getFullYear();
  const start = date.getMonth() >= 6 ? y : y - 1;
  return `${start}/${String(start + 1).slice(-2)}`;
}

function parseNum(s) {
  if (s == null || String(s).trim() === '') return null;
  const n = Number(String(s).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

const toM = ([v, u]) => (u === 'ft' ? v * 0.3048 : v);

/**
 * Summit, base and vertical as { m, exact } after the user's overrides.
 * Typed numbers and published figures are exact ([value, unit]) and print as
 * given; only terrain estimates get rounded. Vertical: typed, else published
 * (unless summit or base was typed), else summit minus base, exact when both
 * are exact in the same unit.
 */
export function heights(stats, overrides = {}, units = 'ft') {
  const unit = units === 'm' ? 'm' : 'ft';
  const ex = stats?.exact || {};
  const typed = (k) => {
    const n = parseNum(overrides[k]);
    return n == null ? null : [n, unit];
  };
  const summitEx = typed('summit') || ex.summit || null;
  const baseEx = typed('base') || ex.base || null;
  const summit = summitEx ? toM(summitEx) : stats?.summit ?? null;
  const base = baseEx ? toM(baseEx) : stats?.base ?? null;
  let vertEx = typed('vertical') || (!typed('summit') && !typed('base') ? ex.vertical || null : null);
  if (!vertEx && summitEx && baseEx && summitEx[1] === baseEx[1]) vertEx = [summitEx[0] - baseEx[0], summitEx[1]];
  const vertical = vertEx ? toM(vertEx) : summit != null && base != null ? summit - base : null;
  return { summit: { m: summit, exact: summitEx }, base: { m: base, exact: baseEx }, vertical: { m: vertical, exact: vertEx } };
}

/** Display strings for the stats (no overrides): facts panel and override placeholders. */
export function statTexts(stats, units) {
  if (!stats) return {};
  const h = heights(stats, {}, units);
  const fmt = (x) => {
    const p = heightParts(x.m, x.exact, units);
    return p.unit ? `${p.value} ${p.unit.toLowerCase()}` : p.value;
  };
  return {
    summit: fmt(h.summit),
    base: fmt(h.base),
    vertical: fmt(h.vertical),
    trails: `${withCommas(stats.trailCount)}${stats.trailsPlus ? '+' : ''}`,
    lifts: withCommas(stats.liftCount),
  };
}

/** Defaults for editable fields given a loaded area. */
export function defaultTexts(area, stats) {
  return {
    title: area ? area.name : '',
    subtitle: area ? placeLabel(area.place) : '',
    personal: '',
    header: `Lift Ticket · ${currentSeason()} Season`,
    stub: 'Admit One',
  };
}

/**
 * s: settings { texts, stats (enabled map), order, overrides, units,
 *               coordStyle, coordSource, showCoords, showSerial, convention }
 */
export function buildContent(stats, s) {
  const units = s.units;
  const ov = s.overrides || {};
  const h = heights(stats, ov, units);
  const trailsTyped = parseNum(ov.trails);
  const trails = trailsTyped ?? stats?.trailCount;
  const trailsPlus = trailsTyped == null && !!stats?.trailsPlus;
  const lifts = parseNum(ov.lifts) ?? stats?.liftCount;
  const diffKey = ov.difficulty || stats?.maxDifficulty || 'advanced';
  const diff = difficultyInfo(diffKey, s.convention);
  const diffIconWidth = diff.symbol === 'double' ? 1.55 : 0.9;

  const defs = {
    summit: () => {
      const p = heightParts(h.summit.m, h.summit.exact, units);
      return { icon: icons.peak, value: p.value, unit: p.unit, label: 'Summit', inline: `${p.value} ${p.unit} summit` };
    },
    base: () => {
      const p = heightParts(h.base.m, h.base.exact, units);
      return { icon: icons.lodge, value: p.value, unit: p.unit, label: 'Base', inline: `${p.value} ${p.unit} base` };
    },
    vertical: () => {
      const p = heightParts(h.vertical.m, h.vertical.exact, units);
      return { icon: icons.vertical, value: p.value, unit: p.unit, label: 'Vertical', inline: `${p.value} ${p.unit} vertical` };
    },
    trails: () => {
      const v = trails != null ? `${withCommas(trails)}${trailsPlus ? '+' : ''}` : '—';
      return { icon: icons.tracks, value: v, unit: '', label: 'Trails', inline: `${v} trails` };
    },
    lifts: () => {
      const v = lifts != null ? withCommas(lifts) : '—';
      return { icon: icons.chairlift, value: v, unit: '', label: 'Lifts', inline: `${v} lifts` };
    },
    difficulty: () => ({
      icon: (cx, cy, sz) => icons.difficultyIcon(diff.symbol, cx, cy, sz),
      iconWidth: diffIconWidth,
      value: diff.short,
      unit: '',
      label: 'Toughest run',
      inline: diff.short,
    }),
  };

  const order = s.order || STAT_DEFS.map((d) => d.id);
  const list = order.filter((id) => s.stats[id] && defs[id]).map((id) => ({ id, ...defs[id]() }));

  let coords = '';
  let serial = '';
  const ll = stats ? (s.coordSource === 'summit' ? stats.summitLonLat : s.coordSource === 'base' ? stats.baseLonLat : stats.centerLonLat) : null;
  if (ll) {
    const c = formatCoords(ll[1], ll[0], s.coordStyle);
    coords = `${c.lat}  ·  ${c.lon}`;
    serial = `No. ${Math.round(Math.abs(ll[1]) * 100)}-${Math.round(Math.abs(ll[0]) * 100)}`;
  }

  return {
    title: s.texts.title,
    subtitle: s.texts.subtitle,
    personal: s.texts.personal,
    header: s.texts.header,
    stub: s.texts.stub,
    coords: s.showCoords ? coords : '',
    serial: s.showSerial ? serial : '',
    stats: list,
    maxDifficulty: diff,
    northAngle: null,
  };
}
