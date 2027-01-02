import { costBenefit, type CatalogTour, type HutFacts } from '../tour/catalog';
import { wayFacts } from '../tour/tour-code';
import type { HutPhoto, PhotoPlace } from '../tour/hut-photos';
import { formatDrive } from '../tour/drive-time';
import {
  NO_LIMITS,
  activeFilterCount,
  benefitScore,
  effectiveDescending,
  effectiveSort,
  startsDescending,
  visibleTours,
  type LimitRange,
  type TourLimits,
  type TourListItem,
  type TourListSort,
  type TourListState,
} from '../tour/tour-list';
import type { TourAttribute } from '../types';
import { escapeHtml, sanitizeHttpUrl } from '../utils/html';
import { similarMarkup, type AddState, type ShownSuggestion, type SimilarHuts } from './similar-huts';
import { attachTouchSlider } from './touch-slider';

export interface TourListView {
  items: TourListItem[];
  state: TourListState;
  /** The chosen day, such as "Sat, Jan 2". */
  dateLabel: string;
  homeName: string;
  canPrev: boolean;
  canNext: boolean;
  /** Something that went wrong, or empty. */
  notice: string;
}

export interface TourListCallbacks {
  onChangeState: (state: TourListState) => void;
  onPlan: (item: TourListItem) => void;
  onChangeDay: (days: 1 | -1) => void;
  onAdd: () => void;
  onSave: (item: TourListItem) => void;
  onShareProposal: (item: TourListItem) => void;
  /** Ratings of a hut that is only on this device. */
  onRateHut: (item: TourListItem, change: Pick<Partial<HutFacts>, 'food' | 'pano' | 'perks'>) => void;
  onDelete: (item: TourListItem) => void;
  /** Rejects with a readable reason. */
  onFindSimilar: (item: TourListItem) => Promise<ShownSuggestion[]>;
  /** The id under which the hut now stands in the list, or null when it could not be added. */
  onAddSimilar: (hut: ShownSuggestion) => Promise<string | null>;
  /** Null while none is known. */
  photoOf: (hut: PhotoPlace) => HutPhoto | null;
  onClose: () => void;
  /** The hut that was shown over the map is closed. */
  onLeaveHut: () => void;
}

const MAX_COMPARED = 3;

