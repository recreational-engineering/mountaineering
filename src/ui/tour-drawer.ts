import { slopeAngleToHex } from '../config/scales';
import { formatDuration } from '../tour/planner';
import type { TourProfilePoint, TourStats, TourWaypoint } from '../types';

export interface TourDrawerCallbacks {
  onUndo: () => void;
  onClear: () => void;
  onExportGpx: () => void;
  onHoverProfile: (pt: TourProfilePoint | null) => void;
}

export class TourDrawer {
  private readonly root: HTMLElement;
  private readonly callbacks: TourDrawerCallbacks;
  private currentProfile: TourProfilePoint[] = [];

  constructor(container: HTMLElement, callbacks: TourDrawerCallbacks) {
    this.callbacks = callbacks;
    this.root = document.createElement('section');
    this.root.className = 'glass-panel tour-drawer hidden';
    this.root.id = 'tour-drawer';
    this.root.setAttribute('aria-label', 'Tour planner');
    container.appendChild(this.root);
  }

  render(planMode: boolean, waypoints: TourWaypoint[], profile: TourProfilePoint[], stats: TourStats): void {
    this.currentProfile = profile;

    if (!planMode && waypoints.length === 0) {
      this.root.classList.add('hidden');
      return;
    }

    const hasPts = waypoints.length > 0;
    const hasLine = profile.length >= 2;

    this.root.innerHTML = `
      <div class="tour-header">
        <div class="tour-title-group">
          <h2 class="tour-title">Tour Planner</h2>
          <span class="tour-hint">${
            planMode
              ? 'Click on the map to add waypoints'
              : `${waypoints.length} waypoint${waypoints.length === 1 ? '' : 's'}`
          }</span>
        </div>
        <div class="tour-actions">
          <button type="button" class="mini-btn" id="tour-undo-btn" ${hasPts ? '' : 'disabled'}>Undo</button>
          <button type="button" class="mini-btn danger" id="tour-clear-btn" ${hasPts ? '' : 'disabled'}>Clear</button>
          <button type="button" class="mini-btn primary" id="tour-export-btn" ${hasPts ? '' : 'disabled'}>Export GPX</button>
        </div>
      </div>

      ${
        hasPts
          ? `
        <div class="tour-stats-row">
          <div class="tour-stat">
            <span class="tour-stat-label">Distance</span>
            <span class="tour-stat-value">${stats.distanceKm.toFixed(2)} km</span>
          </div>
          <div class="tour-stat">
            <span class="tour-stat-label">Ascent</span>
            <span class="tour-stat-value">+${stats.ascentM} m</span>
          </div>
          <div class="tour-stat">
            <span class="tour-stat-label">Descent</span>
            <span class="tour-stat-value">-${stats.descentM} m</span>
          </div>
          <div class="tour-stat">
            <span class="tour-stat-label">Max Elev</span>
            <span class="tour-stat-value">${stats.maxElevationM} m</span>
          </div>
          <div class="tour-stat">
            <span class="tour-stat-label">Max Slope</span>
            <span class="tour-stat-value" style="color:${slopeAngleToHex(stats.maxSlopeDeg)}">${stats.maxSlopeDeg.toFixed(1)}°</span>
          </div>
          <div class="tour-stat">
            <span class="tour-stat-label">≥30° Terrain</span>
            <span class="tour-stat-value">${stats.steepPercent30}%</span>
          </div>
          <div class="tour-stat">
            <span class="tour-stat-label">Est. Time</span>
            <span class="tour-stat-value">${formatDuration(stats.estimatedMinutes)}</span>
          </div>
        </div>
      `
          : ''
      }

      ${hasLine ? this.buildProfileSvg(profile) : ''}
    `;

    this.root.classList.remove('hidden');

    this.root.querySelector<HTMLButtonElement>('#tour-undo-btn')!.addEventListener('click', () => {
      this.callbacks.onUndo();
    });
    this.root.querySelector<HTMLButtonElement>('#tour-clear-btn')!.addEventListener('click', () => {
      this.callbacks.onClear();
    });
    this.root.querySelector<HTMLButtonElement>('#tour-export-btn')!.addEventListener('click', () => {
      this.callbacks.onExportGpx();
    });

    if (hasLine) {
      this.bindProfileHover();
    }
  }

