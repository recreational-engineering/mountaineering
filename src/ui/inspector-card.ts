import { EAWS_DANGER_SCALE, slopeAngleToHex, slopeSteepnessLabel } from '../config/scales';
import { aspectDegToCardinal } from '../data/dem';
import type { AvalancheRegionData, PointInspection, SeasonMode, SlabsBreakdown } from '../types';
import { escapeHtml, sanitizeHttpUrl } from '../utils/html';

export interface InspectorCallbacks {
  onClose: () => void;
  onAddFavorite: (inspection: PointInspection) => void;
  isFavorited: (lng: number, lat: number) => boolean;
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
    const fill = active.has(dir) ? fillColor : '#e2e8f0';
    return `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rOuter} ${rOuter} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${x3.toFixed(1)} ${y3.toFixed(1)} A ${rInner} ${rInner} 0 0 0 ${x4.toFixed(1)} ${y4.toFixed(1)} Z" fill="${fill}" stroke="#ffffff" stroke-width="1"/>`;
  }).join('');

  return `
    <svg class="aspect-rose" viewBox="0 0 62 62" aria-label="Critical avalanche aspects rose">
      <circle cx="${cx}" cy="${cy}" r="${rOuter + 1}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="0.75"/>
      ${wedges}
      <text x="${cx}" y="7.5" text-anchor="middle" font-size="6.8" font-weight="700" fill="#334155">N</text>
      <text x="${cx}" y="60.5" text-anchor="middle" font-size="6.8" font-weight="700" fill="#64748b">S</text>
      <text x="58" y="${cy + 2}" text-anchor="middle" font-size="6.8" font-weight="700" fill="#64748b">E</text>
      <text x="4" y="${cy + 2}" text-anchor="middle" font-size="6.8" font-weight="700" fill="#64748b">W</text>
    </svg>
  `;
}

function renderSlabsSection(slabs: SlabsBreakdown | null): string {
  if (!slabs) return '';

  const tierColors: Record<SlabsBreakdown['tier'], { bg: string; fg: string; label: string }> = {
    lower: { bg: '#dcfce7', fg: '#166534', label: 'Lower Exposure' },
    elevated: { bg: '#fef3c7', fg: '#92400e', label: 'Elevated Exposure' },
    high: { bg: '#fee2e2', fg: '#991b1b', label: 'High Exposure' },
    extreme: { bg: '#7f1d1d', fg: '#ffffff', label: 'Extreme Hazard (DL 5)' },
    unavailable: { bg: '#e2e8f0', fg: '#334155', label: 'Bulletin Unavailable' },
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
    ? `<div style="display:flex;flex-direction:column;gap:4px;margin-top:6px">
        ${slabs.warningFlags
          .map(
            (f) =>
              `<div class="warning-flag ${f.severity === 'high' ? 'high' : ''}"><strong>⚠ ${escapeHtml(f.label)}:</strong> ${escapeHtml(f.detail)}</div>`
          )
          .join('')}
      </div>`
    : '';

  return `
    <div class="section-divider">
      <p class="section-label">SLABS-1LR Exposure Aid (White-Box)</p>
      <div class="avy-banner" style="background:${badge.bg};color:${badge.fg}">
        <span>${escapeHtml(badge.label)}</span>
        <span class="mono" style="font-size:10.5px">${slabs.available ? `${Math.round(slabs.exposureScore * 100)}%` : 'N/A'}</span>
      </div>
      ${
        slabs.available
          ? `
        <div class="kv-grid" style="margin-top:6px">
          <div class="kv-row"><span>MSA40 (85th)</span><span>${slabs.msa40Deg.toFixed(1)}°</span></div>
          <div class="kv-row"><span>Local slope</span><span>${slabs.localSlopeDeg.toFixed(1)}°</span></div>
          <div class="kv-row"><span>Bulletin DL</span><span>${slabs.dangerLevel}${dlSub} (eff ${slabs.effectiveDL.toFixed(1)})</span></div>
          <div class="kv-row"><span>Crit. elev</span><span>${escapeHtml(ceLabel)}</span></div>
          <div class="kv-row"><span>DCE offset</span><span>${dceSign}${Math.round(slabs.dceM)} m</span></div>
          <div class="kv-row"><span>Aspect AOF</span><span>${Math.round(slabs.aof * 100)}%</span></div>
          <div class="kv-row"><span>Snowline mask</span><span>${Math.round(slabs.snowlineMaskFactor * 100)}%</span></div>
          <div class="kv-row"><span>DEM res.</span><span>~${slabs.demResolutionM.toFixed(1)} m/px</span></div>
        </div>
      `
          : `<p style="margin:6px 0 0;font-size:11px;color:var(--ink-muted)">No active official bulletin available for this location.</p>`
      }
      ${flagsHtml}
      <div class="safety-note" style="margin-top:6px">
        <strong>Planning exposure aid only (never "safe"; green/uncolored ≠ safe).</strong>
        Does not model overhead runout zones, remote triggering, local weak snowpack layers, or terrain traps.
      </div>
      ${
        safeUrl
          ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin-top:5px;font-size:11px;font-weight:600;color:var(--accent)">Official report: ${escapeHtml(slabs.providerName ?? 'EAWS')} ↗</a>`
          : ''
      }
    </div>
  `;
}

function renderOfficialBulletin(avy: AvalancheRegionData | null): string {
  if (!avy) {
    return `
      <div class="section-divider">
        <p class="section-label">Official Avalanche Report</p>
        <p style="margin:0;font-size:11px;color:var(--ink-muted)">Outside EAWS micro-region coverage or bulletin still loading.</p>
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
      return `<div style="font-size:10.5px;color:var(--ink-2)"><strong>DL ${r.level || '—'}</strong> · ${escapeHtml(band)}${escapeHtml(period)}</div>`;
    })
    .join('');

  const problemsHtml = avy.problems.length
    ? `<div class="tag-row" style="margin-top:5px">${avy.problems
        .slice(0, 4)
        .map((p) => `<span class="tag-chip">${escapeHtml(p.label)}</span>`)
        .join('')}</div>`
    : '';

  return `
    <div class="section-divider">
      <p class="section-label">Official Bulletin · ${escapeHtml(avy.regionName)}</p>
      <div class="avy-banner" style="background:${scale.color};color:${scale.text}">
        <span>${escapeHtml(avy.dangerLabel)}</span>
        <span class="mono" style="font-size:10px">${escapeHtml(avy.regionId)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:8px;margin-top:6px">
        ${buildAspectRoseSvg(avy.criticalAspects, avy.maxLevel >= 1 ? scale.color : '#cbd5e1')}
        <div style="flex:1;min-width:0">
          ${ratingsHtml || '<div style="font-size:10.5px;color:var(--ink-muted)">No elevation split</div>'}
          ${avy.bulletinDate ? `<div style="font-size:10px;color:var(--ink-muted);margin-top:2px">Issued ${escapeHtml(avy.bulletinDate)}</div>` : ''}
        </div>
      </div>
      ${problemsHtml}
      ${avy.highlights ? `<p style="margin:5px 0 0;font-size:11px;color:var(--ink-2)">${escapeHtml(avy.highlights)}</p>` : ''}
      ${
        safeUrl
          ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;margin-top:5px;font-size:11px;font-weight:600;color:var(--accent)">${escapeHtml(avy.providerName)} ↗</a>`
          : ''
      }
    </div>
  `;
}

const CHEVRON_DOWN_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;
const CHEVRON_UP_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>`;

