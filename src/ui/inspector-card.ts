import { EAWS_DANGER_SCALE, slopeAngleToHex, slopeSteepnessLabel } from '../config/scales';
import { aspectDegToCardinal } from '../data/dem';
import type { AvalancheRegionData, PointInspection } from '../types';

const ROSE_SECTORS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'] as const;

function buildAspectRoseSvg(activeAspects: string[], fillColor: string): string {
  const active = new Set(activeAspects.map((a) => a.toUpperCase()));
  const cx = 34;
  const cy = 34;
  const rInner = 8;
  const rOuter = 24;

  const wedges = ROSE_SECTORS.map((dir, i) => {
    const centerDeg = i * 45 - 90; // SVG 0 deg is East -> shift N to -90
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

    const isHot = active.has(dir);
    const fill = isHot ? fillColor : '#e2e8f0';
    return `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${rOuter} ${rOuter} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)} L ${x3.toFixed(1)} ${y3.toFixed(1)} A ${rInner} ${rInner} 0 0 0 ${x4.toFixed(1)} ${y4.toFixed(1)} Z" fill="${fill}" stroke="#ffffff" stroke-width="1"/>`;
  }).join('');

  return `
    <svg class="aspect-rose" viewBox="0 0 68 68" aria-label="Critical avalanche aspects rose">
      <circle cx="${cx}" cy="${cy}" r="${rOuter + 1}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="0.75"/>
      ${wedges}
      <text x="${cx}" y="8" text-anchor="middle" font-size="7" font-weight="700" fill="#334155">N</text>
      <text x="${cx}" y="66" text-anchor="middle" font-size="7" font-weight="700" fill="#64748b">S</text>
      <text x="63" y="${cy + 2.5}" text-anchor="middle" font-size="7" font-weight="700" fill="#64748b">E</text>
      <text x="5" y="${cy + 2.5}" text-anchor="middle" font-size="7" font-weight="700" fill="#64748b">W</text>
    </svg>
  `;
}

function renderAvalancheSection(avy: AvalancheRegionData | null): string {
  if (!avy) {
    return `
      <div class="inspector-section">
        <p class="section-label">Avalanche Bulletin</p>
        <p class="avy-highlights">Outside EAWS micro-region coverage or bulletin still loading.</p>
      </div>
    `;
  }

  const scale = EAWS_DANGER_SCALE[avy.maxLevel] ?? EAWS_DANGER_SCALE[0];
  const ratingsHtml = avy.ratings
    .map((r) => {
      let band = 'All elevations';
      if (r.lowerBound && r.upperBound) band = `${r.lowerBound}–${r.upperBound} m`;
      else if (r.lowerBound) band = r.lowerBound === 'treeline' ? 'Above treeline' : `> ${r.lowerBound} m`;
      else if (r.upperBound) band = r.upperBound === 'treeline' ? 'Below treeline' : `< ${r.upperBound} m`;
      return `<div style="font-size:11px;color:var(--ink-secondary)"><strong>${r.level || '—'}</strong> · ${band}</div>`;
    })
    .join('');

  const problemsHtml = avy.problems.length
    ? `<div class="avy-problems">${avy.problems
        .slice(0, 4)
        .map((p) => `<span class="avy-problem-tag">${p.label}</span>`)
        .join('')}</div>`
    : '';

  return `
    <div class="inspector-section">
      <p class="section-label">Avalanche Bulletin · ${avy.regionName}</p>
      <div class="avy-banner" style="background:${scale.color};color:${scale.text}">
        <span>${avy.dangerLabel}</span>
        <span class="mono" style="font-size:10.5px">${avy.regionId}</span>
      </div>
      <div class="avy-detail-row">
        ${buildAspectRoseSvg(avy.criticalAspects, avy.maxLevel >= 1 ? scale.color : '#cbd5e1')}
        <div style="flex:1;min-width:0">
          ${ratingsHtml || '<div style="font-size:11px;color:var(--ink-muted)">No elevation split published</div>'}
          ${avy.bulletinDate ? `<div style="font-size:10px;color:var(--ink-muted);margin-top:3px">Issued ${avy.bulletinDate}</div>` : ''}
        </div>
      </div>
      ${problemsHtml}
      ${avy.highlights ? `<p class="avy-highlights">${avy.highlights}</p>` : ''}
      <a class="avy-link" href="${avy.providerUrl}" target="_blank" rel="noopener noreferrer">Official bulletin: ${avy.providerName} ↗</a>
    </div>
  `;
}

