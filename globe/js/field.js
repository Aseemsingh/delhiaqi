// Data fields and the per-tile renderer.
//
// GlobalField  – a roughly equal-area "reduced" lat/lon grid covering the whole
//                planet (from the prebuilt snapshot or fetched live).
// DetailStore  – regular lat/lon chunks fetched live for the area in view, at
//                0.1°–1.6° spacing depending on zoom.
// renderTile() – turns both into a coloured 256×256 web-mercator raster tile,
//                using bicubic (Catmull-Rom) interpolation of the values (not
//                of the colours), so category boundaries stay crisp.

import { API_VARIABLES, wrapLon } from './grid.js';
import { lutFor } from './scales.js';

const HOUR = 3600;

// Catmull-Rom spline through p0..p3, evaluated between p1 and p2.
function cubic(p0, p1, p2, p3, t) {
  return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
}
// Cubic when all four are valid, otherwise linear/nearest so gaps don't spread.
function safeCubic(p0, p1, p2, p3, t) {
  if (p1 !== p1 || p2 !== p2) {
    if (p1 === p1 && t < 0.5) return p1;
    if (p2 === p2 && t >= 0.5) return p2;
    return NaN;
  }
  if (p0 !== p0) p0 = 2 * p1 - p2;
  if (p3 !== p3) p3 = 2 * p2 - p1;
  const v = cubic(p0, p1, p2, p3, t);
  // keep the spline from overshooting below zero / above the local range
  const lo = Math.min(p1, p2);
  const hi = Math.max(p1, p2);
  const span = (hi - lo) * 0.5;
  return Math.max(Math.max(0, lo - span), Math.min(hi + span, v));
}

export class GlobalField {
  /**
   * @param grid {lat0, dlat, rows:number[]}
   * @param time {start, step, count}
   */
  constructor(grid, time, info = {}) {
    this.lat0 = grid.lat0;
    this.dlat = grid.dlat;
    this.rows = grid.rows;
    this.R = grid.rows.length;
    this.offsets = new Int32Array(this.R + 1);
    for (let r = 0; r < this.R; r++) this.offsets[r + 1] = this.offsets[r] + this.rows[r];
    this.P = this.offsets[this.R];
    this.start = time.start;
    this.count = time.count;
    this.info = info;
    this.vars = new Map(); // key -> Float32Array(count * P), NaN = missing
  }

  get end() {
    return this.start + (this.count - 1) * HOUR;
  }

  timeIndex(t) {
    const i = Math.round((t - this.start) / HOUR);
    return i >= 0 && i < this.count ? i : -1;
  }

  has(key) {
    return this.vars.has(key);
  }

  /** Value along one grid row at a longitude (cubic, periodic). */
  rowValue(arr, base, r, lon) {
    const n = this.rows[r];
    const off = base + this.offsets[r];
    const x = ((lon + 180) / 360) * n;
    let i = Math.floor(x);
    const f = x - i;
    i = ((i % n) + n) % n;
    const im = (i - 1 + n) % n;
    const i1 = (i + 1) % n;
    const i2 = (i + 2) % n;
    return safeCubic(arr[off + im], arr[off + i], arr[off + i1], arr[off + i2], f);
  }

  /** Fractional row coordinate for a latitude, clamped to the grid. */
  rowCoord(lat) {
    return Math.max(0, Math.min(this.R - 1, (lat - this.lat0) / this.dlat));
  }

  sample(key, t, lon, lat) {
    const arr = this.vars.get(key);
    const ti = this.timeIndex(t);
    if (!arr || ti < 0) return NaN;
    const base = ti * this.P;
    const y = this.rowCoord(lat);
    const r = Math.min(this.R - 2, Math.floor(y));
    const f = y - r;
    const rv = (k) => this.rowValue(arr, base, Math.max(0, Math.min(this.R - 1, r + k)), lon);
    return safeCubic(rv(-1), rv(0), rv(1), rv(2), f);
  }
}

/** Decode a packed Uint16 snapshot variable into a Float32Array (NaN = no data). */
export function unpackVariable(buffer, scale, nodata) {
  const u16 = new Uint16Array(buffer);
  const out = new Float32Array(u16.length);
  const inv = 1 / scale;
  for (let i = 0; i < u16.length; i++) out[i] = u16[i] === nodata ? NaN : u16[i] * inv;
  return out;
}