export function buildCompactInspectorHtml(
  data: PointInspection,
  season: SeasonMode,
  alreadyFav: boolean
): string {
  const { dem, weather, avalanche, weatherLoading, placeName } = data;
  const title = placeName ?? 'Pinned Location';
  const slopeColor = slopeAngleToHex(dem.slopeDeg);

  const avyBadgeHtml =
    season === 'winter' && avalanche && avalanche.maxLevel > 0
      ? (() => {
          const scale = EAWS_DANGER_SCALE[avalanche.maxLevel] ?? EAWS_DANGER_SCALE[0];
          return `<span class="inspector-compact-badge" style="background:${scale.color};color:${scale.text}">DL ${avalanche.maxLevel}</span>`;
        })()
      : '';

  const tempPart = weather
    ? ` · ${weather.groundTempC.toFixed(0)}°C`
    : weatherLoading
      ? ' · …'
      : '';

  return `
      <aside class="glass-card inspector-compact" id="point-inspector" data-expanded="false" aria-label="Pinned location summary">
        <button type="button" class="inspector-compact-trigger" id="inspector-expand-btn" aria-expanded="false" aria-label="Expand details for ${escapeHtml(title)}">
          <div class="inspector-compact-title-row">
            <span class="inspector-compact-title">${escapeHtml(title)}</span>
            ${avyBadgeHtml}
            <span class="inspector-compact-hint">Details ${CHEVRON_DOWN_SVG}</span>
          </div>
          <div class="inspector-compact-meta mono">
            ${Math.round(dem.elevation)} m · <span style="color:${slopeColor}">${dem.slopeDeg.toFixed(0)}°</span> ${escapeHtml(dem.aspectCardinal)}${tempPart}
          </div>
        </button>
        <div class="inspector-compact-actions">
          <button type="button" class="icon-btn inspector-fav-icon${alreadyFav ? ' saved' : ''}" id="inspector-fav-btn" title="${alreadyFav ? 'Saved in favorites' : 'Add to favorites'}" aria-label="${alreadyFav ? 'Saved in favorites' : 'Add to favorites'}" ${alreadyFav ? 'disabled' : ''}>
            ${alreadyFav ? '★' : '☆'}
          </button>
          <button type="button" class="icon-btn" id="inspector-close-btn" title="Clear pin" aria-label="Clear pin and close">&times;</button>
        </div>
      </aside>
    `;
}

