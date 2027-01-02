import { offlinePackNeedsUpdate } from '../data/offline-cache';
import { ALL_TOUR_ATTRIBUTES } from '../config/alps';
import { slopeAngleToHex } from '../config/scales';
import { formatDrive } from '../tour/drive-time';
import { profileHeightAt, type RouteStatus } from '../tour/navigation';
import { computeTourStats, isSkiTour } from '../tour/planner';
import type { RoutePoint, TourBuilder, TourOption } from '../tour/tour-builder';
import { haversineMeters } from '../data/dem';
import type { TourGoalHit } from '../data/goal-search';
import type {
  OfflineDownloadProgress,
  OfflineMapPack,
  SavedTour,
  SeasonMode,
  TourAttribute,
  TourGoal,
  TourProfilePoint,
  TourWay,
  TourWaypoint,
} from '../types';
import { escapeHtml } from '../utils/html';
import { PROGRESS_MARKUP, replacePanel, showProgress } from './panel-markup';

export interface TourPanelCallbacks {
  onClose: () => void;
  /** Back to the choice between a tour from the list and a new one. */
  onShowStart: () => void;
  /** Shows the list, or one tour of it. */
  onOpenList: (tourId?: string) => void;
  onDeleteTour: (tourId: string) => void;
  onImportGpxFile: (xml: string, filename: string) => void;
  onExportTourGpx: (tour: SavedTour) => void;
  onDownloadTourOffline: (tour: SavedTour) => void;
  onDeleteTourOffline: (packId: string) => void;
  onSearchGoal: (query: string) => Promise<TourGoalHit[]>;
  onCreateTour: () => void;
  onPickGoal: (goal: TourGoal) => void;
  /** Adds the device position to the points of the route. Rejects with the reason if there is none. */
  onAddMyLocation: () => Promise<void>;
  onStartNavigation: (tour: SavedTour) => void;
  onStopNavigation: () => void;
  onSetWayBack: (isWayBack: boolean) => void;
  /** Moves the map to the own position and keeps it there. */
  onCenterPosition: () => void;
  /** Saves the tour that is being added. Name and attributes are only asked for tapped lines. */
  onAddTour: (name: string, attributes: TourAttribute[]) => void;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** `atM` marks the own place on the line. */
function buildMiniProfileSvg(profile: TourProfilePoint[], atM: number | null = null): string {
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

  let mark = '';
  if (atM !== null) {
    const x = sx(Math.min(atM, totalDist)).toFixed(1);
    mark = `
      <line id="tour-profile-mark" x1="${x}" y1="${padT}" x2="${x}" y2="${baseLineY}" stroke="#f4f5f7" stroke-width="1" stroke-dasharray="2 2"/>
      <circle cx="${x}" cy="${sy(profileHeightAt(profile, atM)).toFixed(1)}" r="3.5" fill="#3b9dff" stroke="#fff" stroke-width="1.5"/>`;
  }

  return `
    <svg class="profile-svg" id="tour-profile-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Tour elevation profile">
      <line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="#2f343b" stroke-width="1"/>
      <line x1="${padL}" y1="${baseLineY}" x2="${W - padR}" y2="${baseLineY}" stroke="#59616c" stroke-width="1"/>
      <path d="${areaPath}" fill="rgba(255,255,255,0.06)"/>
      ${segs.join('')}
      ${mark}
      <text x="${padL - 4}" y="${padT + 4}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#8f97a2">${Math.round(maxEle)}</text>
      <text x="${padL - 4}" y="${baseLineY}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#8f97a2">${Math.round(minEle)}</text>
      <text x="${W - padR}" y="${H - 3}" text-anchor="end" font-size="8.5" font-family="JetBrains Mono, monospace" fill="#8f97a2">${(totalDist / 1000).toFixed(1)} km</text>
    </svg>
  `;
}

const CLOSE_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg>';

const icon = (paths: string, size = 20) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

const CHEVRON = icon('<path d="m9 6 6 6-6 6"/>', 16);

const choiceMarkup = (id: string, paths: string, label: string) => `
  <button type="button" class="plan-choice" id="${id}">
    <span class="plan-choice-icon">${icon(paths)}</span>
    <span class="plan-choice-label">${label}</span>
    ${CHEVRON}
  </button>`;

const START_MARKUP = `
  <div class="plan-choices">
    ${choiceMarkup('tour-open-list-btn', '<path d="M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01"/>', 'Tour from list')}
    ${choiceMarkup('tour-create-btn', '<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M8.5 18H15a3.5 3.5 0 0 0 0-7H9a3.5 3.5 0 0 1 0-7h6.5"/>', 'Create a tour')}
  </div>`;

const BACK_BUTTON = `<button type="button" class="icon-btn" id="tour-back-btn" aria-label="Back">${icon('<path d="m15 5-7 7 7 7"/>', 18)}</button>`;

/** What the panel shows of the chosen tour. */
export interface TourEntry {
  tour: SavedTour;
  driveMinutes: number | null;
  /** Not on GitHub yet. */
  canSave: boolean;
  canDelete: boolean;
}

/** What the panel shows while a tour is walked. */
export interface NavigationView {
  /** Null until there is a position. */
  status: RouteStatus | null;
  hasWayBack: boolean;
  /** Of the ground at the own position. */
  altitudeM: number | null;
  /** Why there is no position, or empty. */
  message: string;
  isFollowing: boolean;
}

const metric = (label: string, value: string, id: string) =>
  `<div><div class="metric-label">${label}</div><div class="metric-value" id="${id}">${value}</div></div>`;

const share = (done: number, total: number) => (total > 0 ? Math.min(100, Math.max(0, (done / total) * 100)) : 100);

const progressRow = (label: string, done: number, total: number, text: string) => `
  <div class="nav-progress">
    <div class="row"><span class="metric-label">${label}</span><span class="note">${text} · ${Math.round(share(done, total))}%</span></div>
    <div class="value-bar"><span style="width:${share(done, total).toFixed(1)}%"></span></div>
  </div>`;

const km = (m: number) => (m / 1000).toFixed(1);

export function navigationMarkup(view: NavigationView, now = new Date()): string {
  const { status: s, altitudeM, message, hasWayBack } = view;
  if (!s) return `<p class="note${message ? ' warn' : ''}" role="status">${escapeHtml(message || 'Locating…')}</p>`;
  // Down is what counts on most ways back
  const isDown = s.descentM > s.climbM;
  const [doneM, allM] = isDown ? [s.descendedM, s.descentM] : [s.climbedM, s.climbM];
  const arrival = new Date(now.getTime() + s.leftMin * 60_000);
  return `
    ${message ? `<p class="note warn" role="status">${escapeHtml(message)}</p>` : ''}
    ${s.offRouteM === null ? '' : `<p class="note warn" role="status" id="nav-off-route">${s.offRouteM < 1000 ? `${Math.round(s.offRouteM / 10) * 10} m` : `${km(s.offRouteM)} km`} off the route</p>`}
    <div class="metrics-grid">
      ${metric('Altitude', altitudeM === null ? '–' : `${Math.round(altitudeM)} m`, 'nav-altitude')}
      ${metric('To go', `${km(s.totalM - s.doneM)} km`, 'nav-distance')}
      ${metric(isDown ? 'Descent' : 'Climb', `${isDown ? '−' : '+'}${Math.round(allM - doneM)} m`, 'nav-climb')}
      ${metric('Time', s.leftMin < 1 ? '0 min' : formatDrive(s.leftMin), 'nav-time')}
      ${metric('Arrival', `${String(arrival.getHours()).padStart(2, '0')}:${String(arrival.getMinutes()).padStart(2, '0')}`, 'nav-arrival')}
    </div>
    ${progressRow('Distance', s.doneM, s.totalM, `${km(s.doneM)} of ${km(s.totalM)} km`)}
    ${progressRow(isDown ? 'Descent' : 'Climb', doneM, allM, `${Math.round(doneM)} of ${Math.round(allM)} m`)}
    ${
      hasWayBack
        ? `<div class="segmented" role="group" aria-label="Direction">
            <button type="button" class="seg-btn${s.isWayBack ? '' : ' active'}" id="nav-there-btn" aria-pressed="${!s.isWayBack}">To the goal</button>
            <button type="button" class="seg-btn${s.isWayBack ? ' active' : ''}" id="nav-back-btn" aria-pressed="${s.isWayBack}">Way back</button>
          </div>`
        : ''
    }`;
}

function pointsMarkup(taps: RoutePoint[]): string {
  if (taps.length === 0) return '';
  const label = (i: number) => (taps.length === 1 ? 'Point' : i === 0 ? 'Start' : i === taps.length - 1 ? 'Goal' : `Via ${i}`);
  return `<ol class="route-points">
    ${taps
      .map(
        (p, i) => `<li>
          <span class="metric-label">${label(i)}</span>
          <span class="truncate">${escapeHtml(p.name || 'Point on the map')}</span>
          <button type="button" class="icon-btn" data-point-up="${i}" aria-label="Move up" ${i === 0 ? 'disabled' : ''}><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg></button>
          <button type="button" class="icon-btn" data-point-remove="${i}" aria-label="Remove">${CLOSE_SVG}</button>
        </li>`
      )
      .join('')}
  </ol>`;
}

function toProfile(waypoints: TourWaypoint[]): TourProfilePoint[] {
  let distanceM = 0;
  return waypoints.map((w, i) => {
    const before = waypoints[i - 1];
    if (before) distanceM += haversineMeters(before.lat, before.lng, w.lat, w.lng);
    return { ...w, distanceM };
  });
}

const facts = (...parts: Array<string | null | false>) => parts.filter(Boolean).join(' · ');

/** What to know about a way before taking it. */
function warningMarkup(way: TourWay | undefined, isSki: boolean): string {
  if (!way) return '';
  const text = facts(
    isSki && way.skiShare < 0.5 && 'Summer path, no mapped ski route',
    way.hasFerrata && 'Via ferrata',
    way.hasGlacier && 'Glacier',
    way.offTrailM > 50 && `${Math.round(way.offTrailM / 10) * 10} m without trail`
  );
  return text && `<span class="note warn">${escapeHtml(text)}</span>`;
}

function optionMarkup(option: TourOption, i: number, isChosen: boolean, driveMinutes: number | null, isSki: boolean): string {
  const { plan, minutes } = option;
  return `
    <button type="button" class="tour-card${isChosen ? ' selected' : ''}" data-option="${i}" aria-pressed="${isChosen}">
      <span class="row">
        <span class="tour-name truncate">${escapeHtml(plan.start.name || 'Your start')}</span>
        <span class="note">${driveMinutes === null ? '' : `Drive ${formatDrive(driveMinutes)}`}</span>
      </span>
      <span class="note">${escapeHtml(
        facts(
          `+${Math.round(plan.ascentM)} m`,
          `${((plan.distanceM * (plan.isOutAndBack ? 2 : 1)) / 1000).toFixed(1)} km`,
          formatDrive(minutes),
          !isSki && plan.sacGrade > 0 && `T${plan.sacGrade}`
        )
      )}</span>
      ${warningMarkup(plan, isSki)}
    </button>`;
}

export class TourPanel {
  private readonly container: HTMLElement;
  private readonly callbacks: TourPanelCallbacks;
  private draftName = '';
  private draftAttrs = new Set<TourAttribute>();
  private searchTimer: number | null = null;
  private searchSeq = 0;

