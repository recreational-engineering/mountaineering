import { ALL_TOUR_ATTRIBUTES } from '../config/alps';
import { slopeAngleToHex } from '../config/scales';
import { computeTourStats, formatDuration } from '../tour/planner';
import type {
  OfflineDownloadProgress,
  OfflineMapPack,
  SavedTour,
  SeasonMode,
  TourAttribute,
  TourProfilePoint,
  TourScore,
  TourWaypoint,
} from '../types';
import { escapeHtml } from '../utils/html';

export interface TourPanelCallbacks {
  onClose: () => void;
  onToggleFilter: (attr: TourAttribute) => void;
  onSelectTour: (tour: SavedTour) => void;
  onDeleteTour: (tourId: string) => void;
  onImportGpxFile: (xml: string, filename: string) => void;
  onExportTourGpx: (tour: SavedTour) => void;
  onDownloadTourOffline: (tour: SavedTour) => void;
  onDeleteTourOffline: (packId: string) => void;
  onStartDrawTour: () => void;
  onCancelDrawTour: () => void;
  onUndoDrawPoint: () => void;
  onSaveDrawnTour: (name: string, attributes: TourAttribute[]) => void;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildMiniProfileSvg(profile: TourProfilePoint[]): string {
  if (profile.length < 2) return '';
  const W = 310;
  const H = 88;
  const padL = 34;
  const padR = 8;
  const padT = 8;
  const padB = 16;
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
  const baseLineY = (padT + plotH).toFixed(1);

  const areaPts = profile
    .map((p) => `${sx(p.distanceM).toFixed(1)},${sy(p.elevation).toFixed(1)}`)
    .join(' ');
  const areaPath = `M ${sx(0).toFixed(1)},${baseLineY} L ${areaPts} L ${sx(totalDist).toFixed(1)},${baseLineY} Z`;

  const segs: string[] = [];
  for (let i = 1; i < profile.length; i++) {
    const a = profile[i - 1];
    const b = profile[i];
    segs.push(
      `<line x1="${sx(a.distanceM).toFixed(1)}" y1="${sy(a.elevation).toFixed(1)}" x2="${sx(b.distanceM).toFixed(1)}" y2="${sy(b.elevation).toFixed(1)}" stroke="${slopeAngleToHex(Math.max(a.slopeDeg, b.slopeDeg))}" stroke-width="2.2" stroke-linecap="round"/>`
    );
  }

  return `
    <svg class="profile-svg" id="tour-profile-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Tour elevation profile">
      <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="#e2e8f0" stroke-width="1"/>
      <line x1="${padL}" y1="${baseLineY}" x2="${W - padR}" y2="${baseLineY}" stroke="#cbd5e1" stroke-width="1"/>
      <path d="${areaPath}" fill="rgba(3,105,161,0.12)"/>
      ${segs.join('')}
      <text x="${padL - 4}" y="${padT + 4}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#64748b">${Math.round(maxEle)}</text>
      <text x="${padL - 4}" y="${baseLineY}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#64748b">${Math.round(minEle)}</text>
      <text x="${W - padR}" y="${H - 3}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#64748b">${(totalDist / 1000).toFixed(1)} km</text>
    </svg>
  `;
}

export class TourPanel {
  private readonly container: HTMLElement;
  private readonly callbacks: TourPanelCallbacks;
  private draftName = '';
  private draftAttrs = new Set<TourAttribute>(['hike']);

