**HUMAN-OWNED SPECIFICATION — READ-ONLY FOR AI AGENTS**
- This file is authored and expanded exclusively by humans. AI coding agents may read this file, but not edit
- This file is the specification of the intended implementation. Agents shall implement and verify compliance.

**Agent Execution Protocol**
1. Scope: Diff `SPEC.md` vs. code.
2. Parallelize: Skip swarming for small/coupled edits. For 2+ independent blocks, freeze shared contracts/types first, then run parallel workers (isolated workspaces) on disjoint vertical slices (code + unit tests). Serialize shared wiring.
3. Block Audit: After a block passes local typecheck/tests, immediately run a different, fresh-context verifier (spec + diff only, no author rationale) checking spec compliance, bugs/edge cases, and security with evidence (`file:line` / command output). Return `PASS`/`FAIL`; fix blockers via the block owner and re-verify (max 2 cycles).
4. Live Post-Deploy Swarm: After merge and deploy, run a parallel read-only swarm on the integrated live app: (a) spec/browser QA, (b) security/sinks/secrets, (c) cross-feature regressions. Fix blockers, redeploy, and report

# Mountaineering — Specification
## General
- tool for planning mountaineering tours in the alps
  - provides overview of current and near term conditions in the alps
  - allows to inspect in high detail some locations and their properties for potential tours
  - allows to save multiple tour candidates with gpx tracks so the webapp can propose a ordered list of tours with best conditions
  - tool is intended for both winter and summer tours
    - summer focuses on hiking and cloud cover and wind
    - winter focuses on avalanche risk, snow conditions, cloud cover and wind
- web app hosted as github page

## UI Layout
- maximize space in middle for main map view, so also on small mobile screen the top and bottom bar dont take more space than necessary
- top bar
  - logo top left "MOUNTAINEERING" text and icon is a satellite 
  - shows tool option buttons next to logo
    - location, icon is pin
    - tour, icon is a path
    - setting, icon is gear
    - search, icon is magnifying glass
- bottom bar
  - bottom section of bottom bar
    - allows to select date and a slider for time on that day
    - defaults to tomorrow noon
    - date is selected with arrow buttons left and right
  - above the bottom bar
    - there will be the colorbar legend displayed if any color overlay layer is active
    - it is formated as a horizontal bar with a few small labels, at least for min and max value in current view
- in main view
  - reserved for main map view
  - shows a small card overlay for the layer options
    - when layer card is clicked it expands so the user can select which layers to display
    - here it can also be selected if satellite or map view shall be the base
  - show when zooming in the names of the peaks
  - summer
    - show on topo and satellite the hiking routes and huts with hut names
  - winter
    - show on topo and satellite the ski lifts and ski piste routes on the mountains with names and numbers to identify

## Layer options
- always available options
  - use as data source for the following layers the highest possible resolution from open meteo or any equivalent free source if superior
  - cloud cover layer
    - two modes for cloud cover that are switched automatically
      - when no pin is placed on a location
        - the overlay will show in grey where there are clouds at any altitude
      - when a pin is place on a location
        - the tool will take the ground altitude of that place and then overlay all areas that have clouds below this height in green and all areas that have clouds above in red.
        - The cloud height offset magnitude is shown with the darkness of the color, green or red.
        - So darker means closer to the height and lighter means further below or above the height
  - wind strength layer
    - shown as color scale red is strong green is weak. Show somewhere the maximum and minimum value of viewable range
  - ground temperature layer
    - shown as color scale red is hot blue is cold. Show somewhere the maximum and minimum value of viewable range 
  - precipitation layer
    - shown as color scale red is strong green is none. Show somewhere the maximum and minimum value of viewable range
- summer only options
  - no specific 
- winter only options
  - avalanche risk detail
    - show with finest possible resolution to identify local mountain faces and passages
    - - winter only options
  - avalanche risk detail
    - show with finest possible DEM resolution (client-side custom tile protocol in a Web Worker with a small tile halo) to identify local mountain faces and passages
    - compute localized dry-slab exposure using the open-access SLABS / SLABS-1LR model (Degraeuwe et al., 2024) from four inputs: ~40 m 85th-percentile slope (`MSA40`), `avalanche risk official` CAAMLv6 danger level (with AM/PM period and sub-levels where available), continuous elevation offset from critical elevation (`DCE`), and critical-aspect overlap (`AOF`), with smooth blending across micro-region borders
    - shown as a fuzzy color scale green (lower exposure) to yellow/orange to red (high exposure), keeping low-angle terrain (`MSA40 < ~25°–28°`) transparent; show legend tiers and viewable min/max range; at danger level 5 show uniform extreme hazard (no green), and show unavailable state when no bulletin exists
    - snow & weather integration: do not scale risk linearly with raw snow height (shallow snowpacks can be riskier); instead offer a toggleable soft snowline mask (`< 5 cm` → `≥ 30 cm`, conservative on N aspects) from highest-res free snow height (Open-Meteo 1–2 km Alpine models), plus warning flags for post-bulletin fresh snow, leeward wind loading, rain-on-snow, and wet-snow warming
    - pin/click inspection shows the white-box breakdown (`MSA40`, local slope, elevation/aspect vs bulletin, `DL`, problems, snowline mask, DEM resolution) and link to the official report
    - label strictly as a planning exposure aid (never "safe"; green/uncolored ≠ safe) and disclose unmodeled hazards (overhead runout, remote triggering, local snowpack weak layers, terrain traps)
  - avalanche risk official
    - determine for each are which is the local best official report source and show it as risk scale for the whole area
    - if possible show the more sophisticated details here like which faces are most risky in which area and which altitudes (some reports give this info) 
  - slope angle
    - shown as color scale red is steep green is flat. Show somewhere the maximum and minimum value of viewable range
  - snow height
    - shown as color scale red is none green is most. Show somewhere the maximum and minimum value of viewable range
  - snow quality
    - shown as color scale red is oldest green is freshest. Show somewhere the maximum and minimum value of viewable range
    - some function of snow age and height of that freshest snow. Take inspiration from other snow quality sources / data to determine how to evaluate this exactly

## Location Mode
- below the top bar show a small second bar that shows favorite options as button to press
  - Innsbruck
  - Zugspitze
  - Aachensee
  - Zillertal
  - Kitzsteinhorn
- when a location is selected after search or so it can be added to favorite

## Tour Mode
- TBD
- will allow to save a list of tours and their GPX tracks
- tool will order the tours by attractiveness based on conditions and will filter by attributes
- each tour has attributes
  - hike
  - ski
  - bivy
  - hut
  - lake

## Settings
- shows all settings that dont fit into layer card or other sections
- allows to toggle manually winter and summer mode

## Search
- one search bar for both locations and tours
- will switch to either mode based on selection
- proposes locations with fuzzy search drop down suggestions
  - suggests mountain peaks
  - suggests huts
  - suggests cities

## Offline Mode
- github webapp is POC to plan and demonstrate tool
- ios app shall exist that allows to download some map section around a planned tour, so it can be used in mountains without internet
- app shall function online and pull all updates. When no data it defaults to cache or explicitly downloaded data.