export function buildExpandedInspectorHtml(
  data: PointInspection,
  season: SeasonMode,
  alreadyFav: boolean
): string {
  const { dem, weather, avalanche, slabs, weatherLoading, placeName } = data;
  const slopeColor = slopeAngleToHex(dem.slopeDeg);
  const windCard = weather ? aspectDegToCardinal(weather.windDirectionDeg) : '—';

  const cloudOffsetHtml =
    weather && weather.cloudAltitudeM !== null && weather.cloudOffsetFromPinM !== null
      ? `<div class="kv-row"><span>Cloud alt</span><span>${Math.round(weather.cloudAltitudeM)} m (${weather.cloudOffsetFromPinM >= 0 ? '+' : ''}${Math.round(weather.cloudOffsetFromPinM)} m)</span></div>`
      : '';

  return `
      <aside class="glass-card drawer-panel" id="point-inspector" data-expanded="true" aria-label="Pinned location inspector">
        <div class="panel-header">
          <div style="min-width:0">
            <h2 class="panel-title" style="text-transform:none;letter-spacing:0;color:var(--ink)">${escapeHtml(placeName ?? 'Pinned Location')}</h2>
            <div class="mono" style="font-size:10px;color:var(--ink-muted)">${dem.lat.toFixed(4)}°N, ${dem.lng.toFixed(4)}°E</div>
          </div>
          <div style="display:flex;align-items:center;gap:4px">
            <button type="button" class="btn${alreadyFav ? '' : ' primary'}" id="inspector-fav-btn" ${alreadyFav ? 'disabled' : ''}>
              ${alreadyFav ? '★ Saved' : '☆ Favorite'}
            </button>
            <button type="button" class="icon-btn" id="inspector-collapse-btn" aria-expanded="true" title="Collapse details" aria-label="Collapse location details">${CHEVRON_UP_SVG}</button>
            <button type="button" class="icon-btn" id="inspector-close-btn" title="Clear pin" aria-label="Clear pin and close">&times;</button>
          </div>
        </div>

        <div class="panel-scroll">
          <div class="metrics-grid">
            <div class="metric-box">
              <div class="metric-label">Elevation</div>
              <div class="metric-value">${Math.round(dem.elevation)} m</div>
              <div class="metric-sub">DEM Ground</div>
            </div>
            <div class="metric-box">
              <div class="metric-label">Slope</div>
              <div class="metric-value" style="color:${slopeColor}">${dem.slopeDeg.toFixed(1)}°</div>
              <div class="metric-sub">${escapeHtml(slopeSteepnessLabel(dem.slopeDeg))}</div>
            </div>
            <div class="metric-box">
              <div class="metric-label">Aspect</div>
              <div class="metric-value">${escapeHtml(dem.aspectCardinal)}</div>
              <div class="metric-sub">${Math.round(dem.aspectDeg)}°</div>
            </div>
          </div>

          <div class="section-divider">
            <p class="section-label">Conditions ${weatherLoading ? '· Updating…' : ''}</p>
            ${
              weather
                ? `
              <div class="kv-grid">
                <div class="kv-row"><span>Ground temp</span><span>${weather.groundTempC.toFixed(1)} °C</span></div>
                <div class="kv-row"><span>Precip</span><span>${weather.precipMm.toFixed(1)} mm/h</span></div>
                <div class="kv-row"><span>Wind 10m</span><span>${Math.round(weather.windSpeedKmh)} km/h ${escapeHtml(windCard)}</span></div>
                <div class="kv-row"><span>Gusts</span><span>${Math.round(weather.windGustsKmh)} km/h</span></div>
                <div class="kv-row"><span>Cloud cover</span><span>${Math.round(weather.cloudTotal)}%</span></div>
                ${cloudOffsetHtml || `<div class="kv-row"><span>0°C level</span><span>${Math.round(weather.freezingLevelM)} m</span></div>`}
                ${
                  season === 'winter'
                    ? `
                  <div class="kv-row"><span>Snow height</span><span>${Math.round(weather.snowDepthCm)} cm</span></div>
                  <div class="kv-row"><span>Snow quality</span><span>${Math.round(weather.snowQuality)}/100</span></div>
                `
                    : ''
                }
              </div>
              ${
                season === 'winter'
                  ? `<div class="mono" style="font-size:10px;color:var(--ink-muted);margin-top:4px">
                      ${escapeHtml(weather.snowQualityLabel)} · Fresh 24h: ${weather.freshSnow24hCm.toFixed(0)} cm · Age: ${Math.round(weather.snowAgeHours)}h
                    </div>`
                  : ''
              }
            `
                : `<p style="margin:0;font-size:11px;color:var(--ink-muted)">Loading Open-Meteo conditions…</p>`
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
  alreadyFav: boolean
): string {
  return expanded
    ? buildExpandedInspectorHtml(data, season, alreadyFav)
    : buildCompactInspectorHtml(data, season, alreadyFav);
}

export class InspectorCard {
  private readonly container: HTMLElement;
  private readonly callbacks: InspectorCallbacks;
  private expanded = false;
  private lastData: PointInspection | null = null;
  private lastSeason: SeasonMode = 'winter';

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

    this.container.innerHTML = buildInspectorMarkup(data, season, this.expanded, alreadyFav);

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

    const favBtn = this.container.querySelector<HTMLButtonElement>('#inspector-fav-btn');
    favBtn?.addEventListener('click', () => {
      this.callbacks.onAddFavorite(data);
    });
  }
}