export class InspectorCard {
  private readonly root: HTMLElement;
  private readonly onClose: () => void;

  constructor(container: HTMLElement, onClose: () => void) {
    this.onClose = onClose;
    this.root = document.createElement('aside');
    this.root.className = 'glass-panel inspector-card hidden';
    this.root.id = 'point-inspector';
    this.root.setAttribute('aria-label', 'Mountain face inspection');
    container.appendChild(this.root);
  }

  hide(): void {
    this.root.classList.add('hidden');
  }

  render(data: PointInspection): void {
    const { dem, weather, avalanche, weatherLoading } = data;
    const slopeColor = slopeAngleToHex(dem.slopeDeg);
    const windCardinal = weather ? aspectDegToCardinal(weather.windDirectionDeg) : '—';

    this.root.innerHTML = `
      <div class="inspector-header">
        <div>
          <h2 class="inspector-title">Face &amp; Point Inspector</h2>
          <div class="inspector-coords">${dem.lat.toFixed(4)}°N, ${dem.lng.toFixed(4)}°E</div>
        </div>
        <button type="button" class="icon-close-btn" id="inspector-close-btn" aria-label="Close inspector">&times;</button>
      </div>

      <div class="metrics-grid">
        <div class="metric-box">
          <div class="metric-label">Elevation</div>
          <div class="metric-value">${Math.round(dem.elevation)} m</div>
          <div class="metric-sub">DEM Terrain</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">Slope</div>
          <div class="metric-value" style="color:${slopeColor}">${dem.slopeDeg.toFixed(1)}°</div>
          <div class="metric-sub">${slopeSteepnessLabel(dem.slopeDeg)}</div>
        </div>
        <div class="metric-box">
          <div class="metric-label">Aspect</div>
          <div class="metric-value">${dem.aspectCardinal}</div>
          <div class="metric-sub">${Math.round(dem.aspectDeg)}°</div>
        </div>
      </div>

      <div class="inspector-section">
        <p class="section-label">Weather Forecast ${weatherLoading ? '· Updating…' : ''}</p>
        ${
          weather
            ? `
          <div class="weather-kv-grid">
            <div class="kv-row"><span>Snow depth</span><span>${Math.round(weather.snowDepthCm)} cm</span></div>
            <div class="kv-row"><span>Temp (2m)</span><span>${weather.temperatureC.toFixed(1)} °C</span></div>
            <div class="kv-row"><span>Wind 10m</span><span>${Math.round(weather.windSpeedKmh)} km/h ${windCardinal}</span></div>
            <div class="kv-row"><span>Gusts</span><span>${Math.round(weather.windGustsKmh)} km/h</span></div>
            <div class="kv-row"><span>Clouds (All)</span><span>${Math.round(weather.cloudTotal)}%</span></div>
            <div class="kv-row"><span>0°C level</span><span>${Math.round(weather.freezingLevelM)} m</span></div>
          </div>
          <div style="font-size:10.5px;color:var(--ink-muted);margin-top:5px" class="mono">
            Cloud layers: L ${Math.round(weather.cloudLow)}% · M ${Math.round(weather.cloudMid)}% · H ${Math.round(weather.cloudHigh)}%
          </div>
        `
            : `<p class="avy-highlights">Loading local Open-Meteo conditions…</p>`
        }
      </div>

      ${renderAvalancheSection(avalanche)}
    `;

    this.root.classList.remove('hidden');
    this.root.querySelector<HTMLButtonElement>('#inspector-close-btn')!.addEventListener('click', () => {
      this.hide();
      this.onClose();
    });
  }
}