/** Build a GlobalField from Open-Meteo responses for gridPoints(grid). */
export function fieldFromApi(grid, locations, info) {
  const t0 = locations[0].hourly.time;
  const field = new GlobalField(grid, { start: t0[0], count: t0.length }, info);
  const P = field.P;
  const T = t0.length;
  for (const v of API_VARIABLES) {
    const out = new Float32Array(T * P).fill(NaN);
    locations.forEach((loc, p) => {
      const arr = loc.hourly[v];
      if (!arr) return;
      const shift = Math.round((loc.hourly.time[0] - field.start) / HOUR);
      for (let t = 0; t < arr.length; t++) {
        const tt = t + shift;
        if (tt < 0 || tt >= T) continue;
        const x = arr[t];
        if (x !== null && x !== undefined) out[tt * P + p] = x;
      }
    });
    field.vars.set(v, out);
  }
  // Trim the trailing hours that the model run doesn't cover.
  const ref = field.vars.get('us_aqi');
  let last = T - 1;
  while (last > 0) {
    let have = 0;
    for (let p = 0; p < P; p++) if (ref[last * P + p] === ref[last * P + p]) have++;
    if (have > P * 0.9) break;
    last--;
  }
  field.count = last + 1;
  return field;
}

// ---------------------------------------------------------------------------
// Live detail chunks

export const LEVELS = [0.1, 0.2, 0.4, 0.8, 1.6]; // degrees between samples
export const CELLS = 6; // cells per chunk side → 7×7 = 49 points per chunk
const NPT = CELLS + 1;

/**
 * Detail level for a view spanning lonSpan × latSpan degrees, or -1 when the
 * global grid is already as dense. Chosen so a view needs roughly `maxPoints`
 * samples: the free API allows ~600 location-calls per minute per user.
 */
export function levelForView(lonSpan, latSpan, maxPoints = 340) {
  const target = Math.sqrt((Math.max(0.01, lonSpan) * Math.max(0.01, latSpan)) / maxPoints);
  if (!(target <= 2.4)) return -1;
  for (let L = 0; L < LEVELS.length; L++) if (LEVELS[L] >= target * 0.8) return L;
  return LEVELS.length - 1;
}

const lonCount = (L) => Math.round(360 / LEVELS[L]);
/** Wrap a global longitude index into [-N/2, N/2). */
function wrapIndex(gi, L) {
  const N = lonCount(L);
  const h = N / 2;
  return ((((gi + h) % N) + N) % N) - h;
}

export class DetailStore {
  constructor(maxChunks = 110) {
    this.chunks = new Map(); // "L/ci/cj" -> chunk
    this.levelCount = new Int32Array(LEVELS.length);
    this.maxChunks = maxChunks;
  }

  static key(L, ci, cj) {
    return `${L}/${ci}/${cj}`;
  }

  /** Canonical chunk containing the sample point nearest to lon/lat at level L. */
  static chunkAt(L, lon, lat) {
    const s = LEVELS[L];
    const gi = wrapIndex(Math.floor(lon / s), L);
    const gj = Math.floor(lat / s);
    return { ci: Math.floor(gi / CELLS), cj: Math.floor(gj / CELLS) };
  }

  /** Sample-point coordinates of a chunk, row-major (j = lat, i = lon). */
  static chunkPoints(L, ci, cj) {
    const s = LEVELS[L];
    const lats = [];
    const lons = [];
    for (let j = 0; j < NPT; j++) {
      for (let i = 0; i < NPT; i++) {
        lats.push(Math.round((cj * CELLS + j) * s * 1e4) / 1e4);
        lons.push(Math.round(wrapLon((ci * CELLS + i) * s) * 1e4) / 1e4);
      }
    }
    return { lats, lons };
  }

  has(L, ci, cj) {
    return this.chunks.has(DetailStore.key(L, ci, cj));
  }