  constructor(container: HTMLElement, callbacks: TourPanelCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  hide(): void {
    const el = this.container.querySelector('#tour-panel');
    el?.remove();
  }

  render(opts: {
    season: SeasonMode;
    rankedTours: Array<{ tour: SavedTour; evaluation: TourScore }>;
    activeFilters: TourAttribute[];
    selectedTourId: string | null;
    selectedProfile: TourProfilePoint[];
    drawMode: boolean;
    drawWaypoints: TourWaypoint[];
    drawProfile: TourProfilePoint[];
    offlinePacks: OfflineMapPack[];
    offlineProgress: OfflineDownloadProgress | null;
    offlineStatus?: string;
  }): void {
    const {
      season,
      rankedTours,
      activeFilters,
      selectedTourId,
      selectedProfile,
      drawMode,
      drawWaypoints,
      drawProfile,
      offlinePacks,
      offlineProgress,
      offlineStatus,
    } = opts;

    const filterSet = new Set(activeFilters);
    const packByTourId = new Map<string, OfflineMapPack>();
    for (const p of offlinePacks) {
      if (p.tourId) packByTourId.set(p.tourId, p);
    }

    const drawSection = drawMode
      ? (() => {
          const stats = computeTourStats(drawWaypoints, drawProfile);
          return `
            <div class="section-divider" style="display:flex;flex-direction:column;gap:7px">
              <div style="display:flex;align-items:center;justify-content:space-between">
                <p class="section-label" style="margin:0">New Tour (${drawWaypoints.length} pts)</p>
                <div style="display:flex;gap:4px">
                  <button type="button" class="btn" id="draw-undo-btn" ${drawWaypoints.length === 0 ? 'disabled' : ''}>Undo</button>
                  <button type="button" class="btn danger" id="draw-cancel-btn">Cancel</button>
                </div>
              </div>
              <div style="font-size:11px;color:var(--ink-muted)">Tap on the map to add waypoints.</div>
              ${
                drawWaypoints.length >= 2
                  ? `<div class="mono" style="font-size:11px;color:var(--ink-2)">${stats.distanceKm.toFixed(1)} km · +${stats.ascentM} m · -${stats.descentM} m · ${formatDuration(stats.estimatedMinutes)}</div>${buildMiniProfileSvg(drawProfile)}`
                  : ''
              }
              <input type="text" id="draw-tour-name" value="${escapeHtml(this.draftName)}" placeholder="Tour name…" style="padding:5px 8px;border:1px solid var(--border);border-radius:var(--radius-sm);background:#fff" />
              <div class="attr-filter-row">
                ${ALL_TOUR_ATTRIBUTES.map(
                  (a) =>
                    `<button type="button" class="attr-chip${this.draftAttrs.has(a) ? ' active' : ''}" data-draft-attr="${a}">${a}</button>`
                ).join('')}
              </div>
              <button type="button" class="btn primary" id="draw-save-btn" ${drawWaypoints.length < 2 ? 'disabled' : ''}>Save Tour Candidate</button>
            </div>
          `;
        })()
      : '';

    const selectedEntry = rankedTours.find((r) => r.tour.id === selectedTourId);
    const selectedPack = selectedEntry
      ? packByTourId.get(selectedEntry.tour.id) ??
        offlinePacks.find((p) => p.id === `tour-${selectedEntry.tour.id}`) ??
        null
      : null;
    const isDownloadingSelected =
      selectedEntry !== undefined &&
      offlineProgress !== null &&
      offlineProgress.phase !== 'done' &&
      offlineProgress.packId === `tour-${selectedEntry.tour.id}`;

    const selectedDetailHtml =
      selectedEntry && !drawMode
        ? (() => {
            const t = selectedEntry.tour;
            const stats = computeTourStats(t.waypoints, selectedProfile);
            const pct =
              isDownloadingSelected && offlineProgress.total > 0
                ? Math.round((offlineProgress.done / offlineProgress.total) * 100)
                : 0;
            return `
              <div class="section-divider" style="display:flex;flex-direction:column;gap:6px">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                  <strong style="font-size:12px">${escapeHtml(t.name)}</strong>
                  <span class="tour-score-badge ${selectedEntry.evaluation.grade}">${selectedEntry.evaluation.score}/100</span>
                </div>
                <div class="mono" style="font-size:10.5px;color:var(--ink-2)">
                  ${stats.distanceKm.toFixed(1)} km · +${stats.ascentM} m · -${stats.descentM} m · Max ${stats.maxElevationM} m · ${formatDuration(stats.estimatedMinutes)}
                </div>
                ${buildMiniProfileSvg(selectedProfile)}
                ${
                  selectedPack
                    ? `<div class="offline-pack-summary">
                        <span class="tag-chip offline">Offline Ready</span>
                        <span class="mono" style="font-size:10px;color:var(--ink-2)">${selectedPack.tileCount} tiles · ${formatMb(selectedPack.bytesTotal)} · ${escapeHtml(new Date(selectedPack.updatedAt).toLocaleDateString())}</span>
                      </div>`
                    : ''
                }
                <div style="display:flex;gap:5px;flex-wrap:wrap">
                  <button type="button" class="btn primary" id="tour-export-gpx-btn">Export GPX</button>
                  <button type="button" class="btn${selectedPack ? '' : ' primary'}" id="tour-cache-offline-btn" ${isDownloadingSelected ? 'disabled' : ''}>${isDownloadingSelected ? 'Downloading…' : selectedPack ? 'Update Offline' : 'Download Offline Map'}</button>
                  ${selectedPack ? `<button type="button" class="btn danger" id="tour-delete-offline-btn" ${isDownloadingSelected ? 'disabled' : ''}>Remove Offline</button>` : ''}
                  ${!t.isSeed ? `<button type="button" class="btn danger" id="tour-delete-btn">Delete</button>` : ''}
                </div>
                ${
                  isDownloadingSelected && offlineProgress
                    ? `<div class="offline-progress-wrap">
                        <div class="offline-progress-track"><div class="offline-progress-bar" style="width:${pct}%"></div></div>
                        <div style="font-size:10.5px;color:var(--accent)">${escapeHtml(offlineProgress.message)}</div>
                      </div>`
                    : offlineStatus
                      ? `<div style="font-size:10.5px;color:var(--ok)">${escapeHtml(offlineStatus)}</div>`
                      : ''
                }
              </div>
            `;
          })()
        : '';

    this.container.innerHTML = `
      <aside class="glass-card drawer-panel" id="tour-panel" aria-label="Tour candidates">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">Tours · ${season === 'winter' ? 'Winter' : 'Summer'} Ranked</h2>
          </div>
          <div style="display:flex;align-items:center;gap:4px">
            <button type="button" class="btn" id="tour-import-gpx-btn" title="Import GPX track">+ GPX</button>
            <input type="file" id="tour-gpx-file-input" accept=".gpx,application/gpx+xml,application/xml,text/xml" class="hidden" />
            <button type="button" class="btn primary" id="tour-new-draw-btn">${drawMode ? 'Drawing…' : '+ Draw'}</button>
            <button type="button" class="icon-btn" id="tour-panel-close" aria-label="Close tour panel">&times;</button>
          </div>
        </div>

        <div class="panel-scroll">
          <div>
            <p class="section-label">Filter Attributes</p>
            <div class="attr-filter-row" role="group" aria-label="Tour attribute filters">
              ${ALL_TOUR_ATTRIBUTES.map(
                (a) =>
                  `<button type="button" class="attr-chip${filterSet.has(a) ? ' active' : ''}" id="tour-filter-${a}" data-filter-attr="${a}">${a}</button>`
              ).join('')}
            </div>
          </div>

          ${drawSection}
          ${selectedDetailHtml}

          <div style="display:flex;flex-direction:column;gap:6px">
            <p class="section-label">Best Conditions First (${rankedTours.length})</p>
            ${
              rankedTours.length === 0
                ? `<div style="font-size:11.5px;color:var(--ink-muted)">No tours match all selected filters.</div>`
                : rankedTours
                    .map(({ tour, evaluation }) => {
                      const isSel = tour.id === selectedTourId;
                      const hasPack =
                        packByTourId.has(tour.id) ||
                        offlinePacks.some((p) => p.id === `tour-${tour.id}`);
                      return `
                        <div class="tour-card${isSel ? ' selected' : ''}" data-tour-id="${escapeHtml(tour.id)}">
                          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                            <span style="font-weight:700;font-size:12px;color:var(--ink)">${escapeHtml(tour.name)}</span>
                            <span class="tour-score-badge ${evaluation.grade}">${evaluation.score} · ${evaluation.grade}</span>
                          </div>
                          <div style="font-size:11px;color:var(--ink-2)">${escapeHtml(evaluation.summary)}</div>
                          <div class="tag-row">
                            ${hasPack ? `<span class="tag-chip offline">Offline</span>` : ''}
                            ${tour.attributes.map((a) => `<span class="tag-chip">${escapeHtml(a)}</span>`).join('')}
                            ${tour.region ? `<span class="tag-chip" style="background:#fff">${escapeHtml(tour.region)}</span>` : ''}
                          </div>
                          ${
                            evaluation.warnings.length
                              ? `<div style="font-size:10px;color:var(--warn)">⚠ ${escapeHtml(evaluation.warnings.join(' · '))}</div>`
                              : ''
                          }
                        </div>
                      `;
                    })
                    .join('')
            }
          </div>
        </div>
      </aside>
    `;

    this.container
      .querySelector<HTMLButtonElement>('#tour-panel-close')!
      .addEventListener('click', () => this.callbacks.onClose());

    const gpxInput = this.container.querySelector<HTMLInputElement>('#tour-gpx-file-input')!;
    this.container
      .querySelector<HTMLButtonElement>('#tour-import-gpx-btn')!
      .addEventListener('click', () => gpxInput.click());
    gpxInput.addEventListener('change', async () => {
      const f = gpxInput.files?.[0];
      if (!f) return;
      const xml = await f.text();
      this.callbacks.onImportGpxFile(xml, f.name);
      gpxInput.value = '';
    });

    this.container
      .querySelector<HTMLButtonElement>('#tour-new-draw-btn')!
      .addEventListener('click', () => {
        if (drawMode) this.callbacks.onCancelDrawTour();
        else this.callbacks.onStartDrawTour();
      });

    for (const btn of this.container.querySelectorAll<HTMLButtonElement>('[data-filter-attr]')) {
      btn.addEventListener('click', () => {
        const attr = btn.dataset.filterAttr as TourAttribute;
        this.callbacks.onToggleFilter(attr);
      });
    }

    for (const card of this.container.querySelectorAll<HTMLElement>('[data-tour-id]')) {
      card.addEventListener('click', () => {
        const id = card.dataset.tourId;
        const found = rankedTours.find((r) => r.tour.id === id);
        if (found) this.callbacks.onSelectTour(found.tour);
      });
    }

    if (drawMode) {
      this.container
        .querySelector<HTMLButtonElement>('#draw-undo-btn')
        ?.addEventListener('click', () => this.callbacks.onUndoDrawPoint());
      this.container
        .querySelector<HTMLButtonElement>('#draw-cancel-btn')
        ?.addEventListener('click', () => this.callbacks.onCancelDrawTour());
      const nameInput = this.container.querySelector<HTMLInputElement>('#draw-tour-name');
      nameInput?.addEventListener('input', () => {
        this.draftName = nameInput.value;
      });
      for (const btn of this.container.querySelectorAll<HTMLButtonElement>('[data-draft-attr]')) {
        btn.addEventListener('click', () => {
          const a = btn.dataset.draftAttr as TourAttribute;
          if (this.draftAttrs.has(a)) this.draftAttrs.delete(a);
          else this.draftAttrs.add(a);
          btn.classList.toggle('active', this.draftAttrs.has(a));
        });
      }
      this.container
        .querySelector<HTMLButtonElement>('#draw-save-btn')
        ?.addEventListener('click', () => {
          const name = this.draftName.trim() || `Alps Tour ${new Date().toLocaleDateString()}`;
          const attrs =
            this.draftAttrs.size > 0 ? Array.from(this.draftAttrs) : (['hike'] as TourAttribute[]);
          this.draftName = '';
          this.callbacks.onSaveDrawnTour(name, attrs);
        });
    }

    if (selectedEntry && !drawMode) {
      this.container
        .querySelector<HTMLButtonElement>('#tour-export-gpx-btn')
        ?.addEventListener('click', () => this.callbacks.onExportTourGpx(selectedEntry.tour));
      this.container
        .querySelector<HTMLButtonElement>('#tour-cache-offline-btn')
        ?.addEventListener('click', () => this.callbacks.onDownloadTourOffline(selectedEntry.tour));
      if (selectedPack) {
        this.container
          .querySelector<HTMLButtonElement>('#tour-delete-offline-btn')
          ?.addEventListener('click', () => this.callbacks.onDeleteTourOffline(selectedPack.id));
      }
      this.container
        .querySelector<HTMLButtonElement>('#tour-delete-btn')
        ?.addEventListener('click', () => this.callbacks.onDeleteTour(selectedEntry.tour.id));
    }
  }
}
