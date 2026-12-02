#!/usr/bin/env node
// Builds the global air-quality snapshot that the globe loads first.
//
// It samples the Open-Meteo air-quality API (Copernicus CAMS global model) on a
// roughly equal-area grid and writes, into OUT_DIR (default: globe/data):
//   meta.json          grid layout, time axis and file index
//   <variable>.bin     Uint16 little-endian, layout [hour][point], value*scale,
//                      65535 = no data
//
// Usage:   node scripts/build-snapshot.mjs [--step 3] [--out globe/data]
// Requires Node 18+ (global fetch). No dependencies.
//
// The free API allows 600 location-calls per minute and 5,000 per hour. The
// default 3-degree grid is ~4,600 points, so a run takes ~9 minutes; the
// script reads the X-RateLimit-* headers and waits when the budget runs out.

import { mkdir, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  API_VARIABLES, PACK_SCALE, PACK_NODATA, makeReducedGrid, gridPoints, buildUrl,
} from '../globe/js/grid.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
    return acc;
  }, []),
);
const STEP = Number(args.step || process.env.AQ_GRID_STEP || 3);
const OUT_DIR = path.resolve(args.out || path.join(here, '..', 'globe', 'data'));
const BATCH = Number(args.batch || 150);
const PAST_DAYS = 1;
const FORECAST_DAYS = 6;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchBatch(lats, lons, attempt = 0) {
  const url = buildUrl(lats, lons, { pastDays: PAST_DAYS, forecastDays: FORECAST_DAYS, domains: 'cams_global' });
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': 'air-quality-globe-snapshot/1.0' } });
  } catch (err) {
    if (attempt >= 5) throw err;
    console.warn(`network error (${err.message}); retrying`);
    await sleep(5000 * (attempt + 1));
    return fetchBatch(lats, lons, attempt + 1);
  }
  const remaining = Number(res.headers.get('x-ratelimit-remaining'));
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  if (res.status === 429 || res.status >= 500) {
    if (attempt >= 8) throw new Error(`API ${res.status}: ${await res.text()}`);
    const body = await res.text();
    const waitS = Number.isFinite(reset) && reset > 0 ? Math.max(5, reset - Date.now() / 1000 + 2) : 65;
    console.warn(`API ${res.status} (${body.slice(0, 120)}); waiting ${waitS.toFixed(0)} s`);
    await sleep(waitS * 1000);
    return fetchBatch(lats, lons, attempt + 1);
  }
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  const json = await res.json();
  return { data: Array.isArray(json) ? json : [json], remaining, reset };
}

async function main() {
  const grid = makeReducedGrid(STEP);
  const { lats, lons } = gridPoints(grid);
  const P = lats.length;
  console.log(`grid ${STEP}°: ${grid.rows.length} rows, ${P} points`);

  let times = null;
  let T = 0;
  const packed = {};
  let budget = { remaining: Infinity, reset: 0 };

  for (let start = 0; start < P; start += BATCH) {
    const end = Math.min(P, start + BATCH);
    const cost = end - start;
    if (budget.remaining < cost + 5 && budget.reset * 1000 > Date.now()) {
      const waitMs = budget.reset * 1000 - Date.now() + 2000;
      console.log(`rate budget low (${budget.remaining}); waiting ${(waitMs / 1000).toFixed(0)} s`);
      await sleep(waitMs);
    }
    const { data, remaining, reset } = await fetchBatch(lats.slice(start, end), lons.slice(start, end));
    budget = { remaining: Number.isFinite(remaining) ? remaining : Infinity, reset };
    if (data.length !== cost) throw new Error(`expected ${cost} locations, got ${data.length}`);

    data.forEach((loc, i) => {
      const h = loc.hourly;
      if (!times) {
        times = h.time;
        T = times.length;
        for (const v of API_VARIABLES) packed[v] = new Uint16Array(T * P).fill(PACK_NODATA);
      }
      if (h.time[0] !== times[0] || h.time.length !== T) throw new Error('inconsistent time axis between locations');
      const p = start + i;
      for (const v of API_VARIABLES) {
        const arr = h[v];
        if (!arr) continue;
        const scale = PACK_SCALE[v];
        const out = packed[v];
        for (let t = 0; t < T; t++) {
          const x = arr[t];
          if (x === null || x === undefined || !Number.isFinite(x)) continue;
          out[t * P + p] = Math.min(PACK_NODATA - 1, Math.max(0, Math.round(x * scale)));
        }
      }
    });
    process.stdout.write(`\r${end}/${P} points (budget ${budget.remaining})   `);
  }
  process.stdout.write('\n');

  // Trim trailing hours where (almost) every point is missing: the model run
  // ends ~4.5 days ahead, but we ask for 6 days to be sure to get all of it.
  let lastT = T - 1;
  const ref = packed.us_aqi;
  while (lastT > 0) {
    let have = 0;
    for (let p = 0; p < P; p++) if (ref[lastT * P + p] !== PACK_NODATA) have++;
    if (have > P * 0.9) break;
    lastT--;
  }
  const keepT = lastT + 1;

  await mkdir(OUT_DIR, { recursive: true });
  const files = {};
  for (const v of API_VARIABLES) {
    const file = `${v}.bin`;
    const buf = Buffer.from(packed[v].buffer, 0, keepT * P * 2);
    await writeFile(path.join(OUT_DIR, `${file}.tmp`), buf);
    await rename(path.join(OUT_DIR, `${file}.tmp`), path.join(OUT_DIR, file));
    files[v] = { file, scale: PACK_SCALE[v] };
  }
  const meta = {
    version: 1,
    generatedAt: new Date().toISOString(),
    source: 'Open-Meteo Air Quality API — Copernicus Atmosphere Monitoring Service (CAMS) global forecast',
    grid: { ...grid, lon0: -180, points: P },
    time: { start: times[0], step: 3600, count: keepT },
    nodata: PACK_NODATA,
    layout: 'uint16le[hour][point]',
    variables: files,
  };
  await writeFile(path.join(OUT_DIR, 'meta.json'), JSON.stringify(meta));
  console.log(`wrote ${OUT_DIR} — ${keepT} hours from ${new Date(times[0] * 1000).toISOString()}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