  private builtHtml = '';

  constructor(container: HTMLElement, callbacks: TourPanelCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  hide(): void {
    const el = this.container.querySelector('#tour-panel');
    el?.remove();
  }

  private routesMarkup(builder: TourBuilder, season: SeasonMode): string {
    const { options, chosen, note } = builder;
    return `
      <div class="panel-section">
        ${note ? `<p class="note" role="status">${escapeHtml(note)}</p>` : ''}
        ${options.length > 0 ? '<p class="note">Tap the map for another start</p>' : ''}
      </div>
      <div class="tour-list">
        ${options.map((o, i) => optionMarkup(o, i, i === chosen, builder.driveTo(o), season === 'winter')).join('')}
      </div>
      ${
        options.length > 0
          ? '<div class="panel-section"><button type="button" class="btn primary" id="tour-add-btn">Add to my tours</button></div>'
          : ''
      }`;
  }

  private waypointsMarkup(builder: TourBuilder, season: SeasonMode, notice: string): string {
    const { taps, waypoints, isConnecting } = builder;
    const isSki = season === 'winter';
    if (taps.length === 0) {
      this.draftName = '';
      this.draftAttrs.clear();
    }
    if (this.draftAttrs.size === 0) this.draftAttrs.add(isSki ? 'ski' : 'hike');
    const note = builder.note || (isConnecting ? 'Finding the way…' : '');
    const [only] = taps.length === 1 ? taps : [];
    return `
      <div class="panel-section">
        ${taps.length === 0 ? '<p class="section-label">Waypoints</p>' : pointsMarkup(taps)}
        <input type="search" id="tour-goal-input" class="text-input" placeholder="${taps.length === 0 ? 'Peak, hut or lake' : 'Next waypoint'}" aria-label="Next waypoint" autocomplete="off" />
        <ul class="search-results" id="tour-goal-results" role="listbox"></ul>
        <p class="note">Or tap the map. The route follows the trails.</p>
        <div class="btn-row">
          <button type="button" class="btn" id="draw-locate-btn">My location</button>
          ${taps.length > 0 ? '<button type="button" class="btn" id="draw-undo-btn">Undo</button>' : ''}
          ${taps.length > 1 ? '<button type="button" class="btn" id="draw-back-btn">Back to start</button>' : ''}
        </div>
        <p class="note warn" role="status" id="draw-note">${escapeHtml(note)}</p>
        ${only ? `<button type="button" class="btn" id="tour-suggest-btn"><span class="truncate">Suggest routes to ${escapeHtml(only.name || 'this point')}</span></button>` : ''}
      </div>
      ${
        taps.length === 0
          ? `<div class="panel-section">
              <p class="section-label">GPX file</p>
              <button type="button" class="btn" id="tour-import-gpx-btn">${icon('<path d="M12 16V4M7 9l5-5 5 5M4 16v4h16v-4"/>', 16)}Upload GPX</button>
              <input type="file" id="tour-gpx-file-input" accept=".gpx,application/gpx+xml,application/xml,text/xml" class="hidden" />
              ${notice ? `<p class="note warn" role="status">${escapeHtml(notice)}</p>` : ''}
            </div>`
          : ''
      }
      ${waypoints.length > 1 ? this.saveMarkup(builder, isSki) : ''}`;
  }

  private saveMarkup({ taps, waypoints, way, isConnecting }: TourBuilder, isSki: boolean): string {
    const stats = computeTourStats(waypoints, [], { isSki });
    return `
      <div class="panel-section">
        <div class="note">${facts(`${stats.totalDistanceKm.toFixed(1)} km`, `+${stats.totalAscentM} m`, formatDrive(stats.estimatedMinutes))}</div>
        ${warningMarkup(way, isSki)}
        ${buildMiniProfileSvg(toProfile(waypoints))}
        <input type="text" id="draw-tour-name" value="${escapeHtml(this.draftName)}" class="text-input" placeholder="${escapeHtml(taps.at(-1)?.name || 'Name')}" aria-label="Tour name" />
        <div class="attr-filter-row">
          ${ALL_TOUR_ATTRIBUTES.map(
            (a) =>
              `<button type="button" class="attr-chip${this.draftAttrs.has(a) ? ' active' : ''}" data-draft-attr="${a}">${a}</button>`
          ).join('')}
        </div>
        <button type="button" class="btn primary" id="tour-add-btn" ${isConnecting ? 'disabled' : ''}>Add to my tours</button>
      </div>`;
  }

  private cardMarkup({ tour, driveMinutes }: TourEntry, isOffline: boolean): string {
    return `
      <div class="note truncate">${escapeHtml(
        facts(
          tour.region ?? tour.route?.start.name ?? null,
          tour.attributes.join(', '),
          driveMinutes !== null && `Drive ${formatDrive(driveMinutes)}`,
          isOffline && 'offline'
        )
      )}</div>`;
  }

  render(opts: {
    season: SeasonMode;
    /** The tour that was chosen in the list. */
    entry: TourEntry | null;
    selectedProfile: TourProfilePoint[];
    builder: TourBuilder;
    /** While the selected tour is walked. */
    navigation?: NavigationView | null;
    offlinePacks: OfflineMapPack[];
    offlineProgress: OfflineDownloadProgress | null;
    offlineStatus?: string;
    notice?: string;
  }): void {
    const { season, entry, selectedProfile, builder } = opts;
    const { offlinePacks, offlineProgress, offlineStatus, notice, navigation } = opts;
    const isAdding = builder.mode !== 'off';
    const packOf = (tour: SavedTour) =>
      offlinePacks.find((p) => p.tourId === tour.id || p.id === `tour-${tour.id}`) ?? null;

    const selected = (!isAdding && entry) || undefined;
    const selectedPack = selected ? packOf(selected.tour) : null;
    const isDownloading =
      selected !== undefined &&
      offlineProgress !== null &&
      offlineProgress.phase !== 'done' &&
      offlineProgress.packId === `tour-${selected.tour.id}`;

    const detailMarkup = ({ tour, canSave, canDelete, driveMinutes }: TourEntry) => {
      const stats = computeTourStats(tour.waypoints, [], { route: tour.route, isSki: isSkiTour(tour, season) });
      return `
        <div class="panel-section">
          ${this.cardMarkup({ tour, canSave, canDelete, driveMinutes }, selectedPack !== null)}
          <div class="note">${facts(
            `${stats.totalDistanceKm.toFixed(1)} km`,
            `+${stats.totalAscentM} m`,
            `Max ${stats.maxElevationM} m`,
            formatDrive(stats.estimatedMinutes)
          )}</div>
          ${warningMarkup(tour.route ?? tour.way, isSkiTour(tour, season))}
          ${buildMiniProfileSvg(selectedProfile)}
          ${
            selectedPack
              ? `<p class="note ok">Offline · ${formatMb(selectedPack.bytesTotal)} · ${escapeHtml(new Date(selectedPack.updatedAt).toLocaleDateString())}${offlinePackNeedsUpdate(selectedPack) ? ' · update needed' : ''}</p>`
              : ''
          }
          <button type="button" class="btn primary" id="tour-navigate-btn">Start tour</button>
          <div class="btn-row">
            <button type="button" class="btn" id="tour-export-gpx-btn">Export GPX</button>
            <button type="button" class="btn" id="tour-cache-offline-btn" ${isDownloading ? 'disabled' : ''}>${isDownloading ? 'Downloading…' : selectedPack ? 'Update offline map' : 'Download offline map'}</button>
            ${selectedPack ? `<button type="button" class="btn danger" id="tour-delete-offline-btn" ${isDownloading ? 'disabled' : ''}>Remove offline map</button>` : ''}
            ${canSave ? '<button type="button" class="btn" id="tour-share-btn">Save for everybody</button>' : ''}
            ${canDelete ? '<button type="button" class="btn danger" id="tour-delete-btn">Delete</button>' : ''}
          </div>
          ${
            isDownloading
              ? PROGRESS_MARKUP
              : offlineStatus
                ? `<div class="note" id="tour-offline-status" role="status">${escapeHtml(offlineStatus)}</div>`
                : ''
          }
        </div>`;
    };

    if (navigation && selected) {
      const { tour } = selected;
      const html = `
        <aside class="glass-card drawer-panel" id="tour-panel" aria-label="Tour in progress">
          <div class="panel-header">
            <h2 class="panel-title truncate">${escapeHtml(tour.name)}</h2>
            <div class="panel-actions">
              <button type="button" class="btn" id="nav-center-btn" ${navigation.isFollowing || !navigation.status ? 'disabled' : ''}>Center</button>
              <button type="button" class="btn danger" id="nav-stop-btn">End</button>
            </div>
          </div>
          <div class="panel-scroll">
            <div class="panel-section" id="nav-section">
              ${navigationMarkup(navigation)}
              ${buildMiniProfileSvg(selectedProfile, navigation.status?.lineM ?? null)}
            </div>
          </div>
        </aside>`;
      if (html === this.builtHtml && this.container.querySelector('#tour-panel')) return;
      this.builtHtml = html;
      replacePanel(this.container, html);
      this.onClick('#nav-center-btn', () => this.callbacks.onCenterPosition());
      this.onClick('#nav-stop-btn', () => this.callbacks.onStopNavigation());
      this.onClick('#nav-there-btn', () => this.callbacks.onSetWayBack(false));
      this.onClick('#nav-back-btn', () => this.callbacks.onSetWayBack(true));
      return;
    }

    const { mode, goal } = builder;
    const goalHeight = goal && goal.elevationM > 0 && goal.kind !== 'point' ? ` · ${Math.round(goal.elevationM)} m` : '';
    const title = mode === 'goal' && goal ? goal.name + goalHeight : isAdding ? 'Create a tour' : (selected?.tour.name ?? 'Planner');
    const noticeMarkup = notice ? `<div class="panel-section"><p class="note warn" role="status">${escapeHtml(notice)}</p></div>` : '';
    const content =
      mode === 'goal'
        ? this.routesMarkup(builder, season)
        : isAdding
          ? this.waypointsMarkup(builder, season, notice ?? '')
          : noticeMarkup + (selected ? detailMarkup(selected) : START_MARKUP);

    const html = `
      <aside class="glass-card drawer-panel" id="tour-panel" aria-label="Planner">
        <div class="panel-header${isAdding || selected ? ' with-back' : ''}">
          ${isAdding || selected ? BACK_BUTTON : ''}
          <h2 class="panel-title truncate"${selected ? ` data-tour-id="${escapeHtml(selected.tour.id)}"` : ''}>${escapeHtml(title)}</h2>
          <div class="panel-actions">
            <button type="button" class="icon-btn" id="tour-panel-close" aria-label="Close tour panel">${CLOSE_SVG}</button>
          </div>
        </div>
        <div class="panel-scroll">${content}</div>
      </aside>
    `;

    // Download progress arrives many times a second. New markup would end a scroll each time.
    const isBuilt = html === this.builtHtml && this.container.querySelector('#tour-panel') !== null;
    if (!isBuilt) replacePanel(this.container, html);
    this.builtHtml = html;
    showProgress(this.container, offlineProgress);
    if (isBuilt) return;

    this.onClick('#tour-panel-close', () => this.callbacks.onClose());
    this.onClick('#tour-back-btn', () => {
      if (mode === 'goal') void builder.editWaypoints();
      else this.callbacks.onShowStart();
    });
    if (isAdding) this.bindAdding(builder);
    else this.bindChosen(selected?.tour, selectedPack);
  }

  private onClick(selector: string, run: () => void): void {
    this.container.querySelector(selector)?.addEventListener('click', run);
  }

  private onEach(selector: string, run: (el: HTMLElement) => void): void {
    for (const el of this.container.querySelectorAll<HTMLElement>(selector)) {
      el.addEventListener('click', () => run(el));
    }
  }

  private bindChosen(selected: SavedTour | undefined, pack: OfflineMapPack | null): void {
    const { callbacks } = this;
    this.onClick('#tour-open-list-btn', () => callbacks.onOpenList());
    this.onClick('#tour-create-btn', () => callbacks.onCreateTour());
    if (!selected) return;
    this.onClick('#tour-navigate-btn', () => callbacks.onStartNavigation(selected));
    this.onClick('#tour-export-gpx-btn', () => callbacks.onExportTourGpx(selected));
    this.onClick('#tour-cache-offline-btn', () => callbacks.onDownloadTourOffline(selected));
    if (pack) this.onClick('#tour-delete-offline-btn', () => callbacks.onDeleteTourOffline(pack.id));
    this.onClick('#tour-share-btn', () => callbacks.onOpenList(selected.id));
    this.onClick('#tour-delete-btn', () => callbacks.onDeleteTour(selected.id));
  }

  private bindGpxUpload(): void {
    const input = this.container.querySelector<HTMLInputElement>('#tour-gpx-file-input');
    if (!input) return;
    this.onClick('#tour-import-gpx-btn', () => input.click());
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      const xml = await file.text();
      input.value = '';
      this.callbacks.onImportGpxFile(xml, file.name);
    });
  }

