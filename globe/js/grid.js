// Shared grid definitions, used by the browser app and by scripts/build-snapshot.mjs.
// No DOM or browser APIs in this file.

// Variables requested from the Open-Meteo air-quality API (CAMS). Up to ten
// hourly variables cost one API call per location, so all ten are fetched together.
export const API_VARIABLES = [
  'us_aqi',
  'european_aqi',
  'pm2_5',
  'pm10',
  'nitrogen_dioxide',
  'ozone',
  'sulphur_dioxide',
  'carbon_monoxide',
  'dust',
  'aerosol_optical_depth',
];

// Fixed-point scale used when packing a variable into Uint16 (value * scale).
export const PACK_SCALE = {
  us_aqi: 1,
  european_aqi: 1,
  pm2_5: 10,
  pm10: 10,
  nitrogen_dioxide: 10,
  ozone: 10,
  sulphur_dioxide: 10,
  carbon_monoxide: 1,
  dust: 1,
  aerosol_optical_depth: 1000,
};
export const PACK_NODATA = 65535;

export const API_BASE = 'https://air-quality-api.open-meteo.com/v1/air-quality';

/**
 * A "reduced" latitude/longitude grid: rows every `step` degrees of latitude,
 * and each row holds round(360/step * cos(lat)) evenly spaced points, so the
 * points are roughly equal-area (no wasted samples near the poles).
 * Row r is at lat0 + r*step; point k of a row is at lon -180 + k*360/n.
 */
export function makeReducedGrid(step, latMax = 84, minPerRow = 8) {
  const rows = [];
  const lat0 = -latMax;
  const count = Math.round((2 * latMax) / step) + 1;
  for (let r = 0; r < count; r++) {
    const lat = lat0 + r * step;
    const n = Math.max(minPerRow, Math.round((360 / step) * Math.cos((lat * Math.PI) / 180)));
    rows.push(n);
  }
  return { lat0, dlat: step, rows };
}

/** Expand a reduced grid into flat lists of point coordinates (row-major). */
export function gridPoints(grid) {
  const lats = [];
  const lons = [];
  grid.rows.forEach((n, r) => {
    const lat = grid.lat0 + r * grid.dlat;
    for (let k = 0; k < n; k++) {
      lats.push(round4(lat));
      lons.push(round4(-180 + (k * 360) / n));
    }
  });
  return { lats, lons };
}

export function round4(x) {
  return Math.round(x * 1e4) / 1e4;
}

/** Normalise a longitude into [-180, 180). */
export function wrapLon(lon) {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** Build an Open-Meteo request URL for a list of points. */
export function buildUrl(lats, lons, { pastDays = 1, forecastDays = 6, domains = 'auto', variables = API_VARIABLES, current = null } = {}) {
  const p = new URLSearchParams();
  p.set('latitude', lats.join(','));
  p.set('longitude', lons.join(','));
  p.set('hourly', variables.join(','));
  if (current) p.set('current', current.join(','));
  p.set('past_days', String(pastDays));
  p.set('forecast_days', String(forecastDays));
  p.set('timeformat', 'unixtime');
  p.set('timezone', 'GMT');
  p.set('domains', domains);
  // commas are valid in query strings; keep the URL short and readable
  return `${API_BASE}?${p.toString().replace(/%2C/g, ',')}`;
}