  add(L, ci, cj, locations) {
    const time = locations[0].hourly.time;
    const T = time.length;
    const vars = {};
    for (const v of API_VARIABLES) {
      const out = new Float32Array(T * NPT * NPT).fill(NaN);
      locations.forEach((loc, p) => {
        const arr = loc.hourly[v];
        if (!arr) return;
        for (let t = 0; t < T && t < arr.length; t++) {
          const x = arr[t];
          if (x !== null && x !== undefined) out[t * NPT * NPT + p] = x;
        }
      });
      vars[v] = out;
    }
    const key = DetailStore.key(L, ci, cj);
    if (!this.chunks.has(key)) this.levelCount[L]++;
    this.chunks.set(key, { L, ci, cj, start: time[0], T, vars, fetchedAt: Date.now() });
    this.evict();
  }

  evict() {
    while (this.chunks.size > this.maxChunks) {
      const oldest = this.chunks.keys().next().value; // Map keeps insertion order
      this.levelCount[this.chunks.get(oldest).L]--;
      this.chunks.delete(oldest);
    }
  }

  /** Mark a chunk as recently used (moves it to the end of the LRU order). */
  touch(key) {
    const c = this.chunks.get(key);
    if (c) {
      this.chunks.delete(key);
      this.chunks.set(key, c);
    }
  }

  clear() {
    this.chunks.clear();
    this.levelCount.fill(0);
  }

  /** Drop chunks fetched before a given time (e.g. after a new model run). */
  dropOlderThan(ms) {
    for (const [k, c] of this.chunks) {
      if (c.fetchedAt < ms) {
        this.levelCount[c.L]--;
        this.chunks.delete(k);
      }
    }
  }

  /** Value of one sample point (global indices), NaN if not loaded. */
  point(L, gi, gj, key, t) {
    gi = wrapIndex(gi, L);
    const ci = Math.floor(gi / CELLS);
    const cj = Math.floor(gj / CELLS);
    const i0 = gi - ci * CELLS;
    const j0 = gj - cj * CELLS;
    let c = this.chunks.get(DetailStore.key(L, ci, cj));
    let i = i0;
    let j = j0;
    // Points on a chunk's west/south edge are also the east/north edge of the
    // neighbouring chunk, so fall back to that one if it is loaded.
    if (!c) {
      const alts = [];
      if (i0 === 0) alts.push([ci - 1, cj, CELLS, j0]);
      if (j0 === 0) alts.push([ci, cj - 1, i0, CELLS]);
      if (i0 === 0 && j0 === 0) alts.push([ci - 1, cj - 1, CELLS, CELLS]);
      for (const [a, b, ii, jj] of alts) {
        c = this.chunks.get(DetailStore.key(L, a, b));
        if (c) {
          i = ii;
          j = jj;
          break;
        }
      }
    }
    if (!c) return NaN;
    const ti = Math.round((t - c.start) / HOUR);
    if (ti < 0 || ti >= c.T) return NaN;
    return c.vars[key][ti * NPT * NPT + j * NPT + i];
  }

  /**
   * Copy the sample points covering a lon/lat box (plus a 2-point margin) into
   * a dense local array for fast interpolation. Returns null if nothing is loaded.
   */
  localGrid(L, west, south, east, north, key, t) {
    if (this.levelCount[L] === 0) return null;
    const s = LEVELS[L];
    const gi0 = Math.floor(west / s) - 1;
    const gi1 = Math.ceil(east / s) + 2;
    const gj0 = Math.floor(south / s) - 1;
    const gj1 = Math.ceil(north / s) + 2;
    const w = gi1 - gi0 + 1;
    const h = gj1 - gj0 + 1;
    if (w * h > 40000) return null;
    const data = new Float32Array(w * h);
    let any = false;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        const v = this.point(L, gi0 + i, gj0 + j, key, t);
        data[j * w + i] = v;
        if (v === v) any = true;
      }
    }
    return any ? { L, s, gi0, gj0, w, h, data } : null;
  }

  sample(key, t, lon, lat, minLevel = 0) {
    for (let L = minLevel; L < LEVELS.length; L++) {
      if (this.levelCount[L] === 0) continue;
      const g = this.localGrid(L, lon, lat, lon, lat, key, t);
      if (!g) continue;
      const v = sampleLocal(g, lon, lat);
      if (v === v) return { value: v, level: L };
    }
    return null;
  }
}