  private bindAdding(builder: TourBuilder): void {
    const { callbacks } = this;
    this.bindGpxUpload();
    this.onClick('#tour-suggest-btn', () => void builder.suggestRoutes());
    this.onEach('[data-option]', (el) => builder.choose(Number(el.dataset.option)));
    this.onClick('#draw-undo-btn', () => builder.undo());
    this.onEach('[data-point-up]', (el) => void builder.movePointUp(Number(el.dataset.pointUp)));
    this.onEach('[data-point-remove]', (el) => void builder.removePoint(Number(el.dataset.pointRemove)));
    this.onClick('#draw-locate-btn', () => {
      const btn = this.container.querySelector<HTMLButtonElement>('#draw-locate-btn')!;
      btn.disabled = true;
      btn.textContent = 'Locating…';
      callbacks.onAddMyLocation().catch((err: unknown) => {
        btn.disabled = false;
        btn.textContent = 'My location';
        const note = this.container.querySelector('#draw-note');
        if (note) note.textContent = err instanceof Error ? err.message : 'Location unavailable';
      });
    });
    this.onClick('#draw-back-btn', () => void builder.backToStart());
    this.onClick('#tour-add-btn', () => {
      const name = this.draftName.trim() || builder.taps.at(-1)?.name || `Tour ${new Date().toLocaleDateString()}`;
      callbacks.onAddTour(name, [...this.draftAttrs]);
    });
    this.onEach('[data-draft-attr]', (el) => {
      const a = el.dataset.draftAttr as TourAttribute;
      if (this.draftAttrs.has(a)) this.draftAttrs.delete(a);
      else this.draftAttrs.add(a);
      el.classList.toggle('active', this.draftAttrs.has(a));
    });
    const nameInput = this.container.querySelector<HTMLInputElement>('#draw-tour-name');
    nameInput?.addEventListener('input', () => {
      this.draftName = nameInput.value;
    });
    const goalInput = this.container.querySelector<HTMLInputElement>('#tour-goal-input');
    goalInput?.addEventListener('input', () => {
      if (this.searchTimer !== null) window.clearTimeout(this.searchTimer);
      this.searchTimer = window.setTimeout(() => void this.searchGoal(goalInput.value), 120);
    });
  }

  private async searchGoal(query: string): Promise<void> {
    const seq = ++this.searchSeq;
    const list = this.container.querySelector<HTMLElement>('#tour-goal-results');
    if (!list) return;
    let hits: TourGoalHit[] = [];
    let empty = query.trim().length < 2 ? '' : 'No matches';
    try {
      hits = await this.callbacks.onSearchGoal(query);
    } catch {
      empty = 'Search unavailable offline';
    }
    if (seq !== this.searchSeq) return;
    list.innerHTML = hits.length
      ? hits
          .map(
            (h, i) => `<li role="option"><button type="button" class="search-result-btn" data-hit="${i}">
              <span class="search-result-name truncate">${escapeHtml(h.name)}</span>
              <span class="search-result-sub truncate">${escapeHtml(facts(h.subtitle, h.elevationM > 0 && `${Math.round(h.elevationM)} m`))}</span>
            </button></li>`
          )
          .join('')
      : empty && `<li class="search-empty">${empty}</li>`;
    for (const btn of list.querySelectorAll<HTMLButtonElement>('[data-hit]')) {
      btn.addEventListener('click', () => this.callbacks.onPickGoal(hits[Number(btn.dataset.hit)]));
    }
  }
}