const svg = (paths: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const CLOSE_SVG = svg('<path d="M5 5l14 14M19 5 5 19"/>');
const PLUS_SVG = svg('<path d="M12 5v14M5 12h14"/>');
const FILTER_SVG = svg('<path d="M3 6h18M7 12h10M10 18h4"/>');
const PREV_SVG = svg('<path d="m15 5-7 7 7 7"/>');
const NEXT_SVG = svg('<path d="m9 5 7 7-7 7"/>');
const COMPARE_SVG = svg('<path d="M12 3v18M4 7h5v10H4zM15 7h5v10h-5z"/>');
const DOWN_SVG = svg('<path d="M12 5v14m6-6-6 6-6-6"/>');
const UP_SVG = svg('<path d="M12 19V5m6 6-6-6-6 6"/>');
const CHEVRON_SVG = svg('<path d="m6 9 6 6 6-6"/>');
const CHECK_SVG = svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>');
const LINK_SVG = svg('<path d="M14 4h6v6M20 4l-9 9M18 14v6H4V6h6"/>');

const CHIPS: Array<{ id: TourAttribute; label: string }> = [
  { id: 'hut', label: 'Hut' },
  { id: 'hike', label: 'Hike' },
  { id: 'ski', label: 'Ski' },
  { id: 'bivy', label: 'Bivy' },
  { id: 'lake', label: 'Lake' },
];

const SORT_LABELS: Record<TourListSort, string> = {
  weather: 'Weather',
  benefit: 'Cost Benefit',
  climb: 'Climb',
  drive: 'Drive',
};

type LimitKey = keyof TourLimits;

/** A handle at its end of the slider leaves that end open. */
const LIMITS: Array<{ key: LimitKey; label: string; min: number; max: number; step: number; text: (v: number) => string }> = [
  { key: 'climb', label: 'Climb', min: 0, max: 2600, step: 100, text: (v) => `${v} m` },
  { key: 'drive', label: 'Drive', min: 0, max: 330, step: 30, text: formatDrive },
  { key: 'benefit', label: 'Cost Benefit', min: 0, max: 20, step: 1, text: String },
];

function rangeText({ min, max }: LimitRange, text: (v: number) => string): string {
  if (min !== null && max !== null) return `${text(min)} – ${text(max)}`;
  if (min !== null) return `min ${text(min)}`;
  return max !== null ? `max ${text(max)}` : 'Any';
}

interface Metric {
  label: string;
  value: (item: TourListItem) => number | null;
  max: number;
  text: (value: number) => string;
  color: (value: number) => string;
  isHighBest: boolean;
}

const oneDecimal = (v: number) => String(Math.round(v * 10) / 10);
const altitudeOf = ({ hut, goal }: CatalogTour) => hut?.altitudeM || goal.elevationM || null;

const METRICS = {
  weather: {
    label: 'Weather',
    value: (i) => i.weather,
    max: 100,
    text: (v) => String(Math.round(v)),
    color: (v) => (v >= 70 ? 'var(--tl-green)' : v >= 50 ? 'var(--tl-yellow)' : 'var(--tl-red)'),
    isHighBest: true,
  },
  benefit: { label: 'Cost Benefit', value: benefitScore, max: 20, text: (v) => v.toFixed(1), color: () => 'var(--accent)', isHighBest: true },
  climb: { label: 'Climb', value: (i) => i.climbM, max: 2500, text: (v) => `${Math.round(v)} m`, color: () => 'var(--tl-red)', isHighBest: false },
  distance: { label: 'Distance', value: (i) => i.distanceKm, max: 20, text: (v) => `${oneDecimal(v)} km`, color: () => 'var(--tl-orange)', isHighBest: false },
  drive: { label: 'Drive', value: (i) => i.driveMinutes, max: 300, text: formatDrive, color: () => 'var(--tl-yellow)', isHighBest: false },
  time: { label: 'Time', value: (i) => i.durationMin, max: 720, text: formatDrive, color: () => 'var(--tl-orange)', isHighBest: false },
  altitude: { label: 'Altitude', value: (i) => altitudeOf(i.tour), max: 4000, text: (v) => `${Math.round(v)} m`, color: () => 'var(--tl-blue)', isHighBest: true },
  food: { label: 'Food', value: (i) => i.tour.hut?.food ?? null, max: 3, text: (v) => `${oneDecimal(v)} / 3`, color: () => 'var(--tl-green)', isHighBest: true },
  view: { label: 'View', value: (i) => i.tour.hut?.pano ?? null, max: 3, text: (v) => `${oneDecimal(v)} / 3`, color: () => 'var(--tl-green)', isHighBest: true },
} satisfies Record<string, Metric>;

type MetricKey = keyof typeof METRICS;

function barMarkup(key: MetricKey, item: TourListItem): string {
  const metric: Metric = METRICS[key];
  const value = metric.value(item);
  if (value === null) return `<span class="tl-track${key === 'weather' && item.isRating ? ' rating' : ''}"></span>`;
  const width = Math.max(0, Math.min(100, (value / metric.max) * 100));
  return `<span class="tl-track"><span style="width:${width.toFixed(1)}%;background:${metric.color(value)}"></span></span>`;
}

function valueText(key: MetricKey, item: TourListItem): string {
  const metric: Metric = METRICS[key];
  const value = metric.value(item);
  if (value !== null) return metric.text(value);
  return key === 'weather' && item.isRating ? '<span aria-label="Rating">…</span>' : '–';
}

const scoreRow = (key: MetricKey, item: TourListItem) =>
  `<div class="tl-score"><span>${METRICS[key].label}</span>${barMarkup(key, item)}<b>${valueText(key, item)}</b></div>`;

const miniMarkup = (key: MetricKey, item: TourListItem, label: string = METRICS[key].label) =>
  `<div class="tl-mini"><span>${escapeHtml(label)}</span><b>${valueText(key, item)}</b>${barMarkup(key, item)}</div>`;

/** A hut shows what is missing. For other tours only what is known has a place. */
const isShown = (key: MetricKey, item: TourListItem) => Boolean(item.tour.hut) || METRICS[key].value(item) !== null;

function scoresMarkup(item: TourListItem, withWeather: boolean): string {
  const reason = !item.isRating && item.weatherReason;
  return `
    ${withWeather ? scoreRow('weather', item) + (reason ? `<p class="tl-reason">${escapeHtml(reason)}</p>` : '') : ''}
    ${isShown('benefit', item) ? scoreRow('benefit', item) : ''}`;
}

/** Ridges drawn from the id, so that a tour without a photo always looks the same. */
export function terrainSvg(id: string): string {
  let seed = 2166136261;
  for (const char of id) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
  const random = () => {
    seed = Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x9e3779b9;
    return ((seed ^ (seed >>> 13)) >>> 0) / 4294967296;
  };
  const ridge = (base: number, height: number) => {
    let points = [random(), random() + 0.6, random(), random() + 0.4, random()].map((v) => v * 0.7);
    for (let size = 0.3; size > 0.02; size *= 0.48) {
      points = points.flatMap((p, i) =>
        i === 0 ? [p] : [(points[i - 1] + p) / 2 + (random() - 0.5) * size, p]
      );
    }
    return points.map((p, i) => `${((i / (points.length - 1)) * 320).toFixed(1)},${(base - p * height).toFixed(1)}`).join('L');
  };
  const layer = (base: number, height: number, fill: string, line: string) => {
    const top = ridge(base, height);
    return `<path d="M${top}L320,200L0,200Z" fill="${fill}"/><path d="M${top}" fill="none" stroke="${line}" stroke-width="1"/>`;
  };
  return `<svg class="tl-photo tl-terrain" viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice" aria-hidden="true">${
    layer(112, 84, '#2a323c', '#4b5663') + layer(142, 72, '#20262e', '#38414c') + layer(176, 62, '#171b21', '#2a313a')
  }</svg>`;
}

export function photoUrl(photo: string | undefined): string | null {
  if (!photo) return null;
  if (/^https:\/\//i.test(photo)) return sanitizeHttpUrl(photo);
  return `${import.meta.env.BASE_URL}huts/${encodeURIComponent(photo)}`;
}

function photoMarkup({ tour, photo }: TourListItem, isLazy = true): string {
  const url = photoUrl(tour.hut?.photo ?? photo?.url);
  return url
    ? `<img class="tl-photo" src="${escapeHtml(url)}" alt="" data-photo-of="${escapeHtml(tour.id)}" ${isLazy ? 'loading="lazy" ' : ''}decoding="async" draggable="false" />`
    : terrainSvg(tour.id);
}

function captionMarkup(tour: CatalogTour): string {
  const altitude = altitudeOf(tour);
  const tags = tour.hut
    ? tour.hut.perks
    : CHIPS.filter(({ id }) => tour.attributes.includes(id)).map(({ label }) => label);
  const facts = [altitude === null ? '' : `${Math.round(altitude)} m`, ...tags].filter(Boolean).join(' · ');
  return `<div class="tl-caption"><h2>${escapeHtml(tour.name)}</h2><p>${escapeHtml(facts)}</p></div>`;
}

/** The parts of a card. Each is only rebuilt when its own markup changes. */
export function cardMarkup(item: TourListItem, withWeather: boolean): { media: string; body: string; pending: string } {
  const { tour } = item;
  const name = escapeHtml(tour.name);
  const minis = (['climb', 'distance', 'drive'] as const).filter((key) => isShown(key, item));
  return {
    media: `${photoMarkup(item)}${captionMarkup(tour)}
      <button type="button" class="tl-open" data-act="open" aria-label="${name}"></button>
      <button type="button" class="tl-round tl-compare" data-act="pick" aria-pressed="false" aria-label="Compare ${name}">${COMPARE_SVG}</button>`,
    body: `${scoresMarkup(item, withWeather)}${
      minis.length ? `<div class="tl-minis">${minis.map((key) => miniMarkup(key, item)).join('')}</div>` : ''
    }`,
    pending: item.isPending
      ? `<span>Only on this device</span><button type="button" class="tl-btn" data-act="save" aria-label="Save ${name}">Save</button>`
      : '',
  };
}

const RATED_PERKS = ['Lake', 'River', 'Glacier'];

function ratingMarkup({ food, pano, perks }: HutFacts): string {
  const row = (label: string, act: string, value: number | null) => `
    <div class="tl-pending-row"><span>${label}</span>
      <div class="tl-rate" role="group" aria-label="${label}">${[0, 1, 2, 3]
        .map((n) => `<button type="button" class="tl-chip" data-act="${act}-${n}" aria-pressed="${value === n}">${n}</button>`)
        .join('')}</div>
    </div>`;
  return `${row('View', 'pano', pano)}${row('Food', 'food', food)}
    <div class="tl-pending-row"><span>Nearby</span>
      <div class="tl-rate" role="group" aria-label="Nearby">${RATED_PERKS.map(
        (perk) => `<button type="button" class="tl-chip" data-act="perk-${perk}" aria-pressed="${perks.includes(perk)}">${perk}</button>`
      ).join('')}</div>
    </div>`;
}

function hostOf(url: string): string {
  return new URL(url).hostname.replace(/^www\./, '');
}

/** The parts of the opened tour, from top to bottom. */
export function detailMarkup(item: TourListItem, withWeather: boolean, homeName: string, isDeleting = false) {
  const { tour } = item;
  const worth = tour.hut ? costBenefit(tour.hut) : null;
  const parts = worth
    ? [
        { label: 'View', value: worth.parts.view, color: 'var(--tl-green)' },
        { label: 'Altitude', value: worth.parts.altitude, color: 'var(--tl-blue)' },
        { label: 'Food', value: worth.parts.food, color: 'var(--accent)' },
        { label: 'Water', value: worth.parts.water, color: 'var(--tl-teal)' },
      ].filter((p) => p.value > 0)
    : [];
  const minis = (['climb', 'distance', 'time', 'drive', 'altitude', 'food', 'view'] as const).filter((key) =>
    key === 'time' ? item.durationMin !== null : isShown(key, item)
  );
  const website = sanitizeHttpUrl(tour.hut?.website);
  const credit = tour.hut?.photo ? tour.hut.photoCredit : item.photo?.credit;
  const creditPage = tour.hut?.photo ? null : sanitizeHttpUrl(item.photo?.page);
  return {
    hero: photoMarkup(item, false) + captionMarkup(tour),
    scores: scoresMarkup(item, withWeather).trim(),
    facts: minis.length
      ? `<div class="tl-grid">${minis
          .map((key) => miniMarkup(key, item, key === 'drive' && homeName ? `Drive from ${homeName}` : undefined))
          .join('')}</div>`
      : '',
    worth: worth
      ? `<h3>Cost Benefit</h3>
        <div class="tl-sum">
          <div><span>Benefit</span><b>${worth.benefit.toFixed(1)}</b></div><i>÷</i>
          <div><span>Effort</span><b>${worth.effort.toFixed(2)}</b></div><i>=</i>
          <div><span>Score</span><b class="tl-amber">${worth.score.toFixed(1)}</b></div>
        </div>
        <div class="tl-parts" aria-hidden="true">${parts.map((p) => `<span style="flex:${p.value.toFixed(3)};background:${p.color}"></span>`).join('')}</div>
        <div class="tl-legend">${parts.map((p) => `<span><i style="background:${p.color}"></i>${p.label} ${p.value.toFixed(1)}</span>`).join('')}</div>`
      : '',
    pending: item.isPending
      ? `${tour.hut ? ratingMarkup(tour.hut) : ''}
        <div class="tl-pending-row"><span>Only on this device</span><button type="button" class="tl-btn" data-act="save">Save</button></div>
        <div class="tl-pending-row">
          <button type="button" class="tl-text-btn" data-act="share">No GitHub? Share as proposal</button>
          <button type="button" class="tl-text-btn danger" data-act="delete">${isDeleting ? 'Delete for good?' : 'Delete'}</button>
        </div>`
      : '',
    more: `${tour.way && wayFacts(tour.way).length > 0 ? `<p class="tl-way">Route: ${wayFacts(tour.way).join(' · ')}</p>` : ''}${website ? `<a class="tl-link" href="${escapeHtml(website)}" target="_blank" rel="noopener noreferrer">${escapeHtml(hostOf(website))}${LINK_SVG}</a>` : ''}${
      credit ? `<p class="tl-credit">Photo: ${creditPage ? `<a href="${escapeHtml(creditPage)}" target="_blank" rel="noopener noreferrer">${escapeHtml(credit)}</a>` : escapeHtml(credit)}</p>` : ''
    }`,
    foot: `${tour.attributes.includes('hut') ? '<button type="button" class="tl-secondary" data-act="similar">Similar huts</button>' : ''}<button type="button" class="tl-primary" data-act="plan">Plan tour</button>`,
  };
}

export function compareMarkup(items: TourListItem[], withWeather: boolean): string {
  const rows = (Object.keys(METRICS) as MetricKey[]).filter(
    (key) => (withWeather || key !== 'weather') && items.some((item) => METRICS[key].value(item) !== null || (key === 'weather' && item.isRating))
  );
  return `<h2 class="tl-compare-title">Compare</h2>
    <div class="tl-columns tl-compare-head">${items
      .map((item) => `<div><div class="tl-thumb">${photoMarkup(item, false)}</div><b>${escapeHtml(item.tour.name)}</b></div>`)
      .join('')}</div>
    ${rows
      .map((key) => {
        const metric: Metric = METRICS[key];
        // By what is shown, so that two equal numbers are never told apart
        const known = items.map(metric.value).filter((v) => v !== null);
        const best = metric.isHighBest ? Math.max(...known) : Math.min(...known);
        const hasBest = new Set(known.map(metric.text)).size > 1;
        return `<div class="tl-compare-row"><span>${metric.label}</span><div class="tl-columns">${items
          .map((item) => {
            const value = metric.value(item);
            const isBest = hasBest && value !== null && metric.text(value) === metric.text(best);
            return `<div${isBest ? ' class="best"' : ''}><b>${valueText(key, item)}${isBest ? '<i role="img" aria-label="Best"></i>' : ''}</b>${barMarkup(key, item)}</div>`;
          })
          .join('')}</div></div>`;
      })
      .join('')}`;
}

const pageMarkup = `
  <section class="tl-page" id="tour-list-panel" aria-label="Tours">
    <header class="tl-header">
      <div class="tl-header-in">
        <div class="tl-row tl-row-chips">
          <div class="tl-chips" role="group" aria-label="Kind of tour">
            ${CHIPS.map(({ id, label }) => `<button type="button" class="tl-chip" data-chip="${id}" aria-pressed="false">${label}</button>`).join('')}
          </div>
          <button type="button" class="tl-icon-btn" data-act="add" aria-label="Add a tour" title="Add a tour">${PLUS_SVG}</button>
          <button type="button" class="tl-icon-btn tl-close-page" data-act="close-page" aria-label="Close tours" title="Close">${CLOSE_SVG}</button>
        </div>
        <div class="tl-row tl-row-controls">
          <div class="tl-sort">
            <button type="button" class="tl-control tl-sort-btn" data-act="sort-menu" aria-expanded="false" aria-controls="tour-list-sort"></button>
            <div class="tl-sort-menu" id="tour-list-sort" role="group" aria-label="Sort by" hidden>
              ${(Object.keys(SORT_LABELS) as TourListSort[])
                .map((key) => `<button type="button" class="tl-sort-option" data-sort="${key}">${SORT_LABELS[key]}${CHECK_SVG}</button>`)
                .join('')}
              <div class="tl-sort-dir" role="group" aria-label="Direction">
                <button type="button" data-dir="asc">${UP_SVG}Ascending</button>
                <button type="button" data-dir="desc">${DOWN_SVG}Descending</button>
              </div>
            </div>
          </div>
          <button type="button" class="tl-control tl-filter-btn" data-act="filter" aria-label="Filter" aria-expanded="false" aria-controls="tour-list-filters">${FILTER_SVG}<span>Filter</span><b class="tl-count" hidden></b></button>
          <button type="button" class="tl-switch" data-act="weather" role="switch"><span>Weather</span><i></i></button>
        </div>
        <div class="tl-day" role="group" aria-label="Day">
          <button type="button" data-act="prev-day" aria-label="Day before">${PREV_SVG}</button>
          <span aria-live="polite"></span>
          <button type="button" data-act="next-day" aria-label="Day after">${NEXT_SVG}</button>
        </div>
        <div class="tl-filters" id="tour-list-filters" hidden>
          ${LIMITS.map(
            ({ key, label, min, max, step }) => `
              <div class="tl-limit">
                <span>${label}</span>
                <output for="tour-list-${key}-min tour-list-${key}-max"></output>
                <div class="slider-hit in-panel tl-range">${(['min', 'max'] as const)
                  .map(
                    (end) =>
                      `<input type="range" id="tour-list-${key}-${end}" data-limit="${key}" data-end="${end}" aria-label="${label} ${end}" min="${min}" max="${max}" step="${step}" />`
                  )
                  .join('')}</div>
              </div>`
          ).join('')}
          <div class="tl-filter-foot"><span class="tl-shown" role="status"></span><button type="button" class="tl-text-btn" data-act="reset">Reset</button></div>
        </div>
      </div>
    </header>
    <p class="tl-notice" role="alert" hidden></p>
    <div class="tl-scroll">
      <div class="tl-list"></div>
      <div class="tl-empty" hidden><p></p><button type="button" class="tl-btn" data-act="reset-all">Show all</button></div>
    </div>
    <div class="tl-tray" role="group" aria-label="Compare" hidden></div>
  </section>
  <dialog class="tl-sheet"><div class="tl-sheet-scroll"></div><p class="tl-notice" role="alert" hidden></p></dialog>`;

const DETAIL_PARTS = ['hero', 'scores', 'facts', 'worth', 'pending', 'more', 'foot'] as const;

type Sheet =
  | { kind: 'detail'; id: string }
  | { kind: 'compare'; ids: string[] }
  | { kind: 'similar'; id: string; found: SimilarHuts; added: Map<number, AddState> };

/** The markup each element was last filled with. */
const filled = new WeakMap<Element, string>();

/** Fills an element only if its markup is another one than before. The same button keeps the focus. */
function fill(el: Element, html: string): void {
  if (filled.get(el) === html) return;
  const focused = document.activeElement;
  const act = focused && el.contains(focused) ? (focused as HTMLElement).dataset.act : undefined;
  filled.set(el, html);
  el.innerHTML = html;
  if (act) el.querySelector<HTMLElement>(`[data-act="${act}"]`)?.focus({ preventScroll: true });
}

export class TourListPanel {
  private readonly container: HTMLElement;
  private readonly callbacks: TourListCallbacks;
  private readonly root = document.createElement('div');
  private readonly page: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly list: HTMLElement;
  private readonly dialog: HTMLDialogElement;
  private readonly sheetScroller: HTMLElement;
  private readonly cards = new Map<string, HTMLElement>();
  private view: TourListView | null = null;
  private scrollTop = 0;
  private picked: string[] = [];
  private sheet: Sheet | null = null;
  /** The open sheet has an entry in the browser history, so that "back" closes it. */
  private hasHistoryEntry = false;
  /** One hut over the map, without the list behind it. */
  private isAlone = false;
  /** Delete was tapped once. */
  private isDeleting = false;

  /** `container` must not lie in a part of the page that is cut off or below the bars, see tour-list.css. */
  constructor(container: HTMLElement, callbacks: TourListCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
    this.root.className = 'tl-root';
    this.root.innerHTML = pageMarkup;
    this.page = this.find('.tl-page');
    this.scroller = this.find('.tl-scroll');
    this.list = this.find('.tl-list');
    this.dialog = this.find('.tl-sheet');
    this.sheetScroller = this.find('.tl-sheet-scroll');
    this.bind();
  }

  /** Can be called as often as wanted: only what changed is touched. */
  render(view: TourListView): void {
    this.view = view;
    const isOpening = !this.root.isConnected;
    this.isAlone = false;
    this.page.hidden = false;
    if (isOpening) this.container.append(this.root);
    this.update();
    if (isOpening) this.scroller.scrollTop = this.scrollTop;
  }

  /** Shows one hut over the map, with the same view as from the list. Called again, it takes over what changed. */
  renderHut(view: TourListView, id: string): void {
    this.view = view;
    if (this.isAlone) return this.update();
    this.isAlone = true;
    this.page.hidden = true;
    this.container.append(this.root);
    this.update();
    this.openSheet({ kind: 'detail', id });
  }

  private leaveHut(): void {
    if (!this.isAlone) return;
    this.isAlone = false;
    this.root.remove();
    this.callbacks.onLeaveHut();
  }

  /** Shows one tour of the list. */
  open(id: string): void {
    if (!this.itemOf(id) || !this.root.isConnected) return;
    if (this.sheet) this.dialog.close();
    this.openSheet({ kind: 'detail', id });
  }

  hide(): void {
    if (!this.root.isConnected) return;
    if (!this.isAlone) this.scrollTop = this.scroller.scrollTop;
    // The history entry stays: going back is not finished before the caller changes the address
    this.hasHistoryEntry = false;
    this.sheet = null;
    this.toggleSortMenu(false);
    this.dialog.close();
    this.leaveHut();
    this.root.remove();
  }

  private find<T extends HTMLElement>(selector: string): T {
    return this.root.querySelector<T>(selector)!;
  }

  private itemOf(id: string | undefined): TourListItem | undefined {
    return this.view?.items.find((item) => item.tour.id === id);
  }

  private changeState(change: Partial<TourListState>): void {
    if (!this.view) return;
    const state = { ...this.view.state, ...change };
    // Shown at once, whatever the caller does with it
    this.view = { ...this.view, state };
    this.update();
    this.callbacks.onChangeState(state);
  }

  private update(): void {
    if (!this.view) return;
    const { items, state } = this.view;
    const shown = visibleTours(items, state);
    this.picked = this.picked.filter((id) => this.itemOf(id));
    this.updateHeader(shown.length);
    this.updateList(shown);
    this.updateTray();
    this.updateSheet();
    for (const el of this.root.querySelectorAll<HTMLElement>('.tl-notice')) {
      el.hidden = this.view.notice === '';
      if (el.textContent !== this.view.notice) el.textContent = this.view.notice;
    }
  }

  private updateHeader(shownCount: number): void {
    const { items, state, dateLabel, canPrev, canNext } = this.view!;
    for (const chip of this.root.querySelectorAll<HTMLElement>('[data-chip]')) {
      chip.setAttribute('aria-pressed', String(state.attributes.has(chip.dataset.chip as TourAttribute)));
    }
    const sort = effectiveSort(state);
    const isDescending = effectiveDescending(state);
    const sortButton = this.find('.tl-sort-btn');
    fill(sortButton, `${isDescending ? DOWN_SVG : UP_SVG}<span>${SORT_LABELS[sort]}</span>${CHEVRON_SVG}`);
    sortButton.setAttribute('aria-label', `Sort by ${SORT_LABELS[sort]}, ${isDescending ? 'descending' : 'ascending'}`);
    for (const option of this.root.querySelectorAll<HTMLElement>('[data-sort]')) {
      option.hidden = option.dataset.sort === 'weather' && !state.withWeather;
      option.setAttribute('aria-pressed', String(option.dataset.sort === sort));
    }
    for (const option of this.root.querySelectorAll<HTMLElement>('[data-dir]')) {
      option.setAttribute('aria-pressed', String((option.dataset.dir === 'desc') === isDescending));
    }

    this.find('[data-act="weather"]').setAttribute('aria-checked', String(state.withWeather));
    const day = this.find('.tl-day');
    day.hidden = !state.withWeather;
    const dayLabel = day.querySelector('span')!;
    if (dayLabel.textContent !== dateLabel) dayLabel.textContent = dateLabel;
    this.find<HTMLButtonElement>('[data-act="prev-day"]').disabled = !canPrev;
    this.find<HTMLButtonElement>('[data-act="next-day"]').disabled = !canNext;

    const count = activeFilterCount(state);
    const badge = this.find('.tl-count');
    badge.hidden = count === 0;
    badge.textContent = String(count);
    for (const { key, min, max, text } of LIMITS) {
      const range = state.limits[key];
      const [low, high] = this.limitInputs(key);
      low.value = String(range.min ?? min);
      high.value = String(range.max ?? max);
      low.setAttribute('aria-valuetext', range.min === null ? 'Any' : text(range.min));
      high.setAttribute('aria-valuetext', range.max === null ? 'Any' : text(range.max));
      const share = (input: HTMLInputElement) => String((Number(input.value) - min) / (max - min));
      low.parentElement!.style.setProperty('--from', share(low));
      low.parentElement!.style.setProperty('--to', share(high));
      low.closest('.tl-limit')!.querySelector('output')!.textContent = rangeText(range, text);
    }
    this.find('.tl-shown').textContent = `${shownCount} of ${items.length}`;
    this.find<HTMLButtonElement>('[data-act="reset"]').disabled = count === 0;
  }

  private updateList(shown: TourListItem[]): void {
    const { items, state } = this.view!;
    const scrollTop = this.scroller.scrollTop;
    const focused = document.activeElement as HTMLElement | null;

    const known = new Set(items.map((item) => item.tour.id));
    for (const [id, card] of this.cards) {
      if (known.has(id)) continue;
      card.remove();
      this.cards.delete(id);
    }
    const isFull = this.picked.length >= MAX_COMPARED;
    const wanted = shown.map((item) => {
      const { id } = item.tour;
      let card = this.cards.get(id);
      if (!card) {
        card = document.createElement('article');
        card.className = 'tl-card';
        card.dataset.id = id;
        card.innerHTML = '<div class="tl-media"></div><div class="tl-body"></div><div class="tl-pending"></div>';
        this.cards.set(id, card);
      }
      const markup = cardMarkup(item, state.withWeather);
      fill(card.children[0], markup.media);
      fill(card.children[1], markup.body);
      fill(card.children[2], markup.pending);
      const compare = card.querySelector<HTMLButtonElement>('.tl-compare')!;
      const isPicked = this.picked.includes(id);
      compare.setAttribute('aria-pressed', String(isPicked));
      compare.disabled = isFull && !isPicked;
      return card;
    });

    const wantedSet = new Set(wanted);
    for (const card of [...this.list.children]) if (!wantedSet.has(card as HTMLElement)) card.remove();
    wanted.forEach((card, i) => {
      const there = this.list.children[i];
      if (there !== card) this.list.insertBefore(card, there ?? null);
    });
    // A card that moved to another place has lost the focus
    if (focused && focused !== document.activeElement && this.list.contains(focused)) focused.focus({ preventScroll: true });
    if (this.scroller.scrollTop !== scrollTop) this.scroller.scrollTop = scrollTop;

    const empty = this.find('.tl-empty');
    empty.hidden = shown.length > 0;
    empty.querySelector('p')!.textContent = items.length === 0 ? 'No tours yet' : 'No tour matches';
    empty.querySelector('button')!.hidden = items.length === 0;
  }

  private updateTray(): void {
    const tray = this.find('.tl-tray');
    tray.hidden = this.picked.length === 0;
    this.page.classList.toggle('has-tray', !tray.hidden);
    fill(
      tray,
      this.picked
        .map((id) => {
          const item = this.itemOf(id)!;
          const { tour } = item;
          return `<button type="button" class="tl-thumb" data-act="unpick" data-unpick="${escapeHtml(id)}" aria-label="Remove ${escapeHtml(tour.name)}">${photoMarkup(item, false)}<i>${CLOSE_SVG}</i></button>`;
        })
        .join('') + `<button type="button" class="tl-primary" data-act="compare" ${this.picked.length < 2 ? 'disabled' : ''}>Compare</button>`
    );
  }

  private updateSheet(): void {
    if (!this.sheet) return;
    const { state, homeName } = this.view!;
    if (this.sheet.kind === 'compare') {
      const items = this.sheet.ids.map((id) => this.itemOf(id)).filter((item) => item !== undefined);
      if (items.length < 2) return this.closeSheet();
      const body = this.sheetScroller.querySelector<HTMLElement>('.tl-compare-body')!;
      body.style.setProperty('--n', String(items.length));
      fill(body, compareMarkup(items, state.withWeather));
      return;
    }
    const item = this.itemOf(this.sheet.id);
    if (!item) return this.closeSheet();
    if (this.sheet.kind === 'similar') {
      const { found, added } = this.sheet;
      return fill(this.sheetScroller.querySelector('.tl-similar-list')!, similarMarkup(found, added, this.callbacks.photoOf));
    }
    const markup = detailMarkup(item, state.withWeather, homeName, this.isDeleting);
    for (const part of DETAIL_PARTS) fill(this.sheetScroller.querySelector(`.tl-${part}`)!, markup[part]);
  }

  private openSheet(sheet: Sheet): void {
    this.showInSheet(sheet);
    this.dialog.showModal();
    this.sheetScroller.scrollTop = 0;
    history.pushState(null, '', location.href);
    this.hasHistoryEntry = true;
  }

  /** Also turns the open sheet into another one. */
  private showInSheet(sheet: Sheet): void {
    this.sheet = sheet;
    this.isDeleting = false;
    const tourName = sheet.kind === 'compare' ? '' : (this.itemOf(sheet.id)?.tour.name ?? '');
    const label = { detail: tourName, compare: 'Compare', similar: `Similar to ${tourName}` }[sheet.kind];
    this.dialog.setAttribute('aria-label', label);
    this.dialog.classList.toggle('wide', sheet.kind === 'compare');
    this.sheetScroller.innerHTML = `
      <button type="button" class="tl-round tl-close" data-act="close" aria-label="Close">${CLOSE_SVG}</button>
      ${
        {
          detail: () => DETAIL_PARTS.map((part) => `<div class="tl-part tl-${part}"></div>`).join(''),
          compare: () => '<div class="tl-compare-body"></div>',
          similar: () => `<header class="tl-similar-title">
              <button type="button" class="tl-icon-btn" data-act="back" aria-label="Back to ${escapeHtml(tourName)}">${PREV_SVG}</button>
              <h2>${escapeHtml(label)}</h2>
            </header>
            <div class="tl-similar-list"></div>`,
        }[sheet.kind]()
      }`;
    this.updateSheet();
    this.sheetScroller.scrollTop = 0;
  }

  private async showSimilar(item: TourListItem): Promise<void> {
    const sheet: Sheet = { kind: 'similar', id: item.tour.id, found: 'searching', added: new Map() };
    this.showInSheet(sheet);
    this.sheetScroller.querySelector<HTMLElement>('[data-act="back"]')?.focus({ preventScroll: true });
    try {
      const huts = await this.callbacks.onFindSimilar(item);
      sheet.found = huts.length > 0 ? { huts } : { problem: 'No similar hut that is not in the list yet' };
    } catch (err) {
      sheet.found = { problem: err instanceof Error ? err.message : 'Not found' };
    }
    if (this.sheet === sheet) this.updateSheet();
  }

  private async addSimilar(index: number): Promise<void> {
    const { sheet } = this;
    if (sheet?.kind !== 'similar' || typeof sheet.found !== 'object' || !('huts' in sheet.found) || sheet.added.has(index)) return;
    sheet.added.set(index, 'adding');
    this.updateSheet();
    const tourId = await this.callbacks.onAddSimilar(sheet.found.huts[index]);
    if (tourId === null) sheet.added.delete(index);
    else sheet.added.set(index, { tourId });
    if (this.sheet === sheet) this.updateSheet();
  }

  /** `then` runs once the history is back at the list, so that it can change the address itself. */
  private closeSheet(then?: () => void): void {
    if (!this.sheet) return;
    this.sheet = null;
    this.dialog.close();
    this.leaveHut();
    if (!this.hasHistoryEntry) {
      then?.();
      return;
    }
    this.hasHistoryEntry = false;
    // The map may have written its place into the address meanwhile
    const { href } = location;
    let isDone = false;
    const done = () => {
      if (isDone) return;
      isDone = true;
      window.removeEventListener('popstate', done);
      if (location.href !== href) history.replaceState(null, '', href);
      then?.();
    };
    window.addEventListener('popstate', done);
    window.setTimeout(done, 400);
    history.back();
  }

  private limitInputs(key: LimitKey): [HTMLInputElement, HTMLInputElement] {
    return [this.find(`[data-limit="${key}"][data-end="min"]`), this.find(`[data-limit="${key}"][data-end="max"]`)];
  }

  private changeSort(change: Pick<TourListState, 'sort' | 'isDescending'>): void {
    this.changeState(change);
    this.scroller.scrollTop = 0;
  }

  private toggleSortMenu(isOpen = this.find('.tl-sort-menu').hidden): void {
    this.find('.tl-sort-menu').hidden = !isOpen;
    this.find('.tl-sort-btn').setAttribute('aria-expanded', String(isOpen));
  }

  private toggleFilters(isOpen = this.find('.tl-filters').hidden): void {
    this.find('.tl-filters').hidden = !isOpen;
    this.find('.tl-filter-btn').setAttribute('aria-expanded', String(isOpen));
  }

  private act(act: string, el: HTMLElement): void {
    if (!this.view) return;
    const { state } = this.view;
    const id = el.closest<HTMLElement>('[data-id]')?.dataset.id ?? (this.sheet && this.sheet.kind !== 'compare' ? this.sheet.id : undefined);
    const item = this.itemOf(id);
    switch (act) {
      case 'add':
        return this.callbacks.onAdd();
      case 'close-page':
        return this.callbacks.onClose();
      case 'sort-menu':
        return this.toggleSortMenu();
      case 'filter':
        return this.toggleFilters();
      case 'weather':
        return this.changeState({ withWeather: !state.withWeather });
      case 'prev-day':
        return this.callbacks.onChangeDay(-1);
      case 'next-day':
        return this.callbacks.onChangeDay(1);
      case 'reset':
        return this.changeState({ limits: NO_LIMITS });
      case 'reset-all':
        return this.changeState({ limits: NO_LIMITS, attributes: new Set() });
      case 'compare':
        return this.openSheet({ kind: 'compare', ids: [...this.picked] });
      case 'close':
        return this.closeSheet();
      case 'add-similar':
        return void this.addSimilar(Number(el.dataset.index));
      case 'open-added': {
        const added = this.sheet?.kind === 'similar' ? this.sheet.added.get(Number(el.dataset.index)) : undefined;
        if (typeof added === 'object' && this.itemOf(added.tourId)) this.showInSheet({ kind: 'detail', id: added.tourId });
        return;
      }
      case 'unpick':
        this.picked = this.picked.filter((p) => p !== el.dataset.unpick);
        return this.update();
    }
    if (!item) return;
    const [kind, value] = act.split('-');
    if (kind === 'food' || kind === 'pano') return this.callbacks.onRateHut(item, { [kind]: Number(value) });
    if (kind === 'perk') {
      const perks = item.tour.hut?.perks ?? [];
      return this.callbacks.onRateHut(item, {
        perks: perks.includes(value) ? perks.filter((p) => p !== value) : [...perks, value],
      });
    }
    switch (act) {
      case 'open':
        return this.openSheet({ kind: 'detail', id: item.tour.id });
      case 'similar':
        return void this.showSimilar(item);
      case 'back':
        return this.showInSheet({ kind: 'detail', id: item.tour.id });
      case 'pick':
        this.picked = this.picked.includes(item.tour.id)
          ? this.picked.filter((p) => p !== item.tour.id)
          : [...this.picked, item.tour.id].slice(0, MAX_COMPARED);
        return this.update();
      case 'plan':
        return this.closeSheet(() => this.callbacks.onPlan(item));
      case 'save':
        return this.callbacks.onSave(item);
      case 'share':
        return this.callbacks.onShareProposal(item);
      case 'delete':
        if (this.isDeleting) return this.closeSheet(() => this.callbacks.onDelete(item));
        this.isDeleting = true;
        return this.updateSheet();
    }
  }

  private bind(): void {
    this.root.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      if (target === this.dialog) return this.closeSheet();
      if (!this.find('.tl-sort-menu').hidden && !target.closest('.tl-sort')) {
        this.toggleSortMenu(false);
        // A tap on the list only closes the menu
        if (this.scroller.contains(target)) return;
      }
      const option = target.closest<HTMLElement>('[data-sort], [data-dir]');
      if (option && this.view) {
        const sort = option.dataset.sort as TourListSort | undefined;
        if (!sort) return this.changeSort({ sort: effectiveSort(this.view.state), isDescending: option.dataset.dir === 'desc' });
        if (sort !== effectiveSort(this.view.state)) this.changeSort({ sort, isDescending: startsDescending(sort) });
        return;
      }
      const button = target.closest<HTMLElement>('[data-act]');
      if (button) return this.act(button.dataset.act!, button);
      const chip = target.closest<HTMLElement>('[data-chip]');
      if (chip && this.view) {
        const attributes = new Set(this.view.state.attributes);
        const id = chip.dataset.chip as TourAttribute;
        if (!attributes.delete(id)) attributes.add(id);
        return this.changeState({ attributes });
      }
      const body = target.closest<HTMLElement>('.tl-body');
      if (body) this.act('open', body);
    });

    for (const { key, min, max, step } of LIMITS) {
      const [low, high] = this.limitInputs(key);
      attachTouchSlider(low.parentElement!, [low, high], { scrolls: true });
      const change = (range: Partial<LimitRange>) => {
        if (!this.view) return;
        const { limits } = this.view.state;
        this.changeState({ limits: { ...limits, [key]: { ...limits[key], ...range } } });
      };
      // The handles stay a step apart
      low.addEventListener('input', () => {
        const value = Math.min(Number(low.value), Number(high.value) - step);
        change({ min: value <= min ? null : value });
      });
      high.addEventListener('input', () => {
        const value = Math.max(Number(high.value), Number(low.value) + step);
        change({ max: value >= max ? null : value });
      });
    }

    // Load errors do not bubble
    this.root.addEventListener(
      'error',
      (e) => {
        const img = e.target as HTMLElement;
        if (img.dataset?.photoOf !== undefined) img.outerHTML = terrainSvg(img.dataset.photoOf);
      },
      true
    );

    this.dialog.addEventListener('cancel', (e) => {
      e.preventDefault();
      this.closeSheet();
    });
    // The browser may close it without asking, for example on the second Escape
    this.dialog.addEventListener('close', () => this.closeSheet());
    window.addEventListener('popstate', () => {
      this.hasHistoryEntry = false;
      this.closeSheet();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !this.root.isConnected || this.sheet) return;
      // Not while something else, such as the search, has the focus
      const { activeElement } = document;
      if (activeElement && activeElement !== document.body && !this.page.contains(activeElement)) return;
      if (!this.find('.tl-sort-menu').hidden) {
        this.toggleSortMenu(false);
        this.find('.tl-sort-btn').focus();
      } else if (this.find('.tl-filters').hidden) this.callbacks.onClose();
      else {
        this.toggleFilters(false);
        this.find('.tl-filter-btn').focus();
      }
    });
  }
}