function sampleLocal(g, lon, lat) {
  const x = lon / g.s - g.gi0;
  const y = lat / g.s - g.gj0;
  const i = Math.floor(x);
  const j = Math.floor(y);
  if (i < 1 || j < 1 || i + 2 >= g.w || j + 2 >= g.h) return NaN;
  const fx = x - i;
  const fy = y - j;
  const d = g.data;
  const w = g.w;
  const row = (jj) => {
    const o = jj * w + i;
    return safeCubic(d[o - 1], d[o], d[o + 1], d[o + 2], fx);
  };
  return safeCubic(row(j - 1), row(j), row(j + 1), row(j + 2), fy);
}

// ---------------------------------------------------------------------------
// Tile rendering

const TILE = 256;

function tileLon(x, z) {
  return (x / Math.pow(2, z)) * 360 - 180;
}
function tileLat(y, z) {
  const n = Math.PI - (2 * Math.PI * y) / Math.pow(2, z);
  return (180 / Math.PI) * Math.atan(Math.sinh(n));
}

/**
 * Render one raster tile. Returns {imageData, usedDetail}.
 * @param state {global: GlobalField|null, detail: DetailStore, key, t}
 */
export function renderTile(z, x, y, state, size = TILE) {
  const { global, detail, key, t } = state;
  const lut = lutFor(key);
  const img = new ImageData(size, size);
  const px = img.data;

  // longitude of each pixel column, latitude of each pixel row (pixel centres)
  const lons = new Float64Array(size);
  for (let i = 0; i < size; i++) lons[i] = tileLon(x + (i + 0.5) / size, z);
  const lats = new Float64Array(size);
  for (let j = 0; j < size; j++) lats[j] = tileLat(y + (j + 0.5) / size, z);
  const west = tileLon(x, z);
  const east = tileLon(x + 1, z);
  const north = tileLat(y, z);
  const south = tileLat(y + 1, z);

  // Detail grids, finest first, wherever live detail has been loaded.
  const grids = [];
  if (z >= 4) {
    for (let L = 0; L < LEVELS.length; L++) {
      const g = detail.localGrid(L, west, south, east, north, key, t);
      if (g) grids.push(g);
    }
  }

  // Global field: pre-interpolate along longitude for every row this tile needs.
  let gArr = null;
  let gBase = 0;
  let rowCache = null;
  if (global && global.has(key)) {
    const ti = global.timeIndex(t);
    if (ti >= 0) {
      gArr = global.vars.get(key);
      gBase = ti * global.P;
      rowCache = new Map();
    }
  }
  const globalRow = (r) => {
    r = Math.max(0, Math.min(global.R - 1, r));
    let row = rowCache.get(r);
    if (!row) {
      row = new Float32Array(size);
      for (let i = 0; i < size; i++) row[i] = global.rowValue(gArr, gBase, r, lons[i]);
      rowCache.set(r, row);
    }
    return row;
  };

  let usedDetail = false;
  for (let j = 0; j < size; j++) {
    const lat = lats[j];
    let r0 = null;
    let r1;
    let r2;
    let r3;
    let fy = 0;
    if (gArr) {
      const yy = global.rowCoord(lat);
      const r = Math.min(global.R - 2, Math.floor(yy));
      fy = yy - r;
      r0 = globalRow(r - 1);
      r1 = globalRow(r);
      r2 = globalRow(r + 1);
      r3 = globalRow(r + 2);
    }
    for (let i = 0; i < size; i++) {
      let v = NaN;
      for (let g = 0; g < grids.length && v !== v; g++) v = sampleLocal(grids[g], lons[i], lat);
      if (v === v) usedDetail = true;
      else if (r0) v = safeCubic(r0[i], r1[i], r2[i], r3[i], fy);
      const o = (j * size + i) * 4;
      if (v !== v) {
        px[o + 3] = 0;
        continue;
      }
      let li = (v * lut.k) | 0;
      if (li < 0) li = 0;
      else if (li >= lut.size) li = lut.size - 1;
      const lo = li * 4;
      px[o] = lut.rgba[lo];
      px[o + 1] = lut.rgba[lo + 1];
      px[o + 2] = lut.rgba[lo + 2];
      px[o + 3] = lut.rgba[lo + 3];
    }
  }
  return { imageData: img, usedDetail };
}
