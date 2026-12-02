// Air Quality Globe — main application.
/* global maplibregl, topojson */

import { API_VARIABLES, makeReducedGrid, gridPoints } from './grid.js';
import {
  VARIABLES, VARIABLE_ORDER, ADVICE, categoryIndex, categoryColor, colorFor, formatValue, legendFor,
} from './scales.js';
import {
  GlobalField, unpackVariable, fieldFromApi, DetailStore, LEVELS, CELLS, levelForView, renderTile,
} from './field.js';
import { ApiClient, geocode } from './api.js';
import { renderForecastChart, dailySummary } from './chart.js';

const HOUR = 3600;
const $ = (id) => document.getElementById(id);
const nowHour = () => Math.floor(Date.now() / 1000 / HOUR) * HOUR;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const HOTSPOTS = [
  ['Delhi', 28.61, 77.21], ['Lahore', 31.55, 74.34], ['Beijing', 39.9, 116.4], ['Dhaka', 23.81, 90.41],
  ['Cairo', 30.04, 31.24], ['Lagos', 6.52, 3.38], ['Jakarta', -6.2, 106.85], ['Mexico City', 19.43, -99.13],
  ['Los Angeles', 34.05, -118.24], ['London', 51.51, -0.13], ['São Paulo', -23.55, -46.63], ['Sydney', -33.87, 151.21],
];

// ---------------------------------------------------------------------------
// State

const hashParams = new URLSearchParams(location.hash.slice(1));
const state = {
  key: VARIABLES[hashParams.get('v')] ? hashParams.get('v') : 'us_aqi',
  t: nowHour(),
  followNow: true, // keep the time pinned to "now" until the user scrubs
  global: null, // GlobalField
  snapshot: null, // meta.json when using the prebuilt snapshot
  detail: new DetailStore(),
  detailLevel: -1,
  wantedChunks: new Set(),
  pendingChunks: new Set(),
  version: 0,
  playing: null,
  place: null,
  chart: null,
};

const api = new ApiClient({ onStatus: () => scheduleStatus() });

// ---------------------------------------------------------------------------
// Map

maplibregl.addProtocol('aq', async (params) => {
  const m = /aq:\/\/(\d+)\/(\d+)\/(\d+)/.exec(params.url);
  const [z, x, y] = m.slice(1).map(Number);
  const { imageData } = renderTile(z, x, y, state);
  return { data: await createImageBitmap(imageData) };
});

const isSmall = matchMedia('(max-width: 760px)').matches;
const map = new maplibregl.Map({
  container: 'map',
  hash: 'map',
  center: [78, 22],
  zoom: isSmall ? 1.0 : 2.05,
  maxZoom: 11,
  attributionControl: false,
  style: {
    version: 8,
    projection: { type: 'globe' },
    sky: {
      'sky-color': '#0a1630',
      'horizon-color': '#1c3a66',
      'fog-color': '#0a1630',
      'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 0.55, 5, 0.4, 7, 0],
    },
    sources: {
      countries: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, attribution: 'Borders: <a href="https://www.naturalearthdata.com/">Natural Earth</a>' },
      aq: {
        type: 'raster',
        tiles: ['aq://{z}/{x}/{y}?v=0'],
        tileSize: 256,
        maxzoom: 10,
        attribution: 'Air quality: <a href="https://atmosphere.copernicus.eu/">Copernicus CAMS</a> via <a href="https://open-meteo.com/">Open-Meteo</a>',
      },
      labels: {
        type: 'raster',
        tiles: ['a', 'b', 'c', 'd'].map((sub) => `https://${sub}.basemaps.cartocdn.com/dark_only_labels/{z}/{x}/{y}@2x.png`),
        tileSize: 256,
        maxzoom: 18,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>',
      },
    },
    layers: [
      { id: 'ocean', type: 'background', paint: { 'background-color': '#070c18' } },
      { id: 'land', type: 'fill', source: 'countries', paint: { 'fill-color': '#151c2c' } },
      {
        id: 'aq', type: 'raster', source: 'aq',
        paint: { 'raster-opacity': 0.8, 'raster-fade-duration': 0, 'raster-resampling': 'linear' },
      },
      {
        id: 'borders', type: 'line', source: 'countries',
        paint: {
          'line-color': 'rgba(225, 233, 255, 0.32)',
          'line-width': ['interpolate', ['linear'], ['zoom'], 0, 0.4, 4, 0.8, 8, 1.4],
        },
      },
      { id: 'labels', type: 'raster', source: 'labels', paint: { 'raster-opacity': 0.92, 'raster-fade-duration': 150 } },
    ],
  },
});
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

