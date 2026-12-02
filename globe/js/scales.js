// Variables shown on the map, their colour scales and health categories.

// One six-step category palette for every health-index variable, so "orange"
// means the same thing whichever pollutant is on screen. Colours follow the
// US EPA AQI convention, tuned slightly for a dark basemap.
const CLEAN_COLOR = '#1f6f78'; // value 0
const CAT_COLORS = ['#3fbf6c', '#e8d33f', '#f2902f', '#e23d3d', '#9a4fb5', '#7d1d3f'];

const EPA_NAMES = [
  'Good',
  'Moderate',
  'Unhealthy for sensitive groups',
  'Unhealthy',
  'Very unhealthy',
  'Hazardous',
];
const EEA_NAMES = ['Good', 'Fair', 'Moderate', 'Poor', 'Very poor', 'Extremely poor'];

export const ADVICE = [
  'Air quality is satisfactory; little or no risk.',
  'Acceptable. Unusually sensitive people should consider limiting prolonged exertion outdoors.',
  'Sensitive groups (children, older adults, people with heart or lung disease) should reduce prolonged or heavy exertion outdoors.',
  'Everyone may begin to feel effects. Sensitive groups should avoid prolonged exertion; others should reduce it.',
  'Health alert: everyone should avoid prolonged exertion outdoors; sensitive groups should stay indoors.',
  'Emergency conditions. Everyone should avoid all outdoor activity.',
];

/**
 * kind 'bands': health categories with breakpoints [b0..b6] (6 bands).
 * kind 'seq'  : single-hue sequential ramp from transparent to bright.
 */
export const VARIABLES = {
  us_aqi: {
    label: 'US AQI', long: 'US Air Quality Index (EPA)', unit: '', decimals: 0,
    kind: 'bands', bands: [0, 50, 100, 150, 200, 300, 500], names: EPA_NAMES,
  },
  european_aqi: {
    label: 'EU AQI', long: 'European Air Quality Index (EEA)', unit: '', decimals: 0,
    kind: 'bands', bands: [0, 20, 40, 60, 80, 100, 150], names: EEA_NAMES,
  },
  pm2_5: {
    label: 'PM2.5', long: 'Fine particulate matter (PM2.5)', unit: 'µg/m³', decimals: 1,
    kind: 'bands', bands: [0, 9, 35.4, 55.4, 125.4, 225.4, 325.4], names: EPA_NAMES, standard: 'US EPA 2024 PM2.5 breakpoints',
  },
  pm10: {
    label: 'PM10', long: 'Coarse particulate matter (PM10)', unit: 'µg/m³', decimals: 0,
    kind: 'bands', bands: [0, 54, 154, 254, 354, 424, 604], names: EPA_NAMES, standard: 'US EPA PM10 breakpoints',
  },
  nitrogen_dioxide: {
    label: 'NO₂', long: 'Nitrogen dioxide (NO₂)', unit: 'µg/m³', decimals: 1,
    kind: 'bands', bands: [0, 40, 90, 120, 230, 340, 500], names: EEA_NAMES, standard: 'EEA European AQI bands',
  },
  ozone: {
    label: 'O₃', long: 'Ozone (O₃)', unit: 'µg/m³', decimals: 0,
    kind: 'bands', bands: [0, 50, 100, 130, 240, 380, 500], names: EEA_NAMES, standard: 'EEA European AQI bands',
  },
  sulphur_dioxide: {
    label: 'SO₂', long: 'Sulphur dioxide (SO₂)', unit: 'µg/m³', decimals: 1,
    kind: 'bands', bands: [0, 100, 200, 350, 500, 750, 1250], names: EEA_NAMES, standard: 'EEA European AQI bands',
  },
  carbon_monoxide: {
    label: 'CO', long: 'Carbon monoxide (CO)', unit: 'µg/m³', decimals: 0,
    kind: 'seq', max: 2500, gamma: 0.6, ramp: ['#1b2238', '#3a4f8a', '#5b86c9', '#93c1ec', '#e3f2ff'],
  },
  dust: {
    label: 'Dust', long: 'Saharan & desert dust (surface)', unit: 'µg/m³', decimals: 0,
    kind: 'seq', max: 800, gamma: 0.45, ramp: ['#2a1d10', '#6b4420', '#b87a35', '#e8b866', '#fff0c8'],
  },
  aerosol_optical_depth: {
    label: 'AOD', long: 'Aerosol optical depth at 550 nm', unit: '', decimals: 2,
    kind: 'seq', max: 1.5, gamma: 0.6, ramp: ['#1d1530', '#4b2f7a', '#8a55b8', '#c99be0', '#f6e8ff'],
  },
};

