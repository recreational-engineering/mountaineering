import { EAWS_DANGER_SCALE, LAYER_LEGENDS, slopeAngleToHex, slopeSteepnessLabel, ZONE_COLORS } from '../config/scales';
import { formatShortDay } from '../config/alps';
import { bulletinDay } from '../data/avalanche';
import { aspectDegToCardinal } from '../data/dem';
import { STATION_SOURCES, stationTime } from '../data/stations';
import { ZONE_RULE_TEXT, zonePeriodText, type Hut, type Zone } from '../data/places';
import { seenSnowPinValue, type PinValue } from '../data/pin-values';
import type { AvalancheRegionData, LayerId, PointInspection, SeasonMode, SlabsBreakdown } from '../types';
import { escapeHtml, sanitizeHttpUrl } from '../utils/html';
import { buildDayChartHtml } from './day-chart';
import { replacePanel } from './panel-markup';

export interface InspectorCallbacks {
  onClose: () => void;
  onAddFavorite: (inspection: PointInspection) => void;
  isFavorited: (lng: number, lat: number) => boolean;
  onPlanTour: (inspection: PointInspection) => void;
  onPickHour: (hour: number) => void;
  /** True when the link was copied, because this browser cannot share. */
  onShare: (inspection: PointInspection) => Promise<boolean>;
}

const ROSE_SECTORS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

function buildAspectRoseSvg(activeAspects: string[], fillColor: string): string {
  const active = new Set(activeAspects.map((a) => a.toUpperCase()));
  const cx = 31;
  const cy = 31;
  const rInner = 7;
  const rOuter = 21;

  const wedges = ROSE_SECTORS.map((dir, i) => {
    const centerDeg = i * 45 - 90;
    const startRad = ((centerDeg - 21) * Math.PI) / 180;
    const endRad = ((centerDeg + 21) * Math.PI) / 180;
    const x1 = cx + rOuter * Math.cos(startRad);
    const y1 = cy + rOuter * Math.sin(startRad);
    const x2 = cx + rOuter * Math.cos(endRad);
    const y2 = cy + rOuter * Math.sin(endRad);
    const x3 = cx + rInner * Math.cos(endRad);
    const y3 = cy + rInner * Math.sin(endRad);
    const x4 = cx + rInner * Math.cos(startRad);
    const y4 = cy + rInner * Math.sin(startRad);
    const fill = active.has(dir) ? fillColor : '#383e47';
    return `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rOuter} ${rOuter} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${x3.toFixed(1)} ${y3.toFixed(1)} A ${rInner} ${rInner} 0 0 0 ${x4.toFixed(1)} ${y4.toFixed(1)} Z" fill="${fill}" stroke="#17191d" stroke-width="1"/>`;
  }).join('');

  return `
    <svg class="aspect-rose" viewBox="0 0 62 62" aria-label="Critical avalanche aspects rose">
      <circle cx="${cx}" cy="${cy}" r="${rOuter + 1}" fill="none" stroke="#59616c" stroke-width="0.75"/>
      ${wedges}
      <text x="${cx}" y="7.5" text-anchor="middle" font-size="6.8" font-weight="700" fill="#f4f5f7">N</text>
      <text x="${cx}" y="60.5" text-anchor="middle" font-size="6.8" font-weight="700" fill="#8f97a2">S</text>
      <text x="58" y="${cy + 2}" text-anchor="middle" font-size="6.8" font-weight="700" fill="#8f97a2">E</text>
      <text x="4" y="${cy + 2}" text-anchor="middle" font-size="6.8" font-weight="700" fill="#8f97a2">W</text>
    </svg>
  `;
}

