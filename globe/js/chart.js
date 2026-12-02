// Hourly forecast chart for one location (plain SVG, no library).

import { VARIABLES, categoryIndex, categoryColor, formatValue } from './scales.js';

const NS = 'http://www.w3.org/2000/svg';
const el = (name, attrs = {}, parent) => {
  const e = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
};

function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

const fmtWeekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const fmtDay = { format: (d) => `${fmtWeekday.format(d)} ${d.getDate()}` };
const fmtHour = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });

/**
 * @param host     container element (position: relative)
 * @param series   {times: unix s[], values: number[]}
 * @param key      variable key
 * @param now      unix s
 * @param selected unix s (map time)
 * @param onPick   (t) => void, called on click
 */
export function renderForecastChart(host, { times, values, key, now, selected, onPick }) {
  host.replaceChildren();
  const spec = VARIABLES[key];
  const W = Math.max(260, host.clientWidth || 340);
  const H = 176;
  const m = { l: 38, r: 10, t: 12, b: 24 };
  const iw = W - m.l - m.r;
  const ih = H - m.t - m.b;

  const valid = values.map((v, i) => [times[i], v]).filter(([, v]) => Number.isFinite(v));
  if (valid.length < 2) {
    host.textContent = 'No forecast available here.';
    return;
  }
  const t0 = valid[0][0];
  const t1 = valid[valid.length - 1][0];
  const vmax0 = Math.max(...valid.map(([, v]) => v));
  let ymax;
  if (spec.kind === 'bands') ymax = niceMax(Math.max(vmax0 * 1.12, spec.bands[1] * 1.25));
  else ymax = niceMax(vmax0 * 1.12);
  const X = (t) => m.l + ((t - t0) / (t1 - t0)) * iw;
  const Y = (v) => m.t + ih - (Math.min(v, ymax) / ymax) * ih;

  const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', class: 'fc-svg' }, host);
  svg.setAttribute('aria-label', `${spec.long} hourly forecast`);
  const defs = el('defs', {}, svg);

  // Category bands behind the plot, and a vertical colour gradient for the line.
  let stroke = 'var(--ink)';
  if (spec.kind === 'bands') {
    const grad = el('linearGradient', { id: `g-${key}`, gradientUnits: 'userSpaceOnUse', x1: 0, x2: 0, y1: Y(0), y2: Y(ymax) }, defs);
    for (let i = 0; i < 6; i++) {
      const lo = spec.bands[i];
      const hi = spec.bands[i + 1];
      if (lo >= ymax) break;
      el('rect', {
        x: m.l, width: iw, y: Y(Math.min(hi, ymax)), height: Y(lo) - Y(Math.min(hi, ymax)),
        fill: categoryColor(i), opacity: 0.09,
      }, svg);
      el('stop', { offset: Math.min(1, lo / ymax), 'stop-color': categoryColor(i) }, grad);
      el('stop', { offset: Math.min(1, Math.min(hi, ymax) / ymax), 'stop-color': categoryColor(i) }, grad);
    }
    stroke = `url(#g-${key})`;
  }

  // y ticks: band boundaries for health indices, round numbers otherwise
  const ticks = spec.kind === 'bands'
    ? spec.bands.filter((b) => b <= ymax)
    : [0, 0.25, 0.5, 0.75, 1].map((f) => f * ymax);
  let lastY = Infinity;
  for (const v of ticks) {
    const showLabel = lastY - Y(v) >= 11;
    if (showLabel) lastY = Y(v);
    el('line', { x1: m.l, x2: m.l + iw, y1: Y(v), y2: Y(v), class: 'fc-grid' }, svg);
    if (!showLabel) continue;
    const tx = el('text', { x: m.l - 6, y: Y(v) + 3.5, class: 'fc-tick', 'text-anchor': 'end' }, svg);
    tx.textContent = formatValue(key, v);
  }

  // past shading and day separators (local midnight)
  if (now > t0) {
    el('rect', { x: m.l, y: m.t, width: Math.min(iw, X(Math.min(now, t1)) - m.l), height: ih, class: 'fc-past' }, svg);
  }
  const d = new Date(t0 * 1000);
  d.setHours(24, 0, 0, 0);
  for (let t = d.getTime() / 1000; t < t1; t += 86400) {
    el('line', { x1: X(t), x2: X(t), y1: m.t, y2: m.t + ih, class: 'fc-day' }, svg);
    if (X(t + 43200) < m.l + iw - 10) {
      const tx = el('text', { x: X(Math.min(t + 43200, t1)), y: H - 7, class: 'fc-tick', 'text-anchor': 'middle' }, svg);
      tx.textContent = fmtDay.format(new Date((t + 43200) * 1000));
    }
  }

  // area + line, broken at gaps
  const segs = [];
  let cur = [];
  values.forEach((v, i) => {
    if (Number.isFinite(v)) cur.push([X(times[i]), Y(v)]);
    else if (cur.length) segs.push(cur), (cur = []);
  });
  if (cur.length) segs.push(cur);
  for (const s of segs) {
    const line = s.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
    el('path', { d: `${line}L${s[s.length - 1][0]},${Y(0)}L${s[0][0]},${Y(0)}Z`, fill: stroke, opacity: 0.16 }, svg);
    el('path', { d: line, fill: 'none', stroke, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);
  }

  // now + selected-time markers
  if (now >= t0 && now <= t1) {
    el('line', { x1: X(now), x2: X(now), y1: m.t, y2: m.t + ih, class: 'fc-now' }, svg);
    const tx = el('text', { x: X(now) + 3, y: m.t + 9, class: 'fc-tick fc-now-label' }, svg);
    tx.textContent = 'Now';
  }
  let selLine = null;
  if (selected >= t0 && selected <= t1) {
    selLine = el('line', { x1: X(selected), x2: X(selected), y1: m.t, y2: m.t + ih, class: 'fc-sel' }, svg);
  }

  // hover layer: crosshair + tooltip
  const cross = el('line', { y1: m.t, y2: m.t + ih, class: 'fc-cross', visibility: 'hidden' }, svg);
  const dot = el('circle', { r: 4.5, class: 'fc-dot', visibility: 'hidden' }, svg);
  const tip = document.createElement('div');
  tip.className = 'fc-tip';
  tip.hidden = true;
  host.appendChild(tip);
  const hit = el('rect', { x: m.l, y: 0, width: iw, height: H, fill: 'transparent', style: 'cursor: crosshair' }, svg);

  const nearest = (evt) => {
    const r = svg.getBoundingClientRect();
    const x = ((evt.clientX - r.left) / r.width) * W;
    const t = t0 + ((x - m.l) / iw) * (t1 - t0);
    let best = -1;
    let bd = Infinity;
    times.forEach((tt, i) => {
      const dd = Math.abs(tt - t);
      if (dd < bd && Number.isFinite(values[i])) (bd = dd), (best = i);
    });
    return best;
  };
  hit.addEventListener('pointermove', (evt) => {
    const i = nearest(evt);
    if (i < 0) return;
    const x = X(times[i]);
    const y = Y(values[i]);
    cross.setAttribute('x1', x);
    cross.setAttribute('x2', x);
    cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', x);
    dot.setAttribute('cy', y);
    const ci = categoryIndex(spec, values[i]);
    dot.setAttribute('fill', ci >= 0 ? categoryColor(ci) : 'var(--ink)');
    dot.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.innerHTML = `<div class="fc-tip-t">${fmtHour.format(new Date(times[i] * 1000))}</div>`
      + `<div><b>${formatValue(key, values[i])}</b> ${spec.unit}${ci >= 0 ? ` · ${spec.names[ci]}` : ''}</div>`;
    const tw = tip.offsetWidth;
    tip.style.left = `${Math.max(0, Math.min(W - tw, (x / W) * host.clientWidth - tw / 2))}px`;
    tip.style.top = `${Math.max(0, y - 52)}px`;
  });
  hit.addEventListener('pointerleave', () => {
    cross.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  });
  hit.addEventListener('click', (evt) => {
    const i = nearest(evt);
    if (i >= 0 && onPick) onPick(times[i]);
  });

  return {
    setSelected(t) {
      if (!selLine) selLine = el('line', { y1: m.t, y2: m.t + ih, class: 'fc-sel' }, svg);
      const inside = t >= t0 && t <= t1;
      selLine.setAttribute('visibility', inside ? 'visible' : 'hidden');
      if (inside) {
        selLine.setAttribute('x1', X(t));
        selLine.setAttribute('x2', X(t));
      }
    },
  };
}

/** Daily maxima strip (one chip per local day). */
export function dailySummary(times, values, key) {
  const spec = VARIABLES[key];
  const days = new Map();
  times.forEach((t, i) => {
    const v = values[i];
    if (!Number.isFinite(v)) return;
    const d = new Date(t * 1000);
    const k = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const cur = days.get(k);
    if (!cur) days.set(k, { t, max: v, n: 1 });
    else {
      cur.max = Math.max(cur.max, v);
      cur.n++;
    }
  });
  return [...days.values()]
    .filter((d) => d.n >= 6)
    .map((d) => ({
      label: fmtDay.format(new Date(d.t * 1000)),
      max: d.max,
      text: formatValue(key, d.max),
      cat: categoryIndex(spec, d.max),
    }));
}