fetch('vendor/countries-50m.json')
  .then((r) => r.json())
  .then((topo) => {
    const geo = topojson.feature(topo, topo.objects.countries);
    const set = () => map.getSource('countries').setData(geo);
    if (map.isStyleLoaded()) set();
    else map.once('load', set);
  })
  .catch(() => {});

let refreshQueued = false;
/** Re-render the air-quality tiles (new time, variable or data). */
function refreshTiles() {
  if (refreshQueued) return;
  refreshQueued = true;
  requestAnimationFrame(() => {
    refreshQueued = false;
    const src = map.getSource('aq');
    if (!src) return;
    state.version++;
    src.setTiles([`aq://{z}/{x}/{y}?v=${state.version}`]);
  });
}

// ---------------------------------------------------------------------------
// Global field: prebuilt snapshot (fast) or live fallback

async function loadGlobal() {
  try {
    const res = await fetch(`data/meta.json?ts=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      const meta = await res.json();
      const end = meta.time.start + (meta.time.count - 1) * HOUR;
      if (end > Date.now() / 1000 + 12 * HOUR) {
        const field = new GlobalField(meta.grid, meta.time, { source: 'snapshot', step: meta.grid.dlat, generatedAt: meta.generatedAt });
        state.snapshot = meta;
        await loadSnapshotVar(field, meta, state.key);
        setGlobal(field);
        return;
      }
    }
  } catch {
    /* fall through to live */
  }
  await loadLiveGlobal();
}

const varLoads = new Map();
function loadSnapshotVar(field, meta, key) {
  if (field.has(key)) return Promise.resolve();
  const id = `${meta.generatedAt}/${key}`;
  if (!varLoads.has(id)) {
    const v = meta.variables[key];
    varLoads.set(
      id,
      fetch(`data/${v.file}?g=${encodeURIComponent(meta.generatedAt)}`)
        .then((r) => {
          if (!r.ok) throw new Error(`data/${v.file}: HTTP ${r.status}`);
          return r.arrayBuffer();
        })
        .then((buf) => field.vars.set(key, unpackVariable(buf, v.scale, meta.nodata)))
        .finally(() => varLoads.delete(id)),
    );
  }
  return varLoads.get(id);
}

async function loadLiveGlobal() {
  // No snapshot available (e.g. running locally): sample the globe live,
  // coarse first so something appears within seconds, then refine.
  for (const [step, priority] of [[12, 6], [6, 1]]) {
    const grid = makeReducedGrid(step);
    const { lats, lons } = gridPoints(grid);
    const jobs = [];
    for (let i = 0; i < lats.length; i += 200) {
      jobs.push(api.request(lats.slice(i, i + 200), lons.slice(i, i + 200), { priority, domains: 'cams_global' }));
    }
    try {
      const parts = await Promise.all(jobs);
      if (parts.some((p) => !p)) return;
      setGlobal(fieldFromApi(grid, parts.flat(), { source: 'live', step }));
    } catch (err) {
      setLive('warn', 'Offline');
      showStatusError(`Could not load air-quality data: ${err.message}`);
      return;
    }
  }
}

function setGlobal(field) {
  state.global = field;
  if (state.followNow || state.t < field.start || state.t > field.end) state.t = clampTime(nowHour());
  buildTimeline();
  setTime(state.t, { keepFollow: true });
  setLive('ok', 'Live');
  refreshTiles();
  scheduleStatus();
}

function timeRange() {
  if (state.global) return [state.global.start, state.global.end];
  const n = nowHour();
  return [n - 24 * HOUR, n + 96 * HOUR];
}
function clampTime(t) {
  const [a, b] = timeRange();
  return Math.max(a, Math.min(b, t));
}

// ---------------------------------------------------------------------------
// Live high-resolution detail for the area in view

let detailTimer = null;
function scheduleDetail() {
  clearTimeout(detailTimer);
  detailTimer = setTimeout(updateDetail, 300);
}

/** Lon/lat extent of what is on screen (getBounds() is too tight on a globe). */
function viewExtent() {
  const c = map.getCenter();
  const cv = map.getCanvas();
  const w = cv.clientWidth;
  const h = cv.clientHeight;
  let west = Infinity;
  let east = -Infinity;
  let south = 90;
  let north = -90;
  for (let i = 0; i <= 6; i++) {
    for (let j = 0; j <= 6; j++) {
      const ll = map.unproject([(w * i) / 6, (h * j) / 6]);
      if (!ll || !Number.isFinite(ll.lng)) continue;
      const lon = c.lng + ((((ll.lng - c.lng) % 360) + 540) % 360) - 180;
      west = Math.min(west, lon);
      east = Math.max(east, lon);
      south = Math.min(south, ll.lat);
      north = Math.max(north, ll.lat);
    }
  }
  return { west, east, south, north };
}

function visibleChunks(L, ext) {
  const W = LEVELS[L] * CELLS;
  const w = ext.west;
  const e = ext.east;
  const s = Math.max(-80, ext.south);
  const n = Math.min(80, ext.north);
  if (!(e - w <= 120) || n <= s) return [];
  const c = map.getCenter();
  const found = new Map();
  for (let lon = w; lon < e + W / 2; lon += W / 2) {
    for (let lat = s; lat < n + W / 2; lat += W / 2) {
      const { ci, cj } = DetailStore.chunkAt(L, Math.min(lon, e), Math.min(lat, n));
      const k = DetailStore.key(L, ci, cj);
      if (found.has(k)) continue;
      const clon = (ci + 0.5) * W;
      const clat = (cj + 0.5) * W;
      let dl = Math.abs(clon - c.lng) % 360;
      if (dl > 180) dl = 360 - dl;
      found.set(k, { L, ci, cj, k, d: dl * dl + (clat - c.lat) ** 2 });
    }
  }
  return [...found.values()].sort((a, b) => a.d - b.d);
}

function updateDetail() {
  const ext = viewExtent();
  const hint = map.getZoom() < 3 ? -1 : levelForView(ext.east - ext.west, ext.north - ext.south);
  // Finest level whose not-yet-loaded chunks fit in about one minute of API budget.
  let L = -1;
  let chunks = [];
  if (hint >= 0) {
    for (let l = Math.max(0, hint - 1); l < LEVELS.length; l++) {
      const c = visibleChunks(l, ext);
      const missing = c.filter((x) => !state.detail.chunks.has(x.k)).length;
      if ((missing * (CELLS + 1) ** 2 <= 600 && c.length <= 40) || l === LEVELS.length - 1) {
        L = l;
        chunks = c;
        break;
      }
    }
  }
  state.detailLevel = L;
  if (L < 0) {
    state.wantedChunks = new Set();
    scheduleStatus();
    return;
  }
  if (!chunks.length || chunks.length > 40) {
    state.wantedChunks = new Set();
    scheduleStatus();
    return;
  }
  state.wantedChunks = new Set(chunks.map((c) => c.k));
  chunks.forEach((c) => state.detail.touch(c.k));
  const missing = chunks.filter((c) => !state.detail.has(c.L, c.ci, c.cj) && !state.pendingChunks.has(c.k));
  for (let i = 0; i < missing.length; i += 4) {
    const group = missing.slice(i, i + 4);
    const lats = [];
    const lons = [];
    for (const c of group) {
      const p = DetailStore.chunkPoints(c.L, c.ci, c.cj);
      lats.push(...p.lats);
      lons.push(...p.lons);
      state.pendingChunks.add(c.k);
    }
    const npt = (CELLS + 1) ** 2;
    api
      .request(lats, lons, { priority: 4, domains: 'auto', stillWanted: () => group.some((c) => state.wantedChunks.has(c.k)) })
      .then((locs) => {
        if (locs) group.forEach((c, gi) => state.detail.add(c.L, c.ci, c.cj, locs.slice(gi * npt, (gi + 1) * npt)));
        refreshTiles();
      })
      .catch(() => {})
      .finally(() => {
        group.forEach((c) => state.pendingChunks.delete(c.k));
        scheduleStatus();
      });
  }
  scheduleStatus();
}
map.on('moveend', scheduleDetail);

// ---------------------------------------------------------------------------
// Status line + live badge

let statusQueued = false;
function scheduleStatus() {
  if (statusQueued) return;
  statusQueued = true;
  setTimeout(() => {
    statusQueued = false;
    renderStatus();
  }, 120);
}
let statusError = null;
function showStatusError(msg) {
  statusError = msg;
  renderStatus();
}
function renderStatus() {
  const parts = [];
  const g = state.global;
  if (g) {
    if (g.info.source === 'snapshot') {
      const age = (Date.now() - Date.parse(g.info.generatedAt)) / 3.6e6;
      parts.push(`Global <b>${g.info.step}°</b> grid · updated ${age < 1 ? '<1' : Math.round(age)} h ago`);
    } else {
      parts.push(`Global <b>${g.info.step}°</b> grid (live)${g.info.step > 6 ? ' · refining…' : ''}`);
    }
  } else parts.push('Loading global forecast…');
  if (state.detailLevel >= 0 && state.wantedChunks.size) {
    let have = 0;
    for (const k of state.wantedChunks) if (state.detail.chunks.has(k)) have++;
    const total = state.wantedChunks.size;
    parts.push(have === total
      ? `Detail <b>${LEVELS[state.detailLevel]}°</b> (~${Math.round(LEVELS[state.detailLevel] * 111)} km)`
      : `Loading <b>${LEVELS[state.detailLevel]}°</b> detail ${have}/${total}`);
  } else if (state.global) parts.push('zoom in for high-resolution detail');
  const s = api.status();
  if (s.waitingUntil) parts.push(`API limit: resuming in ${Math.max(1, Math.round((s.waitingUntil - Date.now()) / 1000))} s`);
  const err = statusError || s.error;
  $('status').innerHTML = parts.join(' · ') + (err ? `<br><span class="err">${esc(err)}</span>` : '');
  if (s.waitingUntil) setTimeout(scheduleStatus, 1000);
}
function setLive(kind, text) {
  $('live-badge').className = `live ${kind}`;
  $('live-text').textContent = text;
}

// ---------------------------------------------------------------------------
// Timeline

const slider = $('slider');
const fmtTime = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const fmtWeekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const fmtDay = { format: (d) => `${fmtWeekday.format(d)} ${d.getDate()}` };

function buildTimeline() {
  const [a, b] = timeRange();
  slider.min = 0;
  slider.max = Math.round((b - a) / HOUR);
  const ticks = $('ticks');
  ticks.replaceChildren();
  const pct = (t) => ((t - a) / (b - a)) * 100;
  const d = new Date(a * 1000);
  d.setHours(24, 0, 0, 0);
  for (let t = d.getTime() / 1000; t < b; t += 86400) {
    const line = document.createElement('div');
    line.className = 'day-line';
    line.style.left = `${pct(t)}%`;
    ticks.appendChild(line);
    const mid = Math.min(t + 43200, b);
    if (pct(mid) < 97 && pct(mid) > 3) {
      const lab = document.createElement('span');
      lab.style.left = `${pct(mid)}%`;
      lab.textContent = fmtDay.format(new Date(mid * 1000));
      ticks.appendChild(lab);
    }
  }
  if (a < d.getTime() / 1000 - 43200 + 21600) {
    /* first partial day too short to label */
  } else {
    const lab = document.createElement('span');
    lab.style.left = `${pct((a + d.getTime() / 1000) / 2)}%`;
    lab.textContent = fmtDay.format(new Date(a * 1000));
    ticks.appendChild(lab);
  }
  const now = Date.now() / 1000;
  if (now > a && now < b) {
    const nm = document.createElement('div');
    nm.className = 'now-mark';
    nm.style.left = `${pct(now)}%`;
    nm.title = 'Now';
    ticks.appendChild(nm);
    slider.style.setProperty('--past', `${pct(now)}%`);
  }
}

function relLabel(t) {
  const h = Math.round((t - nowHour()) / HOUR);
  if (h === 0) return 'now';
  const abs = Math.abs(h);
  const txt = abs < 48 ? `${abs} h` : `${Math.floor(abs / 24)} d ${abs % 24} h`;
  return h > 0 ? `forecast +${txt}` : `${txt} ago`;
}

function setTime(t, { keepFollow = false } = {}) {
  state.t = clampTime(Math.round(t / HOUR) * HOUR);
  if (!keepFollow) state.followNow = state.t === nowHour();
  const [a] = timeRange();
  slider.value = Math.round((state.t - a) / HOUR);
  $('time-label').textContent = fmtTime.format(new Date(state.t * 1000));
  $('time-rel').textContent = relLabel(state.t);
  slider.setAttribute('aria-valuetext', `${fmtTime.format(new Date(state.t * 1000))}, ${relLabel(state.t)}`);
  refreshTiles();
  if (state.chart) state.chart.setSelected(state.t);
  updateHover();
}

slider.addEventListener('input', () => {
  stopPlay();
  const [a] = timeRange();
  setTime(a + Number(slider.value) * HOUR);
});
$('now-btn').addEventListener('click', () => {
  stopPlay();
  setTime(nowHour());
});

function startPlay() {
  if (state.playing) return;
  $('play').classList.add('playing');
  $('play').setAttribute('aria-label', 'Pause forecast animation');
  state.playing = setInterval(() => {
    const [a, b] = timeRange();
    const next = state.t + HOUR > b ? a : state.t + HOUR;
    setTime(next);
  }, 420);
}
function stopPlay() {
  if (!state.playing) return;
  clearInterval(state.playing);
  state.playing = null;
  $('play').classList.remove('playing');
  $('play').setAttribute('aria-label', 'Play forecast animation');
}
$('play').addEventListener('click', () => (state.playing ? stopPlay() : startPlay()));

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select')) return;
  if (e.key === ' ') {
    e.preventDefault();
    state.playing ? stopPlay() : startPlay();
  } else if (e.key === '.' || e.key === '>') {
    stopPlay();
    setTime(state.t + HOUR);
  } else if (e.key === ',' || e.key === '<') {
    stopPlay();
    setTime(state.t - HOUR);
  } else if (e.key === 'Escape') closeCard();
});

// ---------------------------------------------------------------------------
// Variable picker + legend

/** Small gradient chip showing a variable's colour scale. */
function swatch(key) {
  const spec = VARIABLES[key];
  const values = spec.kind === 'bands'
    ? spec.bands.slice(0, 6).map((lo, i) => (lo + spec.bands[i + 1]) / 2)
    : [0.15, 0.35, 0.6, 1].map((f) => spec.max * f);
  const stops = values.map((v) => {
    const [r, g, b] = colorFor(spec, v);
    return `rgb(${r | 0},${g | 0},${b | 0})`;
  });
  return `linear-gradient(90deg, ${stops.join(',')})`;
}

function buildVarButtons() {
  const host = $('var-buttons');
  for (const key of VARIABLE_ORDER) {
    const spec = VARIABLES[key];
    const b = document.createElement('button');
    b.className = 'var-btn';
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.key = key;
    b.title = spec.long;
    b.innerHTML = `<span class="sw" style="background:${swatch(key)}"></span>${esc(spec.label)}${spec.unit ? `<small>${esc(spec.unit)}</small>` : ''}`;
    b.addEventListener('click', () => setVar(key));
    host.appendChild(b);
  }
}

async function setVar(key) {
  state.key = key;
  document.querySelectorAll('.var-btn').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.key === key)));
  const hp = new URLSearchParams(location.hash.slice(1));
  hp.set('v', key);
  history.replaceState(null, '', `#${hp.toString().replace(/%2F/g, '/')}`);
  renderLegend();
  if (state.place) renderCard();
  if (state.snapshot && state.global && !state.global.has(key)) {
    $('status').innerHTML = `Loading ${esc(VARIABLES[key].label)}…`;
    try {
      await loadSnapshotVar(state.global, state.snapshot, key);
    } catch (err) {
      showStatusError(err.message);
    }
    scheduleStatus();
  }
  refreshTiles();
  updateHover();
}

function renderLegend() {
  const spec = VARIABLES[state.key];
  const lg = legendFor(state.key);
  let html = `<h2>${esc(spec.long)}<span>${esc(spec.unit || 'index')}</span></h2>`;
  if (lg.kind === 'bands') {
    html += `<div class="bar">${lg.bands.map((b) => `<div style="background:${b.color}" title="${esc(b.name)}"></div>`).join('')}</div>`;
    html += `<div class="labels">${lg.bands.map((b) => `<span>${+b.from.toFixed(1)}</span>`).join('')}</div>`;
    html += `<div class="cats">${lg.bands.map((b) => `<span><i style="background:${b.color}"></i>${esc(b.name)}</span>`).join('')}</div>`;
    if (spec.standard) html += `<p class="note">Colours follow ${esc(spec.standard)}.</p>`;
  } else {
    html += `<div class="seq-bar" style="background:${lg.gradient}"></div>`;
    html += `<div class="seq-labels">${lg.ticks.map((t) => `<span style="left:${t.x * 100}%">${formatValue(state.key, t.v)}${t.x === 1 ? '+' : ''}</span>`).join('')}</div>`;
  }
  $('legend').innerHTML = html;
}

// ---------------------------------------------------------------------------
// Sampling + hover tooltip

function sampleAt(lon, lat) {
  const d = map.getZoom() >= 3 ? state.detail.sample(state.key, state.t, lon, lat) : null;
  if (d) return { value: d.value, res: `${LEVELS[d.level]}° detail` };
  if (state.global && state.global.has(state.key)) {
    const v = state.global.sample(state.key, state.t, lon, lat);
    if (Number.isFinite(v)) return { value: v, res: `${state.global.info.step}° global grid` };
  }
  return null;
}

let hoverPos = null;
let hoverQueued = false;
function updateHover() {
  if (!hoverPos || hoverQueued) return;
  hoverQueued = true;
  requestAnimationFrame(() => {
    hoverQueued = false;
    const tip = $('hover');
    if (!hoverPos) return (tip.hidden = true);
    const s = sampleAt(hoverPos.lngLat.lng, hoverPos.lngLat.lat);
    if (!s) return (tip.hidden = true);
    const spec = VARIABLES[state.key];
    const ci = categoryIndex(spec, s.value);
    tip.innerHTML = `<b>${formatValue(state.key, s.value)}</b> ${esc(spec.unit || spec.label)}`
      + (ci >= 0 ? ` <span class="cat"><i style="background:${categoryColor(ci)}"></i>${esc(spec.names[ci])}</span>` : '')
      + `<small>${esc(spec.label)} · ${esc(s.res)} · click for forecast</small>`;
    tip.style.left = `${hoverPos.point.x}px`;
    tip.style.top = `${hoverPos.point.y}px`;
    tip.hidden = false;
  });
}
if (matchMedia('(hover: hover)').matches) {
  map.on('mousemove', (e) => {
    hoverPos = { lngLat: e.lngLat, point: { x: e.originalEvent.clientX, y: e.originalEvent.clientY } };
    updateHover();
  });
  map.getCanvas().addEventListener('mouseleave', () => {
    hoverPos = null;
    $('hover').hidden = true;
  });
  map.on('movestart', () => {
    $('hover').hidden = true;
  });
}

// ---------------------------------------------------------------------------
// Location card

const markerEl = document.createElement('div');
markerEl.style.cssText = 'width:18px;height:18px;border-radius:50%;border:3px solid #fff;box-shadow:0 0 0 2px rgba(0,0,0,.5),0 2px 8px rgba(0,0,0,.5);background:rgba(255,255,255,.15)';
const marker = new maplibregl.Marker({ element: markerEl });

map.on('click', (e) => {
  const feats = map.queryRenderedFeatures(e.point, { layers: ['land'] });
  const country = feats[0]?.properties?.name || null;
  openPlace({ lat: e.lngLat.lat, lon: e.lngLat.wrap().lng, name: null, region: country });
});

async function openPlace(place) {
  state.place = place;
  marker.setLngLat([place.lon, place.lat]).addTo(map);
  $('card').hidden = false;
  document.body.classList.add('card-open');
  renderCard();
  try {
    const [loc] = await api.request([+place.lat.toFixed(4)], [+place.lon.toFixed(4)], {
      priority: 10, domains: 'auto', current: API_VARIABLES,
    });
    if (state.place !== place) return;
    place.data = loc;
  } catch (err) {
    if (state.place !== place) return;
    place.error = err.message;
  }
  renderCard();
}

function closeCard() {
  state.place = null;
  state.chart = null;
  $('card').hidden = true;
  document.body.classList.remove('card-open');
  marker.remove();
}
$('card-close').addEventListener('click', closeCard);

const fmtCoord = (lat, lon) => `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;

function renderCard() {
  const p = state.place;
  if (!p) return;
  const body = $('card-body');
  const title = p.name || p.region || 'Selected location';
  const sub = [p.name ? p.region : null, fmtCoord(p.lat, p.lon)].filter(Boolean).join(' · ');
  let html = `<h2>${esc(title)}</h2><div class="coords">${esc(sub)}</div>`;
  if (p.error) {
    body.innerHTML = `${html}<p class="err">Could not load the forecast: ${esc(p.error)}</p>`;
    return;
  }
  if (!p.data) {
    body.innerHTML = `${html}<div class="loading">Loading forecast…</div>`;
    return;
  }
  const cur = p.data.current || {};
  const heroKey = state.key === 'european_aqi' ? 'european_aqi' : 'us_aqi';
  const heroSpec = VARIABLES[heroKey];
  const hv = cur[heroKey];
  const hci = categoryIndex(heroSpec, hv);
  html += `<div class="hero"><div class="num">${formatValue(heroKey, hv)}<small>${esc(heroSpec.label)}</small></div>`
    + `<div>${hci >= 0 ? `<div class="cat-pill"><i style="background:${categoryColor(hci)}"></i>${esc(heroSpec.names[hci])}</div>` : ''}`
    + `<div class="what">Now · ${esc(heroSpec.long)}</div></div></div>`;
  if (hci >= 0 && heroKey === 'us_aqi') html += `<p class="advice">${esc(ADVICE[hci])}</p>`;

  html += '<h3>Pollutants now<span>tap to map</span></h3><div class="pollutants">';
  for (const key of ['pm2_5', 'pm10', 'nitrogen_dioxide', 'ozone', 'sulphur_dioxide', 'carbon_monoxide', 'dust', 'aerosol_optical_depth']) {
    const spec = VARIABLES[key];
    const v = cur[key];
    const ci = categoryIndex(spec, v);
    html += `<button class="pol" type="button" data-key="${key}" aria-pressed="${key === state.key}">`
      + `<div class="n">${ci >= 0 ? `<i style="background:${categoryColor(ci)}"></i>` : ''}${esc(spec.label)}</div>`
      + `<div class="v">${formatValue(key, v)}<small>${esc(spec.unit)}</small></div>`
      + `<div class="c">${ci >= 0 ? esc(spec.names[ci]) : '&nbsp;'}</div></button>`;
  }
  html += '</div>';

  const spec = VARIABLES[state.key];
  html += `<h3>Hourly forecast · ${esc(spec.label)}<span>${esc(spec.unit)}</span></h3><div class="chart" id="chart"></div>`;
  html += '<div class="days" id="days"></div>';
  html += '<p class="foot">Modelled by the Copernicus CAMS global (~40 km) and, over Europe, CAMS European (~10 km) forecasts. These are model estimates, not station measurements. Click the chart to move the map to that hour.</p>';
  body.innerHTML = html;

  body.querySelectorAll('.pol').forEach((b) => b.addEventListener('click', () => setVar(b.dataset.key)));

  const h = p.data.hourly;
  const values = h[state.key].map((v) => (v === null ? NaN : v));
  state.chart = renderForecastChart($('chart'), {
    times: h.time, values, key: state.key, now: Date.now() / 1000, selected: state.t,
    onPick: (t) => {
      stopPlay();
      setTime(t);
    },
  });
  const upcoming = h.time.map((t, i) => [t, values[i]]).filter(([t]) => t >= nowHour() - 12 * HOUR);
  $('days').innerHTML = dailySummary(upcoming.map((x) => x[0]), upcoming.map((x) => x[1]), state.key)
    .map((d) => `<div class="day" title="Daily maximum">${esc(d.label)}<b>${d.cat >= 0 ? `<i style="background:${categoryColor(d.cat)}"></i>` : ''}${d.text}</b></div>`)
    .join('');
}

// ---------------------------------------------------------------------------
// Search

const searchInput = $('search');
const results = $('search-results');
let searchSeq = 0;
let resultItems = [];

function showHotspots() {
  results.innerHTML = `<div class="chips">${HOTSPOTS.map(([n], i) => `<button class="chip" type="button" data-i="${i}">${esc(n)}</button>`).join('')}</div>`;
  results.hidden = false;
  results.querySelectorAll('.chip').forEach((c) => c.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const [name, lat, lon] = HOTSPOTS[Number(c.dataset.i)];
    goTo({ name, lat, lon, region: null });
  }));
}

function goTo(place) {
  results.hidden = true;
  searchInput.blur();
  map.flyTo({ center: [place.lon, place.lat], zoom: Math.max(map.getZoom(), 5.2), speed: 1.4 });
  openPlace(place);
}

let searchTimer = null;
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  if (q.length < 2) return showHotspots();
  searchTimer = setTimeout(async () => {
    const seq = ++searchSeq;
    try {
      const list = await geocode(q);
      if (seq !== searchSeq) return;
      resultItems = list.map((r) => ({
        name: r.name, lat: r.latitude, lon: r.longitude,
        region: [r.admin1, r.country].filter(Boolean).join(', '),
      }));
      results.innerHTML = resultItems.length
        ? resultItems.map((r, i) => `<li role="option" data-i="${i}" aria-selected="${i === 0}"><span>${esc(r.name)}</span><small>${esc(r.region)}</small></li>`).join('')
        : '<li><small>No places found</small></li>';
      results.hidden = false;
      results.querySelectorAll('li[data-i]').forEach((li) => li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        goTo(resultItems[Number(li.dataset.i)]);
      }));
    } catch (err) {
      results.innerHTML = `<li><small class="err">${esc(err.message)}</small></li>`;
      results.hidden = false;
    }
  }, 280);
});
searchInput.addEventListener('focus', () => {
  if (searchInput.value.trim().length < 2) showHotspots();
});
searchInput.addEventListener('blur', () => setTimeout(() => (results.hidden = true), 150));
$('search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (resultItems[0] && searchInput.value.trim().length >= 2) goTo(resultItems[0]);
});
$('locate').addEventListener('click', () => {
  if (!navigator.geolocation) return;
  navigator.geolocation.getCurrentPosition(
    (pos) => goTo({ name: 'My location', lat: pos.coords.latitude, lon: pos.coords.longitude, region: null }),
    (err) => showStatusError(`Location unavailable: ${err.message}`),
    { timeout: 10000, maximumAge: 600000 },
  );
});

// ---------------------------------------------------------------------------
// Keep it live

setInterval(() => {
  buildTimeline();
  if (state.followNow && !state.playing && nowHour() !== state.t) setTime(nowHour(), { keepFollow: true });
  else setTime(state.t, { keepFollow: true });
  scheduleStatus();
}, 5 * 60 * 1000);

// Pick up a newer snapshot (rebuilt twice a day after each CAMS run).
setInterval(async () => {
  if (!state.snapshot) return;
  try {
    const meta = await fetch(`data/meta.json?ts=${Date.now()}`, { cache: 'no-store' }).then((r) => r.json());
    if (meta.generatedAt === state.snapshot.generatedAt) return;
    const field = new GlobalField(meta.grid, meta.time, { source: 'snapshot', step: meta.grid.dlat, generatedAt: meta.generatedAt });
    await loadSnapshotVar(field, meta, state.key);
    state.snapshot = meta;
    state.detail.clear();
    setGlobal(field);
    scheduleDetail();
  } catch {
    /* keep the current data */
  }
}, 30 * 60 * 1000);

// ---------------------------------------------------------------------------
// Boot

buildVarButtons();
document.querySelectorAll('.var-btn').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.key === state.key)));
renderLegend();
buildTimeline();
setTime(state.t, { keepFollow: true });
renderStatus();
map.on('load', () => {
  loadGlobal();
  scheduleDetail();
});

// handy for debugging from the console
window.aqGlobe = { map, state, api };
