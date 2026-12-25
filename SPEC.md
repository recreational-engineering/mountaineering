# Alps Mountaineering Map Viewer — Specification

> **HUMAN-OWNED SPECIFICATION — READ-ONLY FOR AI AGENTS**
>
> This file is authored and expanded **exclusively by humans**.
> AI coding agents may **read** this file to plan, implement, and verify features,
> but **MUST NOT modify, reformat, append to, or delete** any part of `SPEC.md`
> after its initial bootstrap creation.
> If a requirement is ambiguous, incomplete, or conflicts with implementation constraints,
> agents must ask the human to clarify or update `SPEC.md` rather than editing it themselves.

---

## 1. Overview

A high-resolution, browser-based Alpine mountaineering and ski-touring map viewer hosted as a static site on GitHub Pages. It enables mountaineers to zoom deeply into individual mountain faces across the entire European Alps, toggle critical terrain and environmental hazard layers, inspect live local conditions, and plan tours with elevation/slope analysis and GPX export.

- **Target Hosting**: GitHub Pages (`https://recreational-engineering.github.io/mountaineering/`)
- **Geographic Scope**: European Alps (France, Switzerland, Liechtenstein, Italy, Austria, Germany/Bavaria, Slovenia)
- **Safety Principle**: All data overlays are planning aids only and never replace on-site avalanche assessment, official national bulletins, or mountaineering judgment.

---

## 2. Functional Requirements

### SPEC-001 — High-Resolution Alps Map Viewer (2D & 3D)
- Display an interactive map covering the European Alps (`43.5°N–48.5°N`, `4.5°E–17.5°E`).
- Support zooming into individual mountain faces (high-resolution digital elevation model up to zoom 14+ overzoomed smoothly with crisp basemaps up to zoom 17–19).
- Provide selectable basemaps:
  - Alpine Topographic (OpenTopoMap default; Swisstopo 1:25k enhancement where available in Switzerland).
  - High-Resolution Satellite / Aerial (Esri World Imagery; Swisstopo SWISSIMAGE aerial enhancement in Switzerland).
- Support toggling between **2D plan view** and **3D terrain view** (with pitch, bearing, reset-north, and terrain hillshade).
- Persist view state (center, zoom, pitch, bearing, basemap, active layers, 3D state) in the URL hash for shareable mountain-face views.

### SPEC-002 — Slope Angle Layer
- Render a high-resolution per-pixel **Slope Angle** overlay derived directly from the DEM tiles using a gradient kernel (Horn's 3×3 method).
- Color-code steepness using standard Alpine avalanche touring bands:
  - `< 30°`: transparent
  - `30° – 35°`: yellow (`#FDE047`)
  - `35° – 40°`: orange (`#FB923C`)
  - `40° – 45°`: red (`#EF4444`)
  - `≥ 45°`: purple (`#9333EA`)
- Provide toggle, opacity slider, and inline color legend.

### SPEC-003 — Snow Height Layer
- Display live/forecasted **Snow Height** (in `cm`) across the Alps from an open weather model grid (Open-Meteo).
- Render a smooth interpolated raster overlay plus readable numeric snow-depth callouts at key grid points.
- Integrate with the 48-hour forecast time scrubber.
- Provide toggle, opacity slider, and inline legend.

### SPEC-004 — Avalanche Risk Layer
- Display live official **Avalanche Risk** danger ratings (EAWS scale `1` Low through `5` Very High) over official Alpine micro-region polygons (`CC0-1.0` geometry from `eaws/eaws-regions`).
- Source live CAAMLv6 bulletins covering Alpine warning services (CH, AT, DE-BY, FR, IT regions, SI).
- Color-code micro-regions according to the official EAWS danger scale (`1` `#CCFF66`, `2` `#FFFF00`, `3` `#FF9900`, `4` `#FF0000`, `5` `#8B0000`, no rating `#94A3B8`).
- Show elevation-dependent ratings, active avalanche problems, critical aspects (visualized as an aspect rose), bulletin highlights, validity window, and official provider attribution link when inspecting a region.
- Gracefully handle missing/off-season/out-of-area bulletins without breaking the map.

### SPEC-005 — Cloud Cover Layer
- Display live/forecasted **Cloud Cover** (`0% – 100%`) over the Alps from Open-Meteo.
- Support switching between **Total**, **Low**, **Mid**, and **High** cloud layers (useful for valley fog/sea-of-clouds vs summit visibility assessment).
- Integrate with the 48-hour forecast time scrubber.
- Provide toggle, opacity slider, and inline legend.

### SPEC-006 — Wind Strength Layer
- Display live/forecasted **Wind Strength** (`km/h` at 10 m) over the Alps from Open-Meteo.
- Render a smooth interpolated wind-speed overlay plus rotated directional wind arrow glyphs (showing wind flow direction).
- Integrate with the 48-hour forecast time scrubber.
- Provide toggle, opacity slider, arrow visibility toggle, and inline legend.

### SPEC-007 — Mountain Face Inspection & Peak Search
- Live cursor telemetry showing coordinates (`lat`, `lon`), DEM elevation (`m`), slope angle (`°`), and aspect (cardinal & degrees).
- Clicking any point on the map (outside tour-planning mode) opens a Point & Face Inspector displaying:
  - Elevation, slope angle, steepness classification, and aspect.
  - Local weather conditions for the selected forecast hour (snow depth, wind speed/gusts/direction, cloud cover total/low/mid/high, temperature, freezing level).
  - Local EAWS avalanche bulletin summary with SVG aspect rose and link to the official warning service.
- Search bar (Open-Meteo Geocoding API filtered to the Alpine region) plus quick jump presets for iconic Alpine massifs (e.g., Matterhorn, Mont Blanc, Eiger, Stubai, Ortler, Grossglockner, Piz Bernina, Zugspitze, Entire Alps).

### SPEC-008 — Interactive Tour Planning & GPX
- Toggleable **Plan Tour** mode allowing users to click waypoints directly on the map to plot a mountain route.
- Render numbered waypoint markers and a high-contrast route polyline over 2D/3D terrain.
- Compute and display live tour statistics:
  - Total horizontal distance (`km`)
  - Cumulative ascent (`+m`) and descent (`-m`)
  - Max elevation (`m`) and max slope angle (`°`)
  - Percentage of distance crossing slopes `≥ 30°`
  - Estimated alpine touring duration
- Display an interactive **SVG Elevation & Slope Profile** colored by slope angle category; hovering over the profile highlights the corresponding position on the map.
- Provide **Undo**, **Clear**, **Import GPX**, and **Export GPX** (GPX 1.1).

---

## 3. Non-Functional Requirements

### SPEC-009 — Static Hosting, Reliability & Attribution
- Zero backend server required; runs purely client-side and deploys cleanly to GitHub Pages under a repository subpath (`/mountaineering/`).
- No hardcoded API keys or secrets; all external APIs and tile services must be free, public, and CORS-enabled.
- Clearly credit all open-data sources (Mapterhorn/AWS DEM, OpenStreetMap/OpenTopoMap, Swisstopo, Esri, EAWS & national avalanche warning services, Open-Meteo) and show a mountaineering safety disclaimer.
- Responsive layout usable on desktop and mobile viewports.

---

## 4. Future Expansion / Backlog (Human Section)

> Humans: add new `SPEC-010+` requirements, acceptance criteria, or design notes below.
> Agents: implement and verify only what is specified here or requested directly by the user.

<!-- Example format for future human entries:
### SPEC-010 — <Feature Title>
- Acceptance criteria 1
- Acceptance criteria 2
-->
