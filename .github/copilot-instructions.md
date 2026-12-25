# Copilot Instructions

Follow all rules in [`AGENTS.md`](../AGENTS.md).

- **Do NOT modify `SPEC.md`**: it is strictly human-authored and read-only for AI agents.
- Read `SPEC.md` before implementing or verifying features and report results against `SPEC-xxx` IDs.
- Use TypeScript + Vanilla CSS + `maplibre-gl` (no TailwindCSS or React).
- Reference `public/` assets via `${import.meta.env.BASE_URL}...` for GitHub Pages subpath compatibility (`/mountaineering/`).
- Run `npm run typecheck`, `npm test`, and `VITE_BASE_PATH=/mountaineering/ npm run build` to verify changes.
- Always self-review (`git diff` + checks), merge to `main`, and verify the GitHub Pages deployment succeeds at https://recreational-engineering.github.io/mountaineering/.
