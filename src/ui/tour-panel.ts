import { offlinePackNeedsUpdate } from '../data/offline-cache';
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
import { PROGRESS_MARKUP, replacePanel, showProgress } from './panel-markup';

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
      <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="#2f343b" stroke-width="1"/>
      <line x1="${padL}" y1="${baseLineY}" x2="${W - padR}" y2="${baseLineY}" stroke="#59616c" stroke-width="1"/>
      <path d="${areaPath}" fill="rgba(255,255,255,0.06)"/>
      ${segs.join('')}
      <text x="${padL - 4}" y="${padT + 4}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#8f97a2">${Math.round(maxEle)}</text>
      <text x="${padL - 4}" y="${baseLineY}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#8f97a2">${Math.round(minEle)}</text>
      <text x="${W - padR}" y="${H - 3}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#8f97a2">${(totalDist / 1000).toFixed(1)} km</text>
    </svg>
  `;
}

export class TourPanel {
  private readonly container: HTMLElement;
  private readonly callbacks: TourPanelCallbacks;
  private draftName = '';
  private draftAttrs = new Set<TourAttribute>(['hike']);

  private builtHtml = '';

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
            <div class="panel-section">
              <div class="row">
                <p class="section-label">New tour</p>
                <div class="btn-row">
                  <button type="button" class="btn" id="draw-undo-btn" ${drawWaypoints.length === 0 ? 'disabled' : ''}>Undo</button>
                  <button type="button" class="btn danger" id="draw-cancel-btn">Cancel</button>
                </div>
              </div>
              ${
                drawWaypoints.length >= 2
                  ? `<div class="note">${stats.distanceKm.toFixed(1)} km · +${stats.ascentM} m · -${stats.descentM} m · ${formatDuration(stats.estimatedMinutes)}</div>${buildMiniProfileSvg(drawProfile)}`
                  : '<p class="note">Tap the map to add points</p>'
              }
              <input type="text" id="draw-tour-name" value="${escapeHtml(this.draftName)}" class="text-input" placeholder="Name" aria-label="Tour name" />
              <div class="attr-filter-row">
                ${ALL_TOUR_ATTRIBUTES.map(
                  (a) =>
                    `<button type="button" class="attr-chip${this.draftAttrs.has(a) ? ' active' : ''}" data-draft-attr="${a}">${a}</button>`
                ).join('')}
              </div>
              <button type="button" class="btn primary" id="draw-save-btn" ${drawWaypoints.length < 2 ? 'disabled' : ''}>Save tour</button>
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
            return `
              <div class="panel-section">
                <div class="row">
                  <p class="section-label truncate">${escapeHtml(t.name)}</p>
                  <span class="tour-score-badge ${selectedEntry.evaluation.grade}">${selectedEntry.evaluation.score}</span>
                </div>
                <div class="note">
                  ${stats.distanceKm.toFixed(1)} km · +${stats.ascentM} m · -${stats.descentM} m · Max ${stats.maxElevationM} m · ${formatDuration(stats.estimatedMinutes)}
                </div>
                ${buildMiniProfileSvg(selectedProfile)}
                ${
                  selectedPack
                    ? `<p class="note ok">Offline · ${formatMb(selectedPack.bytesTotal)} · ${escapeHtml(new Date(selectedPack.updatedAt).toLocaleDateString())}${offlinePackNeedsUpdate(selectedPack) ? ' · update needed' : ''}</p>`
                    : ''
                }
                <div class="btn-row">
                  <button type="button" class="btn" id="tour-export-gpx-btn">Export GPX</button>
                  <button type="button" class="btn${selectedPack ? '' : ' primary'}" id="tour-cache-offline-btn" ${isDownloadingSelected ? 'disabled' : ''}>${isDownloadingSelected ? 'Downloading…' : selectedPack ? 'Update offline map' : 'Download offline map'}</button>
                  ${selectedPack ? `<button type="button" class="btn danger" id="tour-delete-offline-btn" ${isDownloadingSelected ? 'disabled' : ''}>Remove offline map</button>` : ''}
                  ${!t.isSeed ? `<button type="button" class="btn danger" id="tour-delete-btn">Delete</button>` : ''}
                </div>
                ${
                  isDownloadingSelected
                    ? PROGRESS_MARKUP
                    : offlineStatus
                      ? `<div class="note" id="tour-offline-status" role="status">${escapeHtml(offlineStatus)}</div>`
                      : ''
                }
              </div>
            `;
          })()
        : '';

    const html = `
      <aside class="glass-card drawer-panel" id="tour-panel" aria-label="Tour candidates">
        <div class="panel-header">
          <h2 class="panel-title">Tours</h2>
          <div class="panel-actions">
            <button type="button" class="btn" id="tour-import-gpx-btn" title="Import GPX">Import</button>
            <input type="file" id="tour-gpx-file-input" accept=".gpx,application/gpx+xml,application/xml,text/xml" class="hidden" />
            <button type="button" class="btn" id="tour-new-draw-btn" ${drawMode ? 'disabled' : ''}>Draw</button>
            <button type="button" class="icon-btn" id="tour-panel-close" aria-label="Close tour panel"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
          </div>
        </div>

        <div class="panel-scroll">
          <div class="panel-section">
            <div class="attr-filter-row" role="group" aria-label="Tour attribute filters">
              ${ALL_TOUR_ATTRIBUTES.map(
                (a) =>
                  `<button type="button" class="attr-chip${filterSet.has(a) ? ' active' : ''}" id="tour-filter-${a}" data-filter-attr="${a}">${a}</button>`
              ).join('')}
            </div>
          </div>

          ${drawSection}
          ${selectedDetailHtml}

          <div class="tour-list">
            ${
              rankedTours.length === 0
                ? `<div class="search-empty">No matching tours</div>`
                : rankedTours
                    .map(({ tour, evaluation }) => {
                      const isSel = tour.id === selectedTourId;
                      const hasPack =
                        packByTourId.has(tour.id) ||
                        offlinePacks.some((p) => p.id === `tour-${tour.id}`);
                      return `
                        <div class="tour-card${isSel ? ' selected' : ''}" data-tour-id="${escapeHtml(tour.id)}">
                          <div class="row">
                            <span class="tour-name truncate">${escapeHtml(tour.name)}</span>
                            <span class="tour-score-badge ${evaluation.grade}">${evaluation.score}</span>
                          </div>
                          <div class="tag-row">
                            ${escapeHtml([tour.region, ...tour.attributes, hasPack ? 'offline' : ''].filter(Boolean).join(' · '))}
                          </div>
                          ${
                            evaluation.warnings.length
                              ? `<div class="note warn">${escapeHtml([evaluation.grade, ...evaluation.warnings].join(' · '))}</div>`
                              : `<div class="note ok">${escapeHtml(evaluation.summary)}</div>`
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

    // Download progress arrives many times a second. New markup would end a scroll each time.
    const isBuilt = html === this.builtHtml && this.container.querySelector('#tour-panel') !== null;
    if (!isBuilt) replacePanel(this.container, html);
    this.builtHtml = html;
    showProgress(this.container, offlineProgress);
    if (isBuilt) return;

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