function renderSlabsSection(slabs: SlabsBreakdown | null): string {
  if (!slabs) return '';

  const tierColors: Record<SlabsBreakdown['tier'], { bg: string; fg: string; label: string }> = {
    lower: { bg: '#12301e', fg: '#4ade80', label: 'Lower exposure' },
    elevated: { bg: '#fbbf24', fg: '#14110a', label: 'Elevated exposure' },
    high: { bg: '#dc2626', fg: '#ffffff', label: 'High exposure' },
    extreme: { bg: '#7f1d1d', fg: '#ffffff', label: 'Extreme hazard (DL 5)' },
    unavailable: { bg: '#383e47', fg: '#f4f5f7', label: 'No bulletin' },
  };
  const badge = tierColors[slabs.tier];
  const dlSub =
    slabs.dangerSubLevel === 'plus'
      ? '+'
      : slabs.dangerSubLevel === 'minus'
        ? '−'
        : '';
  const ceLabel =
    slabs.criticalElevationM !== null
      ? `${slabs.elevationDirection === 'below' ? '<' : '>'}${Math.round(slabs.criticalElevationM)} m`
      : 'All elev.';
  const dceSign = slabs.dceM >= 0 ? '+' : '';
  const safeUrl = sanitizeHttpUrl(slabs.providerUrl);

  const flagsHtml = slabs.warningFlags.length
    ? `<div class="stack">
        ${slabs.warningFlags
          .map(
            (f) =>
              `<div class="warning-flag ${f.severity === 'high' ? 'high' : ''}"><strong>${escapeHtml(f.label)}</strong> ${escapeHtml(f.detail)}</div>`
          )
          .join('')}
      </div>`
    : '';

  return `
    <div class="panel-section">
      <p class="section-label">SLABS-1LR Exposure Aid</p>
      <div class="avy-banner" style="background:${badge.bg};color:${badge.fg}">
        <span>${escapeHtml(badge.label)}</span>
        <span>${slabs.available ? `${Math.round(slabs.exposureScore * 100)}%` : 'N/A'}</span>
      </div>
      ${
        slabs.available
          ? `
        <div class="kv-grid">
          <div class="kv-row"><span>MSA40</span><span>${slabs.msa40Deg.toFixed(1)}°</span></div>
          <div class="kv-row"><span>Local slope</span><span>${slabs.localSlopeDeg.toFixed(1)}°</span></div>
          <div class="kv-row"><span>Danger level</span><span>${Number(slabs.dangerLevel.toFixed(1))}${dlSub} (eff ${slabs.effectiveDL.toFixed(1)})</span></div>
          <div class="kv-row"><span>Critical elevation</span><span>${escapeHtml(ceLabel)}</span></div>
          <div class="kv-row"><span>Elevation offset (DCE)</span><span>${dceSign}${Math.round(slabs.dceM)} m</span></div>
          <div class="kv-row"><span>Aspect overlap (AOF)</span><span>${Math.round(slabs.aof * 100)}%</span></div>
          <div class="kv-row"><span>Snowline mask</span><span>${Math.round(slabs.snowlineMaskFactor * 100)}%</span></div>
          <div class="kv-row"><span>DEM resolution</span><span>~${slabs.demResolutionM.toFixed(1)} m/px</span></div>
        </div>
      `
          : ``
      }
      ${flagsHtml}
      <div class="safety-note">
        <strong>Planning exposure aid, never "safe".</strong>
        Green or uncolored ≠ safe. Not modeled: overhead runout, remote triggering, weak layers, terrain traps.
      </div>
      ${
        safeUrl
          ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="ext-link">${escapeHtml(slabs.providerName ?? 'EAWS')} ↗</a>`
          : ''
      }
    </div>
  `;
}

function renderZones(zones: Zone[]): string {
  if (zones.length === 0) return '';
  return `
    <div class="panel-section" id="inspector-zones">
      <p class="section-label">Nature protection</p>
      ${zones
        .map((zone) => {
          const url = sanitizeHttpUrl(zone.website);
          return `
        <div class="kv-row zone-row" style="border-color:${ZONE_COLORS[zone.rule]}">
          <span>${escapeHtml(zone.name ?? 'Protected area')}</span>
          <span>${ZONE_RULE_TEXT[zone.rule]}${zone.rule === 'reserve' ? '' : ` · ${zonePeriodText(zone)}`}${url ? ` · <a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="ext-link">Rules ↗</a>` : ''}</span>
          ${zone.note ? `<p class="note">${escapeHtml(zone.note)}</p>` : ''}
        </div>`;
        })
        .join('')}
    </div>
  `;
}

function renderHut(hut: Hut | null | undefined): string {
  if (!hut) return '';
  const winter = hut.winterRoom === 'no' ? 'None' : hut.winterBeds ? `${hut.winterBeds} beds` : hut.winterRoom ? 'Yes' : 'Not known';
  const row = (label: string, value: string) => `<div class="kv-row"><span>${label}</span><span>${value}</span></div>`;
  const url = sanitizeHttpUrl(hut.website);
  const phone = hut.phone?.replace(/[^+\d]/g, '');
  return `
    <div class="panel-section" id="inspector-hut">
      <p class="section-label">${hut.kind === 'hut' ? 'Hut' : 'Shelter'} · ${escapeHtml(hut.name)}</p>
      <div class="kv-grid">
        ${row('Open', escapeHtml(hut.hours ?? 'Not known'))}
        ${row('Winter room', winter)}
        ${hut.beds ? row('Beds', String(hut.beds)) : ''}
        ${phone ? row('Phone', `<a href="tel:${phone}" class="ext-link">${escapeHtml(hut.phone!)}</a>`) : ''}
      </div>
      ${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" class="ext-link">Website ↗</a>` : ''}
    </div>
  `;
}

const signed = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value)}`;

/** Measured values, each beside the forecast for the same hour. */
function renderStation(station: PointInspection['station']): string {
  if (!station) return '';
  const { reading: r, forecast: f } = station;
  const { date, clock } = stationTime(r);
  const source = STATION_SOURCES[r.source];
  const windText = (speed: number, dir?: number) =>
    `${Math.round(speed)} km/h${dir === undefined ? '' : ` ${aspectDegToCardinal(dir)}`}`;
  const row = (label: string, measured: string | false, forecast?: string | null) =>
    measured ? `<tr><th scope="row">${label}</th><td>${measured}</td><td>${forecast ?? '–'}</td></tr>` : '';
  return `
    <div class="panel-section" id="inspector-station">
      <p class="section-label">Weather station · ${r.ele} m</p>
      <table class="station-table">
        <thead><tr><th></th><th scope="col">Measured</th><th scope="col">Forecast</th></tr></thead>
        <tbody>
          ${row('Snow height', r.snow !== undefined && `${r.snow} cm`, f && `${Math.round(f.snowDepthCm)} cm`)}
          ${row('Change 24 h', r.change24 !== undefined && `${signed(r.change24)} cm`)}
          ${row('New snow 24 h', r.new24 !== undefined && `${r.new24} cm`, f && `${Math.round(f.freshSnow24hCm)} cm`)}
          ${row('Wind', r.wind !== undefined && windText(r.wind, r.dir), f && windText(f.windSpeedKmh, f.windDirectionDeg))}
          ${row('Gusts', r.gust !== undefined && `${r.gust} km/h`, f && `${Math.round(f.windGustsKmh)} km/h`)}
          ${row('Air', r.temp !== undefined && `${r.temp.toFixed(1)} °C`, f && `${f.temperatureC.toFixed(1)} °C`)}
        </tbody>
      </table>
      <p class="note">${escapeHtml(formatShortDay(date))}, ${clock} · <a href="${source.url}" target="_blank" rel="noopener noreferrer" class="ext-link">${escapeHtml(r.operator ?? source.name)} ↗</a></p>
    </div>
  `;
}

function renderOfficialBulletin(avy: AvalancheRegionData | null): string {
  if (!avy) {
    return `
      <div class="panel-section">
        <p class="section-label">Official Bulletin</p>
        <p class="note">No bulletin loaded for this location.</p>
      </div>
    `;
  }

  const scale = EAWS_DANGER_SCALE[avy.maxLevel] ?? EAWS_DANGER_SCALE[0];
  const safeUrl = sanitizeHttpUrl(avy.providerUrl);
  const ratingsHtml = avy.ratings
    .map((r) => {
      let band = 'All elevations';
      if (r.lowerBound && r.upperBound) band = `${r.lowerBound}–${r.upperBound} m`;
      else if (r.lowerBound) band = r.lowerBound === 'treeline' ? 'Above treeline' : `> ${r.lowerBound} m`;
      else if (r.upperBound) band = r.upperBound === 'treeline' ? 'Below treeline' : `< ${r.upperBound} m`;
      const period = r.validTimePeriod && r.validTimePeriod !== 'all_day' ? ` (${r.validTimePeriod})` : '';
      return `<div><strong>${r.level || '—'}</strong> ${escapeHtml(band)}${escapeHtml(period)}</div>`;
    })
    .join('');

  const problemsHtml = avy.problems.length
    ? `<div class="tag-row">${avy.problems
        .slice(0, 4)
        .map((p) => escapeHtml(p.label))
        .join(' · ')}</div>`
    : '';

  return `
    <div class="panel-section">
      <p class="section-label">Official Bulletin · ${escapeHtml(avy.regionName)}</p>
      <div class="avy-banner" style="background:${scale.color};color:${scale.text}">
        <span>${escapeHtml(avy.dangerLabel)}</span>
        
      </div>
      <div class="row">
        ${avy.maxLevel >= 1 ? buildAspectRoseSvg(avy.criticalAspects, scale.color) : ''}
        <div style="flex:1;min-width:0">
          ${ratingsHtml || ''}
          ${avy.bulletinDate ? `<div class="note${avy.isForOtherDay ? ' warn' : ''}">For ${escapeHtml(formatShortDay(bulletinDay(avy) ?? avy.bulletinDate))}</div>` : ''}
        </div>
      </div>
      ${problemsHtml}
      ${avy.highlights ? `<p class="note">${escapeHtml(avy.highlights)}</p>` : ''}
      ${
        safeUrl
          ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" class="ext-link">${escapeHtml(avy.providerName)} ↗</a>`
          : ''
      }
    </div>
  `;
}

const CHEVRON_DOWN_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;
const CHEVRON_UP_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>`;

const TOUR_BUTTON =
  '<button type="button" class="icon-btn" id="inspector-tour-btn" title="Tour to this place" aria-label="Tour to this place"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="19" r="2.5"/><circle cx="19" cy="5" r="2.5"/><path d="M7.5 18C12 16 11 8 16.5 6"/></svg></button>';
const SHARE_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3m0 0L8 7m4-4 4 4M5 12v8h14v-8"/></svg>`;
const SHARE_BUTTON = `<button type="button" class="icon-btn" id="inspector-share-btn" title="Share this place" aria-label="Share this place">${SHARE_SVG}</button>`;

function favButton(saved: boolean): string {
  const label = saved ? 'Saved in favorites' : 'Add to favorites';
  return `<button type="button" class="icon-btn inspector-fav-icon${saved ? ' saved' : ''}" id="inspector-fav-btn" title="${label}" aria-label="${label}" ${saved ? 'disabled' : ''}><svg width="16" height="16" viewBox="0 0 24 24" fill="${saved ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9Z"/></svg></button>`;
}

/** The active overlays at the pin, each with the color that the map shows there. */
export function buildPinValuesHtml(values: PinValue[]): string {
  return values
    .map(
      ({ id, text, color }) => `
        <span class="pin-value" id="pin-value-${id}">
          <span class="pin-value-swatch" style="background:${color ?? 'transparent'}"></span>
          <span>${escapeHtml(LAYER_LEGENDS[id].title)}</span>
          <strong class="mono">${escapeHtml(text)}</strong>
        </span>`
    )
    .join('');
}

const pinValuesMount = (values: PinValue[]) =>
  `<div class="pin-values" id="pin-values">${buildPinValuesHtml(values)}</div>`;

/** Layers whose value at the pin is known. The point forecast does not repeat them. */
const knownIds = (values: PinValue[]) => values.filter((v) => v.isKnown).map((v) => v.id);

export function buildCompactInspectorHtml(
  data: PointInspection,
  season: SeasonMode,
  alreadyFav: boolean,
  values: PinValue[] = []
): string {
  const { dem, weather, avalanche, weatherLoading, placeName } = data;
  const title = placeName ?? 'Pinned location';
  const slopeColor = slopeAngleToHex(dem.slopeDeg);

  const avyBadgeHtml =
    season === 'winter' && avalanche && avalanche.maxLevel > 0
      ? (() => {
          const scale = EAWS_DANGER_SCALE[avalanche.maxLevel] ?? EAWS_DANGER_SCALE[0];
          return `<span class="inspector-compact-badge" style="background:${scale.color};color:${scale.text}">DL ${avalanche.maxLevel}</span>`;
        })()
      : '';

  const tempPart = knownIds(values).includes('temp')
    ? ''
    : weather
    ? ` · ${weather.temperatureC.toFixed(0)}°C`
    : weatherLoading
      ? ' · …'
      : '';

  return `
      <aside class="glass-card inspector-compact" id="point-inspector" data-expanded="false" aria-label="Pinned location summary">
        <button type="button" class="inspector-compact-trigger" id="inspector-expand-btn" aria-expanded="false" aria-label="Expand details for ${escapeHtml(title)}">
          <div class="inspector-compact-title-row">
            <span class="inspector-compact-title">${escapeHtml(title)}</span>
            ${data.zoneNow ? `<span class="inspector-compact-badge" id="inspector-zone-badge" style="background:${ZONE_COLORS[data.zoneNow.rule]};color:#0b0c0d">${ZONE_RULE_TEXT[data.zoneNow.rule]}</span>` : ''}
            ${avyBadgeHtml}
            <span class="inspector-compact-hint">${CHEVRON_DOWN_SVG}</span>
          </div>
          ${pinValuesMount(values)}
          <div class="inspector-compact-meta mono">
            ${Math.round(dem.elevation)} m · <span style="color:${slopeColor}">${dem.slopeDeg.toFixed(0)}°</span> ${escapeHtml(dem.aspectCardinal)}${tempPart}
          </div>
        </button>
        <div class="inspector-compact-actions">
          ${TOUR_BUTTON}
            ${favButton(alreadyFav)}
          <button type="button" class="icon-btn" id="inspector-close-btn" title="Clear pin" aria-label="Clear pin and close"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
        </div>
      </aside>
    `;
}

export function buildExpandedInspectorHtml(
  data: PointInspection,
  season: SeasonMode,
  alreadyFav: boolean,
  values: PinValue[] = []
): string {
  const { dem, weather, avalanche, slabs, weatherLoading, placeName } = data;
  const slopeColor = slopeAngleToHex(dem.slopeDeg);
  const windCard = weather ? aspectDegToCardinal(weather.windDirectionDeg) : '—';

  const known = new Set<LayerId>(knownIds(values));
  const forecastRow = (id: LayerId, label: string, value: string) =>
    known.has(id) ? '' : `<div class="kv-row"><span>${label}</span><span>${value}</span></div>`;

  const cloudOffsetHtml =
    weather && weather.cloudAltitudeM !== null
      ? `<div class="kv-row"><span>Cloud altitude</span><span>${Math.round(weather.cloudAltitudeM)} m</span></div>`
      : '';

  return `
      <aside class="glass-card drawer-panel" id="point-inspector" data-expanded="true" aria-label="Pinned location inspector">
        <div class="panel-header">
          <div class="truncate">
            <h2 class="panel-title truncate">${escapeHtml(placeName ?? 'Pinned location')}</h2>
            <div class="note">${dem.lat.toFixed(4)}°N, ${dem.lng.toFixed(4)}°E</div>
          </div>
          <div class="panel-actions">
            ${TOUR_BUTTON}
            ${SHARE_BUTTON}
            ${favButton(alreadyFav)}
            <button type="button" class="icon-btn" id="inspector-collapse-btn" aria-expanded="true" title="Collapse details" aria-label="Collapse location details">${CHEVRON_UP_SVG}</button>
            <button type="button" class="icon-btn" id="inspector-close-btn" title="Clear pin" aria-label="Clear pin and close"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
          </div>
        </div>

        <div class="panel-scroll">
          ${pinValuesMount(values)}
          <div class="panel-section metrics-grid">
            <div class="metric-box">
              <div class="metric-label">Elevation</div>
              <div class="metric-value">${Math.round(dem.elevation)} m</div>
            </div>
            <div class="metric-box">
              <div class="metric-label">Slope</div>
              <div class="metric-value" style="color:${slopeColor}">${dem.slopeDeg.toFixed(1)}°</div>
              <div class="metric-sub">${escapeHtml(slopeSteepnessLabel(dem.slopeDeg).replace(/ \(.*\)$/, ''))}</div>
            </div>
            <div class="metric-box">
              <div class="metric-label">Aspect</div>
              <div class="metric-value">${escapeHtml(dem.aspectCardinal)}</div>
              <div class="metric-sub">${Math.round(dem.aspectDeg)}°</div>
            </div>
          </div>

          ${renderStation(data.station)}
          ${renderHut(data.hut)}
          ${renderZones(data.zones ?? [])}
          <div class="panel-section">
            <p class="section-label">Conditions</p>
            ${data.day || data.sunMinutes ? buildDayChartHtml(data.day ?? [], weather ? Number(weather.time.slice(11, 13)) : -1, data.sunMinutes) : ''}
            ${
              weather
                ? `
              <div class="kv-grid">
                ${forecastRow('temp', 'Ground temp', `${weather.temperatureC.toFixed(1)} °C`)}
                ${forecastRow('precip', 'Precipitation', `${weather.precipMm.toFixed(1)} mm/h`)}
                ${forecastRow('wind', 'Wind', `${Math.round(weather.windSpeedKmh)} km/h ${escapeHtml(windCard)}`)}
                <div class="kv-row"><span>Gusts</span><span>${Math.round(weather.windGustsKmh)} km/h</span></div>
                <div class="kv-row"><span>Cloud cover</span><span>${Math.round(weather.cloudTotal)}%</span></div>
                ${cloudOffsetHtml || `<div class="kv-row"><span>0°C level</span><span>${Math.round(weather.freezingLevelM)} m</span></div>`}
                ${
                  season === 'winter'
                    ? `
                  ${forecastRow('snow-height', 'Snow height', `${Math.round(weather.snowDepthCm)} cm`)}
                  ${forecastRow('snow-quality', 'Snow quality', `${Math.round(weather.snowQuality)}/100 ${escapeHtml(weather.snowQualityLabel)}`)}
                  ${forecastRow('new-snow-24', 'New snow 24 h', `${weather.freshSnow24hCm.toFixed(0)} cm`)}
                  ${forecastRow('new-snow-72', 'New snow 72 h', `${weather.freshSnow72hCm.toFixed(0)} cm`)}
                  ${data.seenSnow ? forecastRow('satellite-snow', 'Seen by satellite', escapeHtml(seenSnowPinValue(data.seenSnow).text)) : ''}
                  <div class="kv-row"><span>Snow age</span><span>${Math.round(weather.snowAgeHours)} h</span></div>
                `
                    : ''
                }
              </div>
            `
                : `<p class="note">${weatherLoading ? 'Loading…' : 'Weather unavailable'}</p>`
            }
          </div>

          ${season === 'winter' ? renderSlabsSection(slabs) : ''}
          ${season === 'winter' ? renderOfficialBulletin(avalanche) : ''}
        </div>
      </aside>
    `;
}

export function buildInspectorMarkup(
  data: PointInspection,
  season: SeasonMode,
  expanded: boolean,
  alreadyFav: boolean,
  values: PinValue[] = []
): string {
  return expanded
    ? buildExpandedInspectorHtml(data, season, alreadyFav, values)
    : buildCompactInspectorHtml(data, season, alreadyFav, values);
}

export class InspectorCard {
  private readonly container: HTMLElement;
  private readonly callbacks: InspectorCallbacks;
  private expanded = false;
  private lastData: PointInspection | null = null;
  private lastSeason: SeasonMode = 'winter';
  private values: PinValue[] = [];

  constructor(container: HTMLElement, callbacks: InspectorCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  isExpanded(): boolean {
    return this.expanded;
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded;
    if (this.lastData && this.container.querySelector('#point-inspector')) {
      this.render(this.lastData, this.lastSeason);
    }
  }

  /** Follows the map and the time slider, so it replaces only the values unless the card's rows change. */
  setValues(values: PinValue[]): void {
    const before = this.values;
    this.values = values;
    const mount = this.container.querySelector<HTMLElement>('#pin-values');
    if (!mount || !this.lastData) return;
    if (knownIds(before).join() !== knownIds(values).join()) {
      this.render(this.lastData, this.lastSeason);
      return;
    }
    const html = buildPinValuesHtml(values);
    if (html !== buildPinValuesHtml(before)) mount.innerHTML = html;
  }

  hide(): void {
    const el = this.container.querySelector('#point-inspector');
    el?.remove();
  }

  reset(): void {
    this.expanded = false;
    this.lastData = null;
    this.hide();
  }

  render(data: PointInspection, season: SeasonMode): void {
    this.lastData = data;
    this.lastSeason = season;
    const alreadyFav = this.callbacks.isFavorited(data.dem.lng, data.dem.lat);

    replacePanel(
      this.container,
      buildInspectorMarkup(data, season, this.expanded, alreadyFav, this.values)
    );

    if (this.expanded) {
      this.container
        .querySelector<HTMLButtonElement>('#inspector-collapse-btn')
        ?.addEventListener('click', () => {
          this.expanded = false;
          this.render(data, season);
        });
    } else {
      this.container
        .querySelector<HTMLButtonElement>('#inspector-expand-btn')
        ?.addEventListener('click', () => {
          this.expanded = true;
          this.render(data, season);
        });
    }

    this.container
      .querySelector<HTMLButtonElement>('#inspector-close-btn')!
      .addEventListener('click', () => {
        this.reset();
        this.callbacks.onClose();
      });

    this.container
      .querySelector<HTMLButtonElement>('#inspector-tour-btn')
      ?.addEventListener('click', () => this.callbacks.onPlanTour(data));
    for (const btn of this.container.querySelectorAll<HTMLButtonElement>('.day-hour')) {
      btn.addEventListener('click', () => this.callbacks.onPickHour(Number(btn.dataset.hour)));
    }

    this.container.querySelector<HTMLButtonElement>('#inspector-share-btn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      if (!(await this.callbacks.onShare(data).catch(() => false))) return;
      btn.classList.add('done');
      btn.title = 'Link copied';
      btn.setAttribute('aria-label', 'Link copied');
      window.setTimeout(() => {
        btn.classList.remove('done');
        btn.title = 'Share this place';
        btn.setAttribute('aria-label', 'Share this place');
      }, 2000);
    });

    const favBtn = this.container.querySelector<HTMLButtonElement>('#inspector-fav-btn');
    favBtn?.addEventListener('click', () => {
      this.callbacks.onAddFavorite(data);
    });
  }
}