export const VARIABLE_ORDER = Object.keys(VARIABLES);

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const mix = (a, b, t) => a + (b - a) * t;

/** Position in "category space": band i maps to [i, i+1). */
export function categoryPosition(spec, v) {
  const b = spec.bands;
  for (let i = 0; i < b.length - 1; i++) {
    if (v < b[i + 1]) return i + (v - b[i]) / (b[i + 1] - b[i]);
  }
  const last = b.length - 2;
  return Math.min(last + 0.999, last + (v - b[last]) / (b[last + 1] - b[last]));
}

export function categoryIndex(spec, v) {
  if (spec.kind !== 'bands' || !Number.isFinite(v)) return -1;
  return Math.min(5, Math.floor(categoryPosition(spec, v)));
}
export const categoryColor = (i) => CAT_COLORS[Math.max(0, Math.min(5, i))];

/** RGBA for a value (0-255 each). */
export function colorFor(spec, v) {
  if (!Number.isFinite(v)) return [0, 0, 0, 0];
  if (spec.kind === 'bands') {
    // Colours sit at band centres; blend smoothly between neighbours.
    const pos = categoryPosition(spec, Math.max(0, v)) - 0.5;
    if (pos < 0) {
      // lower half of "Good": deepen towards teal so clean air still shows structure
      const a = hexToRgb(CLEAN_COLOR);
      const c = hexToRgb(CAT_COLORS[0]);
      const t = pos + 0.5 < 0 ? 0 : (pos + 0.5) / 0.5;
      return [mix(a[0], c[0], t), mix(a[1], c[1], t), mix(a[2], c[2], t), 255];
    }
    const i = Math.max(0, Math.min(CAT_COLORS.length - 1, Math.floor(pos)));
    const j = Math.min(CAT_COLORS.length - 1, i + 1);
    const t = Math.max(0, Math.min(1, pos - i));
    const a = hexToRgb(CAT_COLORS[i]);
    const c = hexToRgb(CAT_COLORS[j]);
    return [mix(a[0], c[0], t), mix(a[1], c[1], t), mix(a[2], c[2], t), 255];
  }
  const x = Math.pow(Math.max(0, Math.min(1, v / spec.max)), spec.gamma);
  const stops = spec.ramp.map(hexToRgb);
  const pos = x * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(pos));
  const t = pos - i;
  const a = stops[i];
  const c = stops[i + 1];
  const alpha = Math.round(255 * Math.min(1, 0.15 + x * 1.6));
  return [mix(a[0], c[0], t), mix(a[1], c[1], t), mix(a[2], c[2], t), alpha];
}

const LUT_SIZE = 2048;
const lutCache = new Map();
/** Lookup table for fast per-pixel colouring: {rgba: Uint8ClampedArray, k} with index = min(N-1, v*k). */
export function lutFor(key) {
  if (lutCache.has(key)) return lutCache.get(key);
  const spec = VARIABLES[key];
  const vmax = spec.kind === 'bands' ? spec.bands[spec.bands.length - 1] * 1.1 : spec.max;
  const rgba = new Uint8ClampedArray(LUT_SIZE * 4);
  for (let i = 0; i < LUT_SIZE; i++) {
    const c = colorFor(spec, (i / (LUT_SIZE - 1)) * vmax);
    rgba.set(c.map(Math.round), i * 4);
  }
  const lut = { rgba, k: (LUT_SIZE - 1) / vmax, size: LUT_SIZE };
  lutCache.set(key, lut);
  return lut;
}

export function formatValue(key, v) {
  if (!Number.isFinite(v)) return '–';
  if (v === 0) return '0';
  const spec = VARIABLES[key];
  return v.toFixed(v >= 100 && spec.decimals > 0 && spec.decimals < 2 ? 0 : spec.decimals);
}

/** CSS gradient + tick labels for the legend. */
export function legendFor(key) {
  const spec = VARIABLES[key];
  if (spec.kind === 'bands') {
    return {
      kind: 'bands',
      bands: spec.names.map((name, i) => ({
        name,
        color: CAT_COLORS[i],
        from: spec.bands[i],
        to: i === 5 ? null : spec.bands[i + 1],
      })),
    };
  }
  const stops = [];
  for (let i = 0; i <= 10; i++) {
    const v = spec.max * Math.pow(i / 10, 1 / spec.gamma);
    const [r, g, b, a] = colorFor(spec, v);
    stops.push(`rgba(${r | 0},${g | 0},${b | 0},${(a / 255).toFixed(2)}) ${i * 10}%`);
  }
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((x) => ({ x, v: spec.max * Math.pow(x, 1 / spec.gamma) }));
  return { kind: 'seq', gradient: `linear-gradient(90deg, ${stops.join(',')})`, ticks };
}
