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

- **High-Res 2D/3D Alps Map**: OpenTopoMap + Swisstopo 1:25k (in Switzerland) and Esri World Imagery + Swisstopo SWISSIMAGE aerial tiles draped over high-resolution Mapterhorn Terrarium 3D terrain.
- **Slope Angle Layer**: Real-time client-side Horn 3×3 gradient calculation rendered via custom `slope://` MapLibre protocol (`30–35°`, `35–40°`, `40–45°`, `≥45°`).
- **Snow Height Layer**: Live & 48h forecasted snow depth (`cm`) interpolated from Open-Meteo with numeric callouts.
- **Avalanche Risk Layer**: Live CAAMLv6 bulletins across the Alps mapped onto official `CC0-1.0` EAWS micro-region polygons with elevation bands, avalanche problems, and aspect rose.
- **Cloud Cover Layer**: Live & 48h forecasted cloud cover (`Total`, `Low`, `Mid`, `High`).
- **Wind Strength Layer**: Live & 48h forecasted wind speed (`km/h`) with directional arrow overlays.
- **Tour Planning & GPX**: Click-to-plot route waypoints, distance/ascent/descent/steep-exposure metrics, interactive SVG elevation & slope profile synced to the map, and GPX 1.1 import/export.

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

### Refreshing Bundled EAWS Micro-Region Polygons

```bash
npm run data:eaws
```

## Open Data Attributions

- **DEM / Terrain**: [Mapterhorn](https://mapterhorn.com/) (Terrarium WebP) with [AWS Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) fallback.
- **Basemaps**: [OpenTopoMap](https://opentopomap.org/) (`© OpenStreetMap contributors`), [swisstopo](https://www.swisstopo.admin.ch/), and Esri World Imagery.
- **Avalanche Bulletins & Regions**: [EAWS](https://www.avalanches.org/), [avalanche.report / Euregio](https://avalanche.report/more/open-data) (`CC BY 4.0`), [SLF](https://www.slf.ch/), and [eaws/eaws-regions](https://gitlab.com/eaws/eaws-regions) (`CC0-1.0`).
- **Weather & Geocoding**: [Open-Meteo](https://open-meteo.com/) (non-commercial API).

> **Safety Disclaimer**: This application is an informational planning aid only. Always verify official local avalanche bulletins, weather reports, and actual snowpack conditions on site.