  private buildProfileSvg(profile: TourProfilePoint[]): string {
    const W = 680;
    const H = 104;
    const padL = 42;
    const padR = 12;
    const padT = 10;
    const padB = 20;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const totalDist = Math.max(1, profile[profile.length - 1].distanceM);
    let minEle = Infinity;
    let maxEle = -Infinity;
    for (const p of profile) {
      if (p.elevation < minEle) minEle = p.elevation;
      if (p.elevation > maxEle) maxEle = p.elevation;
    }
    const span = Math.max(60, maxEle - minEle);
    const yMin = minEle - span * 0.08;
    const yMax = maxEle + span * 0.1;

    const sx = (d: number) => padL + (d / totalDist) * plotW;
    const sy = (e: number) => padT + (1 - (e - yMin) / (yMax - yMin)) * plotH;

    // Area fill path
    const areaPts = profile.map((p) => `${sx(p.distanceM).toFixed(1)},${sy(p.elevation).toFixed(1)}`).join(' ');
    const baseLineY = (padT + plotH).toFixed(1);
    const firstX = sx(profile[0].distanceM).toFixed(1);
    const lastX = sx(profile[profile.length - 1].distanceM).toFixed(1);
    const areaPath = `M ${firstX},${baseLineY} L ${areaPts} L ${lastX},${baseLineY} Z`;

    // Slope-colored line segments
    const segments: string[] = [];
    for (let i = 1; i < profile.length; i++) {
      const a = profile[i - 1];
      const b = profile[i];
      const color = slopeAngleToHex(Math.max(a.slopeDeg, b.slopeDeg));
      segments.push(
        `<line x1="${sx(a.distanceM).toFixed(1)}" y1="${sy(a.elevation).toFixed(1)}" x2="${sx(b.distanceM).toFixed(1)}" y2="${sy(b.elevation).toFixed(1)}" stroke="${color}" stroke-width="2.6" stroke-linecap="round"/>`
      );
    }

    const midEle = Math.round((minEle + maxEle) / 2);

    return `
      <div class="profile-container" id="profile-container">
        <svg class="profile-svg" id="tour-profile-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Tour elevation and slope profile">
          <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="#e2e8f0" stroke-width="1"/>
          <line x1="${padL}" y1="${(padT + plotH / 2).toFixed(1)}" x2="${W - padR}" y2="${(padT + plotH / 2).toFixed(1)}" stroke="#e2e8f0" stroke-dasharray="3 3" stroke-width="1"/>
          <line x1="${padL}" y1="${baseLineY}" x2="${W - padR}" y2="${baseLineY}" stroke="#cbd5e1" stroke-width="1"/>

          <path d="${areaPath}" fill="rgba(3,105,161,0.12)"/>
          ${segments.join('')}

          <line id="profile-hover-line" x1="0" y1="${padT}" x2="0" y2="${baseLineY}" stroke="#0f172a" stroke-width="1" stroke-dasharray="2 2" opacity="0"/>
          <circle id="profile-hover-dot" cx="0" cy="0" r="4" fill="#f97316" stroke="#fff" stroke-width="1.5" opacity="0"/>

          <text x="${padL - 5}" y="${padT + 4}" text-anchor="end" font-size="9" font-family="JetBrains Mono, monospace" fill="#64748b">${Math.round(maxEle)}</text>
          <text x="${padL - 5}" y="${(padT + plotH / 2 + 3).toFixed(1)}" text-anchor="end" font-size="9" font-family="JetBrains Mono, monospace" fill="#64748b">${midEle}</text>
          <text x="${padL - 5}" y="${baseLineY}" text-anchor="end" font-size="9" font-family="JetBrains Mono, monospace" fill="#64748b">${Math.round(minEle)}</text>
          <text x="${padL}" y="${H - 4}" text-anchor="start" font-size="9" font-family="JetBrains Mono, monospace" fill="#64748b">0 km</text>
          <text x="${W - padR}" y="${H - 4}" text-anchor="end" font-size="9" font-family="JetBrains Mono, monospace" fill="#64748b">${(totalDist / 1000).toFixed(2)} km</text>
        </svg>
        <div class="profile-tooltip hidden" id="profile-tooltip"></div>
      </div>
    `;
  }

  private bindProfileHover(): void {
    const svg = this.root.querySelector<SVGSVGElement>('#tour-profile-svg');
    const line = this.root.querySelector<SVGLineElement>('#profile-hover-line');
    const dot = this.root.querySelector<SVGCircleElement>('#profile-hover-dot');
    const tooltip = this.root.querySelector<HTMLElement>('#profile-tooltip');
    if (!svg || !line || !dot || !tooltip) return;

    const W = 680;
    const H = 104;
    const padL = 42;
    const padR = 12;
    const padT = 10;
    const padB = 20;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const totalDist = Math.max(1, this.currentProfile[this.currentProfile.length - 1].distanceM);

    let minEle = Infinity;
    let maxEle = -Infinity;
    for (const p of this.currentProfile) {
      if (p.elevation < minEle) minEle = p.elevation;
      if (p.elevation > maxEle) maxEle = p.elevation;
    }
    const span = Math.max(60, maxEle - minEle);
    const yMin = minEle - span * 0.08;
    const yMax = maxEle + span * 0.1;

    svg.addEventListener('pointermove', (e) => {
      const rect = svg.getBoundingClientRect();
      const relX = ((e.clientX - rect.left) / rect.width) * W;
      const t = Math.max(0, Math.min(1, (relX - padL) / plotW));
      const targetDist = t * totalDist;

      let best = this.currentProfile[0];
      let bestDiff = Infinity;
      for (const p of this.currentProfile) {
        const diff = Math.abs(p.distanceM - targetDist);
        if (diff < bestDiff) {
          bestDiff = diff;
          best = p;
        }
      }

      const x = padL + (best.distanceM / totalDist) * plotW;
      const y = padT + (1 - (best.elevation - yMin) / (yMax - yMin)) * plotH;
      line.setAttribute('x1', x.toFixed(1));
      line.setAttribute('x2', x.toFixed(1));
      line.setAttribute('opacity', '1');
      dot.setAttribute('cx', x.toFixed(1));
      dot.setAttribute('cy', y.toFixed(1));
      dot.setAttribute('opacity', '1');

      tooltip.textContent = `${(best.distanceM / 1000).toFixed(2)} km · ${Math.round(best.elevation)} m · ${best.slopeDeg.toFixed(1)}°`;
      tooltip.classList.remove('hidden');
      this.callbacks.onHoverProfile(best);
    });

    svg.addEventListener('pointerleave', () => {
      line.setAttribute('opacity', '0');
      dot.setAttribute('opacity', '0');
      tooltip.classList.add('hidden');
      this.callbacks.onHoverProfile(null);
    });
  }
}
