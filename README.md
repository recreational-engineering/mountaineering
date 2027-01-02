# Alps Mountaineering Map Viewer

A high-resolution, client-side Alpine mountaineering and ski-touring map viewer hosted on **GitHub Pages**.

- **Live App**: https://recreational-engineering.github.io/mountaineering/
- **Human Specification**: [`SPEC.md`](./SPEC.md)
- **Agent Guidelines**: [`AGENTS.md`](./AGENTS.md)

## Spec-Driven Workflow (Human → Agent)

This repository uses a strict separation between human requirements and agent implementation:

1. **Humans** write and expand requirements exclusively in [`SPEC.md`](./SPEC.md) (using `SPEC-xxx` IDs).
2. **AI Agents** treat `SPEC.md` as **read-only** (enforced in [`AGENTS.md`](./AGENTS.md) and [`.github/copilot-instructions.md`](./.github/copilot-instructions.md)), implement features against the spec, and verify each `SPEC-xxx` requirement with tests and browser checks.

## Features

- **High-Res 2D/3D Alps Map**: a dark topo map drawn from OpenFreeMap vector tiles with contour lines from the terrain data, or Esri World Imagery + Swisstopo SWISSIMAGE aerial tiles, over high-resolution Mapterhorn Terrarium 3D terrain. Names are never part of an image, so they turn and tilt with the map.
- **Pistes, Lifts & Peaks**: all downhill, cross-country and ski-touring routes and all passenger lifts of the Alps from OpenStreetMap, bundled as vector tiles in `public/ski/`. Marked hiking routes are in `public/hiking/`. Knolls in the valley (less than 300 m above the lowest ground within 2.5 km, or barely above their surroundings) are left out, so valleys show town names only.
- **Slope Angle Layer**: Real-time client-side Horn 3×3 gradient calculation rendered via custom `slope://` MapLibre protocol (`30–35°`, `35–40°`, `40–45°`, `≥45°`).
- **Shadow Layer**: The shadows of the mountains at the selected minute for a clear sky, computed on the graphics chip from terrain up to 40 km away, with NOAA's position of the sun. Up to map zoom 9 it is an estimate that has the same share of shadow as the fine terrain. A pin shows the minutes with sun in every hour of the day.
- **Snow Height Layer**: Live & 48h forecasted snow depth (`cm`) from the prepared 1–2 km forecast with numeric callouts.
- **New Snow Layers** (listed once switched on in the settings): Forecast snow of the 24 and 72 hours before the selected time (`cm`, 0.7 cm per mm of water, without settling), from the same files.
- **Satellite Snow Layer**: Snow or bare ground at every spot in the newest Sentinel-2 image without clouds from the last 30 days (40 m), also in the shadow of mountains. A pin shows the day of its image. Clouds, water and ground too dark to tell are left out, and trees can hide the snow below them.
- **Weather Stations** (off until switched on in the settings): Measured snow height, its change in 24 hours, wind and air temperature of about 800 stations in Switzerland, Tirol and the rest of Austria. A tap shows them beside the forecast for the same hour.
- **Restricted Areas & Huts**: Red areas are closed on the selected day ("No access"). Orange areas are "Restricted": nature reserves, national parks and other areas with rules, such as staying on the paths. They include the official reserves of Bavaria and the federal wildlife areas of Switzerland with the winter routes that may be used. Huts show opening times and winter room. All of it is bundled in `public/places/`. OpenStreetMap does not have every area, so local signs count.
- **Avalanche Risk Layer**: Live CAAMLv6 bulletins across the Alps mapped onto official `CC0-1.0` EAWS micro-region polygons with elevation bands, avalanche problems, and aspect rose. The selected day's bulletin is used. Until it is published, the newest one is shown with its day, and areas without a bulletin are hatched.
- **Cloud Cover Layer**: Green ground without and red ground with a cloud straight above it, and the clouds up to 4000 m in 3D. Past hours show what Meteosat saw (EUMETSAT's cloud mask and cloud top height, every 15 minutes, read by the browser without a key). Within 3 hours after the newest picture the clouds fade into the forecast. The time slider shows which hours are which and the time of the newest picture. Against measured sunshine in Austria on six days, 88 % of past daytime hours were right, 81 % with the forecast alone. Nights were not checked.
- **Wind, Ground Temperature & Precipitation Layers**: One forecast for every zoom level, with points about 1 km apart for the first 33 hours and 2 km after that. Coarser views show averages of the same data, and from zoom 8 on the points do not change at all. The legend shows the lowest and highest value in view.
  - *Temperature* is the air 2 m above the ground, computed for the altitude of every terrain pixel (~3 m at zoom 15) with the same 6.5 °C/km height adjustment Open-Meteo uses. The model's surface temperature is not used: it stays near 0 °C under snow.
  - *Wind* is the forecast weighted by terrain (windward and ridge faster, lee and hollow slower) after Liston & Elder (2006). Tapping the map shows the unadjusted point forecast.
  - *Precipitation* shows the sky where it is dry (green sun, orange cloud), rain in red and snow in blue, darker with more water per hour, and purple where lightning can occur with it (forecast thunderstorm, or CAPE from 800 J/kg). It is the forecast itself at up to ~1–2 km. Forecast models carry no finer precipitation detail, so none is drawn. Past hours show what was measured: hourly sums of radar and rain gauges on a 1 km grid, from MeteoSwiss (CombiPrecip, a few minutes after the hour) in Switzerland and GeoSphere Austria (INCA, within about an hour) in Austria and around it, read by the browser without a key. The sky of past hours is that of the satellite, as in the cloud layer. Both fade into the forecast within 3 hours, and towards the edge of the covered area, so nothing jumps at a border. Farther out, such as in France, all hours are forecast: compared with gauges in Vorarlberg and Tyrol, the Swiss radar was no better than the forecast outside Switzerland, and the European radar composite (OPERA, without gauges) was no better than it on 2 January 2027. Against gauges from 26 December 2026 to 2 January 2027, 98 % (Switzerland) and nearly 100 % (Austria) of past hours were rightly wet or dry, 92 % with the forecast alone. Most of these gauges also feed the measurements. At seven Swiss gauges that do not, the mean error was 30 % smaller than that of the forecast. Around Austria, INCA counts less and less up to 50 km out, because it shows too much there. Mixed like this, the mean error at 107 German gauges was 16 % smaller than that of the forecast. Around Austria, INCA counts less and less up to 50 km out, because it shows too much there; mixed like this, the mean error at 88 German gauges was 16 % smaller than that of the forecast. One hour ahead, the last measurement mixed with the forecast was about 20 % closer than the forecast.
- **Tour Planning**: The planner opens with two choices, **Tour from list** and **Create a tour**. To create one, set waypoints by name, by tap or at your own position, and the app connects them along mapped trails and ski tour lines. With a single waypoint it can suggest complete routes, each from another parking place, with drive time, climb, duration and grade. Or upload a GPX file. **Start tour** shows your place on the route, the altitude there, and the distance, climb and time still to go. The walking speeds behind every time are in Settings. Tours export as GPX 1.1.
- **Tour List**: **Tour from list** in the planner shows 37 huts and all saved tours with photo, climb, distance and drive. They can be filtered, sorted and compared by **Weather** and **Cost Benefit** (benefit of view, altitude, food and water, divided by the effort of climb, distance and drive). The huts are in `public/huts/`, built by `scripts/build-hut-catalog/build.mjs`; to change a photo, replace its file there.
- **Saving Tours for Everybody**: **Save** opens a prefilled GitHub issue. `.github/workflows/save-tour.yml` checks it and writes the tour to `tours.json` on the branch `tour-data`, right away for the owner of the repository, and for everybody else once the owner adds the label `approved`. The app reads that file at each start. Until then a tour stays on the device, also without internet.
- **Ranking for a Day**: Rates all tours of the list for the selected day, with the forecast along the route while the party is there, daylight, snow at the start and, in winter, the avalanche bulletin against the route's own slopes. The rules and all their numbers are in `src/tour/tour-rules.ts`.
- **Drive Times**: From a place chosen in Settings (default Munich) to the start of each tour, computed in the browser from a bundled road graph. Traffic is not included, passes that are closed in winter are.

## Local Development

```bash
npm install
npm run dev
```

### Verification & Build

```bash
npm run typecheck
npm test
npm run build
VITE_BASE_PATH=/mountaineering/ npm run build
```

### Forecast Files
`python scripts/build-forecast-files.py <folder>/forecast <check.json>` prepares the files that the app reads from `forecast/` next to `index.html` (packages: `scripts/requirements-forecast.txt`). It takes MeteoSwiss ICON-CH1 and ICON-CH2, and DWD ICON-EU for the altitude of clouds, from Open-Meteo's public archive. Without these files, or where they end (east of about 16.5° E), the app asks the Open-Meteo API for single points.

`omfiles`, which reads the archive, is licensed under GPL-2.0-only. It runs only in this script and is not part of the app.

GitHub has not been starting scheduled runs here, so `.github/workflows/forecast-timer.yml` starts the deployment every 3 hours. It needs a wait timer of 180 minutes on the `forecast-timer` environment in the repository settings.

The deployment prepares new files. It publishes them only if all overlay checks pass with their raw data, and keeps the last checked forecast if the weather services cannot be reached.

### Snow Map
`python scripts/build-snow-map.py <folder>/snow <state> <check.json>` prepares the satellite snow map that the app reads from `snow/` next to `index.html` (packages: `scripts/requirements-snow-map.txt`). It takes ESA's Sentinel-2 images from the public archive `sentinel-cogs` and tells snow by its reflection in green and short infrared light. The deployment makes a new one about twice a day and keeps the images it has read.

`node scripts/build-stations.mjs stations.json` collects the station measurements that the app reads from `stations.json` next to `index.html`. The SLF asks that apps do not send their visitors to its service, so the deployment does this every three hours.

GitHub pauses scheduled runs after 60 days without a commit. After 30 quiet days, `scripts/refresh-test-data.sh` therefore commits the latest checked forecast to `main` as new test data.

### Overlay Checks
Both run with `npm test`, and a failure blocks publishing:
- `overlay-zoom.test.ts` zooms in and out at five places, on a desktop and a phone screen, and compares what every overlay draws.
- `overlay-raw-data.test.ts` compares every overlay at these places with untouched model cells, terrain heights and avalanche bulletins from `fixtures/forecast-check.json` (the second output of the script above) and `fixtures/terrain.json`, with satellite images from `fixtures/snow-check.json`, and with untouched OpenStreetMap areas from `fixtures/zones-raw.json`.

A new overlay needs an entry in both, or the type check fails.

### Refreshing Bundled Pistes, Lifts, Peaks and Hiking Routes

Needs [osmium-tool](https://osmcode.org/osmium-tool/) and an OpenStreetMap extract that covers the Alps. The commands that prepare the input are at the top of each script.

```bash
npm run data:ski -- <folder>
npm run data:hiking -- <hiking.opl>
```

### Refreshing Protected Areas and Huts

```bash
(cd scripts/osm-extract && go run . -dir <folder> bounds areas)
node scripts/build-places.mjs <bavaria.geojsonseq> <folder>/out/areas.geojsonseq <swiss-zones.geojsonseq>   # the commands for the other input are in read-bavarian-reserves.py and read-swiss-zones.py
```

The huts come from the same step as the trail network, see below:

```bash
node scripts/build-huts.mjs <folder>/out/huts.ndjson   # public/places/huts.json
```

### Refreshing the Trail Network and the Road Graph

Needs [Go](https://go.dev/), `libdeflate-dev`, about 20 GB of disk and 5 GB of memory. The first step reads the weekly OpenStreetMap planet file as a stream, without storing it. Its address and version are in `scripts/osm-extract/pbf.go`.

```bash
cd scripts/osm-extract && go run . -dir <folder> bounds relations nodes ways resolve
cd ../build-drive-graph && go run . -data <folder>/out       # public/drive, <folder>/trailheads.ndjson
cd ../build-trail-network && go run . -data <folder>/out -trailheads <folder>/trailheads.ndjson -dem <folder>/dem   # public/trails
```

The road graph prints known drives from `src/__tests__/fixtures/drive-reference.json`. The closed passes and their dates are in the same file.

### Refreshing Bundled EAWS Micro-Region Polygons

```bash
npm run data:eaws
```

## Native iOS App (100% On-Device & Offline Maps)

The repository includes a native **Capacitor 8 + Swift Package Manager** Xcode project under `ios/` that embeds the compiled web bundle directly inside the app with **no remote server required**.

- **100% On-Device Computation**: Terrain slope angle (Horn 3×3), SLABS-1LR dry-slab exposure (Web Worker with DEM tile halo), snow quality, point elevation/aspect inspection, GPX route profiles, tour ranking, and local Alpine POI search all execute directly on the iPhone.
- **Strict Network-First → Cache Fallback**: When online, tiles (`mtcache://`), Open-Meteo forecasts, and EAWS avalanche bulletins are always fetched live from the network first and copied into on-device **IndexedDB** (`mt-offline-db`) as a passive fallback. Only when offline (or if a live request fails/times out) does the app read from downloaded packs or fallback cache. When connectivity returns, live weather and avalanche bulletins refresh automatically.
- **Explicit Offline Downloads**: In **Tour Mode**, tap **Download Offline Map** on a selected tour to pin its basemap (plus Swisstopo aerial images for Satellite in Switzerland), Terrarium DEM tiles with a `+1` cardinal halo, high-resolution weather forecast, and winter avalanche bulletins. In **Settings → Offline maps**, you can also download the current map area (Topo, and Satellite unless switched off). Every zoom level is saved whole, down to single paths and buildings for an area up to about 20 x 30 km, and the app itself opens without internet after one visit, inspect/update/delete packs, or clear only the passive fallback cache.
- **On-Device GPS & GPX Share**: Uses native CoreLocation (`@capacitor/geolocation`) to display your live position offline and the iOS Share Sheet (`@capacitor/filesystem` + `@capacitor/share`) for exporting `.gpx` tracks.

### Build & Run on iPhone / Simulator (macOS + Xcode)

```bash
npm ci
npm run ios:sync   # Builds dist/ and syncs into ios/App/App/public + SPM plugins
npm run ios:open   # Opens ios/App/App.xcodeproj in Xcode
```

In Xcode, select your Apple ID / Signing Team under **App → Signing & Capabilities**, choose your iPhone or Simulator, and press **Run**.


## Open Data Attributions

- **DEM / Terrain**: [Mapterhorn](https://mapterhorn.com/) (Terrarium WebP) with [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) fallback.
- **Swiss Wildlife Areas**: [BAFU](https://www.bafu.admin.ch/jagdbanngebiete), from [data.geo.admin.ch](https://data.geo.admin.ch/).
- **Bavarian Reserves**: Datenquelle: Bayerisches Landesamt für Umwelt, [www.lfu.bayern.de](https://www.lfu.bayern.de) (`CC BY 4.0`), outlines simplified.
- **Weather Stations** (`CC BY 4.0`): [WSL Institute for Snow and Avalanche Research SLF](https://www.slf.ch/), [GeoSphere Austria](https://data.hub.geosphere.at/), and [avalanche.report](https://avalanche.report/weather/stations) with LWD Tirol, HD Tirol and others.
- **Satellite Snow**: contains modified [Copernicus](https://www.copernicus.eu/) Sentinel data, from the [Sentinel-2 archive on AWS](https://registry.opendata.aws/sentinel-2-l2a-cogs/).
- **Basemaps, Pistes, Lifts, Huts, Closed Areas, Trails & Roads**: [OpenStreetMap contributors](https://www.openstreetmap.org/copyright) (`ODbL`), [OpenFreeMap](https://openfreemap.org/) / [OpenMapTiles](https://www.openmaptiles.org/), [swisstopo](https://www.swisstopo.admin.ch/) SWISSIMAGE, and Esri World Imagery.
- **Avalanche Bulletins & Regions**: [EAWS](https://www.avalanches.org/), [avalanche.report / Euregio](https://avalanche.report/more/open-data) (`CC BY 4.0`), [SLF](https://www.slf.ch/), and [eaws/eaws-regions](https://gitlab.com/eaws/eaws-regions) (`CC0-1.0`).
- **Map font**: [Noto Sans](https://fonts.google.com/noto) (`OFL-1.1`), bundled in `public/fonts/`.
- **Measured precipitation**: Source: [MeteoSwiss](https://www.meteoswiss.admin.ch/), and [GeoSphere Austria](https://data.hub.geosphere.at/dataset/inca-v2-1h-1km), CC BY 4.0, processed.
- **Weather**: [MeteoSwiss](https://www.meteoswiss.admin.ch/) and [DWD](https://www.dwd.de/) through [Open-Meteo](https://open-meteo.com/), CC BY 4.0, processed.
- **Weather & Geocoding API**: [Open-Meteo](https://open-meteo.com/) (non-commercial API).

> **Safety Disclaimer**: This application is an informational planning aid only. Always verify official local avalanche bulletins, weather reports, and actual snowpack conditions on site.
