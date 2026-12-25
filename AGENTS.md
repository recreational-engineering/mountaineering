# Agent Instructions

## Human-Only Specification Rule (`SPEC.md`)

**CRITICAL**: [`SPEC.md`](./SPEC.md) is **owned exclusively by humans**.

1. **NEVER modify `SPEC.md`** (no edits, reformats, additions, status checkboxes, or deletions) unless a human explicitly commands you in the current prompt to edit `SPEC.md` itself.
2. **Always read `SPEC.md` first** before implementing, refactoring, or verifying features.
3. **Implement to match `SPEC.md`**: map every task and code change back to its `SPEC-xxx` requirement IDs.
4. **Verify against `SPEC.md`**: in PR descriptions, commit summaries, and final responses, report verification status per `SPEC-xxx` ID (e.g., `SPEC-002: verified via unit tests + browser check`).
5. **Handle gaps cleanly**: if a requirement in `SPEC.md` is ambiguous, missing, or conflicts with technical/API constraints, stop and ask the human to update `SPEC.md` rather than inventing or altering spec text.

## Architecture & Tech Stack

- **Build**: Vite + TypeScript (strict mode) + **Vanilla CSS** (no TailwindCSS or UI framework).
- **Map Engine**: `maplibre-gl` (v6) with custom `slope://` tile protocol derived from Terrarium DEM tiles (`Mapterhorn` primary, `AWS Terrain` fallback).
- **Static Hosting**: GitHub Pages deployed under `/mountaineering/` via `.github/workflows/deploy.yml`.
  - Always load bundled static files under `public/` using `${import.meta.env.BASE_URL}...` so both `/` (local dev/preview) and `/mountaineering/` (GitHub Pages) work identically.
- **No API Keys / No Backend**: all external data sources must remain free, public, and CORS-enabled (`Mapterhorn`, `OpenTopoMap`, `Swisstopo WMTS`, `Esri World Imagery`, `Open-Meteo`, `EAWS CAAMLv6`).

## Development & Verification Commands

```bash
npm install         # Install dependencies
npm run dev         # Local dev server
npm run typecheck   # Strict TypeScript check
npm test            # Vitest unit tests
npm run build       # Production build (base '/')
VITE_BASE_PATH=/mountaineering/ npm run build  # GitHub Pages build check
npm run data:eaws   # Regenerate src/data/eaws-alps-regions.json from eaws/eaws-regions
```

Before completing any change:
1. Run `npm run typecheck`, `npm test`, and `VITE_BASE_PATH=/mountaineering/ npm run build`.
2. Verify UI/map changes in a browser when possible and check console errors.
3. Confirm `SPEC.md` has **zero** unintended diffs (`git diff SPEC.md`).

## Data Attribution & Safety

Always preserve attribution credits and the mountaineering safety disclaimer in the UI Info modal and map attribution control (EAWS CC BY 4.0 / CC0-1.0, Swisstopo, OpenTopoMap / © OpenStreetMap contributors, Mapterhorn, Esri, Open-Meteo).
