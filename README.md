The analysis refers to Air Quality Index (AQI) of New Delhi, India. 
1. Exploring the dataset by looking into easily observable patterns and stats.

## Air Quality Globe (live map + forecasts)

`globe/` is a live air-quality map on a 3D globe, with hourly forecasts for the
whole planet. It needs no build step, no API key and no server code.

- **What it shows:** US AQI, European AQI, PM2.5, PM10, NO₂, O₃, SO₂, CO, desert dust and
  aerosol optical depth, from the [Copernicus CAMS](https://atmosphere.copernicus.eu/)
  forecast served by the free [Open-Meteo Air Quality API](https://open-meteo.com/en/docs/air-quality-api).
- **Time:** the past 24 h plus a forecast about 4½ days ahead. Use the timeline slider or press play
  (space bar plays/pauses, `,` and `.` step one hour).
- **Resolution:** a 3° global grid (~4,600 points) loads first. When you zoom in, the
  area in view is fetched live at 1.6° down to 0.1°. Over Europe, the 0.1° data comes from
  the ~10 km CAMS European model. Values are interpolated smoothly (bicubic) before colouring.
- **Any place:** click the map or search a city to see current pollutant levels, the
  health category, an hourly forecast chart and daily maxima.

### Run it locally

```bash
node scripts/build-snapshot.mjs      # optional: prebuild the global grid (~1–10 min)
python3 -m http.server -d globe 8000 # then open http://localhost:8000
```

Without the snapshot, the app samples the globe live: coarse first, then refined
over a couple of minutes.

### Publish it (GitHub Pages)

`.github/workflows/air-quality-globe.yml` rebuilds the snapshot four times a day and
deploys `globe/` to GitHub Pages. To turn it on, go to **Settings → Pages → Source:
GitHub Actions**, then run the workflow once (Actions → Air Quality Globe → Run workflow).

### Limits

- The free Open-Meteo tier allows ~600 location-calls per minute per user. The app tracks
  that budget and waits when it runs out, so very fast panning at high zoom fills in
  progressively.
- These are model forecasts, not station measurements. City labels come from CARTO
  basemaps and borders from Natural Earth.
