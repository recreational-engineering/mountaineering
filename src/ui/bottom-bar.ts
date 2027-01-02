import {
  CLOUD_ABOVE_RED_HEX,
  CLOUD_CLEAR_GREEN_HEX,
  LAYER_LEGENDS,
  segmentCss,
  type LegendSegment,
} from '../config/scales';
import type { ObservedDay } from '../data/satellite-clouds';
import type { LayerId } from '../types';
import { escapeHtml } from '../utils/html';
import { formatSliderTime, HourScrubber, LAST_HOUR } from './hour-scrubber';
import { attachTouchSlider } from './touch-slider';

export interface BottomBarCallbacks {
  onDateChange: (dateStr: string) => void;
  /** Always a full hour. More changes may follow right away while the slider is dragged. */
  onHourChange: (hour: number) => void;
  /** Once per animation frame while `getPosition` moves between the hours. */
  onPositionChange: () => void;
}

const KEY_STEPS: Record<string, number> = {
  ArrowRight: 1,
  ArrowUp: 1,
  ArrowLeft: -1,
  ArrowDown: -1,
  PageUp: 3,
  PageDown: -3,
  Home: -LAST_HOUR,
  End: LAST_HOUR,
};

export function formatDateLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
}

export type LegendRanges = Partial<Record<LayerId, { min: number; max: number }>>;

function formatRange(id: LayerId, range: { min: number; max: number }): string {
  const digits = id === 'precip' ? 1 : 0;
  const fmt = (v: number) => v.toFixed(digits).replace(/^-(0(\.0)?)$/, '$1').replace('-', '−');
  const [lo, hi] = [fmt(range.min), fmt(range.max)];
  const unit = LAYER_LEGENDS[id].unit;
  return lo === hi ? `In view: ${lo} ${unit}` : `In view: ${lo} to ${hi} ${unit}`;
}

function segmentMarkup(segment: LegendSegment): string {
  const [low, high] = segment.ends ?? [];
  return `
    <div class="colorbar-segment" style="flex-grow:${segment.weight}">
      <div class="colorbar-gradient" style="background:${segmentCss(segment)}"></div>
      <div class="colorbar-labels">
        ${low ? `<span>${escapeHtml(low)}</span>` : ''}
        <span>${escapeHtml(segment.label)}</span>
        ${high ? `<span>${escapeHtml(high)}</span>` : ''}
      </div>
    </div>`;
}

/** Same at every hour. Only some restricted areas depend on the day, which the legend names. */
const LAYERS_WITHOUT_TIME = new Set<LayerId>(['satellite-snow', 'slope', 'zones']);

/** Whether the time bar would change nothing on the map. */
export const isWithoutTime = (activeLayers: LayerId[]): boolean =>
  activeLayers.length > 0 && activeLayers.every((id) => LAYERS_WITHOUT_TIME.has(id));

/** @param notes Short remarks beside the scale, for layers without a range. */
export function buildLegendMarkup(
  activeLayers: LayerId[],
  ranges: LegendRanges = {},
  notes: Partial<Record<LayerId, string>> = {}
): string {
  return activeLayers
    .map((id) => {
      const spec = LAYER_LEGENDS[id];

      if (id === 'cloud') {
        return `
          <div class="colorbar-pill" id="legend-${id}">
            <span class="colorbar-title">${escapeHtml(spec.title)}</span>
            <div class="colorbar-cloud-modes">
              <div class="colorbar-discrete-entry" title="No cloud vertically above this ground">
                <div class="colorbar-discrete-swatch" style="background:${CLOUD_CLEAR_GREEN_HEX}"></div>
                <div class="colorbar-labels"><span>No cloud above</span></div>
              </div>
              <div class="colorbar-discrete-entry" title="A cloud vertically above this ground, at any altitude">
                <div class="colorbar-discrete-swatch" style="background:${CLOUD_ABOVE_RED_HEX}"></div>
                <div class="colorbar-labels"><span>Cloud above</span></div>
              </div>
              <div class="colorbar-discrete-entry" title="3D translucent grey cloud models between ground and 4000 m">
                <div class="colorbar-discrete-swatch" style="background:linear-gradient(180deg, #dde3ea 0%, #7d8794 100%)"></div>
                <div class="colorbar-labels"><span>3D &lt; 4 km</span></div>
              </div>
            </div>
          </div>
        `;
      }

      const range = ranges[id];
      const note =
        id === 'avalanche-detail' ? 'Green ≠ safe' : range ? formatRange(id, range) : (notes[id] ?? '');

      if (spec.segments) {
        return `
          <div class="colorbar-pill" id="legend-${id}">
            <span class="colorbar-title">${escapeHtml(spec.title)}</span>
            <div class="colorbar-segments">${spec.segments.map(segmentMarkup).join('')}</div>
            ${note ? `<span class="colorbar-range">${escapeHtml(note)}</span>` : ''}
          </div>
        `;
      }

      return `
        <div class="colorbar-pill" id="legend-${id}">
          <span class="colorbar-title">${escapeHtml(spec.title)}</span>
          <div class="colorbar-track-wrap">
            <div class="colorbar-gradient" style="background:${spec.gradientCss}"></div>
            <div class="colorbar-labels">
              <span>${escapeHtml(spec.lowLabel)}</span>
              ${spec.midLabel ? `<span>${escapeHtml(spec.midLabel)}</span>` : ''}
              <span>${escapeHtml(spec.highLabel)}</span>
            </div>
          </div>
          ${note ? `<span class="colorbar-range${id === 'avalanche-detail' ? ' warn' : ''}">${escapeHtml(note)}</span>` : ''}
        </div>
      `;
    })
    .join('');
}

const percentOf = (hour: number) => `${+((Math.min(hour, LAST_HOUR) / LAST_HOUR) * 100).toFixed(2)}%`;

/** Colors of the slider's track: as strong as the share of the observations, with a line at the newest. */
export function observedTrackCss({ weights, newestHour }: ObservedDay): string {
  const stops = weights.map((w, hour) => `rgba(var(--observed-rgb), ${+w.toFixed(2)}) ${percentOf(hour)}`);
  const layers = [`linear-gradient(90deg, ${stops.join(', ')}) #000`];
  if (newestHour !== null) {
    layers.unshift(`linear-gradient(var(--ink-2), var(--ink-2)) ${percentOf(newestHour)} 0 / 1px 100% no-repeat`);
  }
  return layers.join(', ');
}

/** The words above the track. The time is that of the newest observation. */
export function observedLabel({ weights, newestHour }: ObservedDay, source: string): string {
  if (newestHour === null) return weights.some((w) => w === 1) ? source : '';
  const minutes = Math.floor(newestHour * 60 + 1e-6);
  const two = (v: number) => String(v).padStart(2, '0');
  return `${source} ${two(Math.floor(minutes / 60))}:${two(minutes % 60)}`;
}

export class BottomBar {
  private readonly bottomMount: HTMLElement;
  private readonly legendMount: HTMLElement;
  private readonly dateLabelEl: HTMLElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly timeSlider: HTMLInputElement;
  private readonly timeLabelEl: HTMLElement;
  private readonly sourceEl: HTMLElement;

  private dates: string[] = [];
  private dateIndex = 0;
  private continuous = false;
  private shownDateLabel = '';
  private frame: number | null = null;
  private readonly scrubber = new HourScrubber(
    12,
    () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );

  constructor(
    bottomMount: HTMLElement,
    legendMount: HTMLElement,
    private readonly callbacks: BottomBarCallbacks
  ) {
    this.bottomMount = bottomMount;
    this.legendMount = legendMount;

    bottomMount.innerHTML = `
      <div class="date-stepper" role="group" aria-label="Forecast date">
        <button type="button" class="date-arrow-btn" id="date-prev-btn" aria-label="Previous day" title="Previous day">&#8249;</button>
        <span class="date-display" id="date-display">—</span>
        <button type="button" class="date-arrow-btn" id="date-next-btn" aria-label="Next day" title="Next day">&#8250;</button>
      </div>
      <div class="time-slider-wrap">
        <div class="slider-hit" id="time-hour-hit">
          <div class="time-source" id="time-source" hidden><span></span><span>Forecast</span></div>
          <input type="range" id="time-hour-slider" class="time-slider" min="0" max="${LAST_HOUR}" step="any" value="12" aria-label="Time of day" />
        </div>
        <span class="time-display" id="time-hour-display">12:00</span>
      </div>
    `;

    this.prevBtn = bottomMount.querySelector<HTMLButtonElement>('#date-prev-btn')!;
    this.nextBtn = bottomMount.querySelector<HTMLButtonElement>('#date-next-btn')!;
    this.dateLabelEl = bottomMount.querySelector<HTMLElement>('#date-display')!;
    this.timeSlider = bottomMount.querySelector<HTMLInputElement>('#time-hour-slider')!;
    this.timeLabelEl = bottomMount.querySelector<HTMLElement>('#time-hour-display')!;
    this.sourceEl = bottomMount.querySelector<HTMLElement>('#time-source')!;

    this.prevBtn.addEventListener('click', () => {
      if (this.dateIndex > 0) {
        this.dateIndex--;
        this.settle();
        callbacks.onDateChange(this.dates[this.dateIndex]);
      }
    });

    this.nextBtn.addEventListener('click', () => {
      if (this.dateIndex < this.dates.length - 1) {
        this.dateIndex++;
        this.settle();
        callbacks.onDateChange(this.dates[this.dateIndex]);
      }
    });

    this.timeSlider.addEventListener('input', () => {
      const value = Number(this.timeSlider.value);
      this.move(() => this.scrubber.drag(value, performance.now()));
    });
    const release = () => {
      if (this.scrubber.isDragging) this.move(() => this.scrubber.release(performance.now()));
    };
    this.timeSlider.addEventListener('change', release);
    window.addEventListener('blur', release);
    attachTouchSlider(bottomMount.querySelector<HTMLElement>('#time-hour-hit')!, this.timeSlider);

    // The slider has no fixed steps, so the browser would move by fractions of an hour
    this.timeSlider.addEventListener('keydown', (e) => {
      const step = KEY_STEPS[e.key];
      if (!step || e.altKey || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      this.move(() => this.scrubber.glideTo(this.scrubber.hour + step, performance.now()));
    });
  }

  /**
   * The slider always follows the finger freely. With clouds on the map the time does too, otherwise
   * it reads the full hour that the map shows.
   */
  setContinuous(continuous: boolean): void {
    if (this.continuous === continuous) return;
    this.continuous = continuous;
    if (!continuous) this.settle();
  }

  /** Shows on the track which hours were observed, and by what, and which are forecast. Null shows nothing. */
  setObservedDay(day: ObservedDay | null, source = ''): void {
    this.sourceEl.hidden = day === null;
    if (!day) {
      this.timeSlider.style.removeProperty('--time-track');
      return;
    }
    this.timeSlider.style.setProperty('--time-track', observedTrackCss(day));
    const [observed, forecast] = this.sourceEl.children as unknown as HTMLElement[];
    observed.textContent = observedLabel(day, source);
    observed.style.minWidth = day.newestHour === null ? '' : percentOf(day.newestHour);
    forecast.hidden = day.weights.every((w) => w === 1);
  }

  /** Hour with fraction at which the clouds are shown. Whole unless the slider moves. */
  getPosition(): number {
    return this.scrubber.position;
  }

  /** Moves the slider to an hour that was chosen somewhere else. */
  goToHour(hour: number): void {
    this.move(() => this.scrubber.glideTo(hour, performance.now()));
  }

  /** Ends a drag or glide at once on its full hour. */
  settle(): void {
    this.scrubber.jumpTo(this.scrubber.hour);
    this.syncControls();
  }

  private move(change: () => void): void {
    const before = this.scrubber.hour;
    change();
    this.syncControls();
    if (this.scrubber.hour !== before) this.callbacks.onHourChange(this.scrubber.hour);
    this.frame ??= requestAnimationFrame(this.onFrame);
  }

  private readonly onFrame = (): void => {
    this.frame = null;
    const before = this.scrubber.position;
    if (this.scrubber.tick(performance.now()) !== before) {
      this.syncControls();
      if (this.continuous) this.callbacks.onPositionChange();
    }
    if (this.scrubber.isGliding) this.frame ??= requestAnimationFrame(this.onFrame);
  };

  setSchedule(dates: string[], selectedDate: string, hour: number): void {
    const shownDate = this.dates[this.dateIndex];
    this.dates = dates.length > 0 ? dates : [selectedDate];
    const idx = this.dates.indexOf(selectedDate);
    this.dateIndex = idx >= 0 ? idx : Math.min(1, this.dates.length - 1);
    // A forecast that arrives while the slider moves leaves the movement alone
    if (hour !== this.scrubber.hour || this.dates[this.dateIndex] !== shownDate) this.scrubber.jumpTo(hour);
    this.syncControls();
  }

  get day(): { label: string; canPrev: boolean; canNext: boolean } {
    return { label: this.dateLabelEl.textContent ?? '', canPrev: !this.prevBtn.disabled, canNext: !this.nextBtn.disabled };
  }

  /** For other places that show the day. */
  stepDay(days: 1 | -1): void {
    (days < 0 ? this.prevBtn : this.nextBtn).click();
  }

  private syncControls(): void {
    const cur = this.dates[this.dateIndex] ?? '';
    if (this.shownDateLabel !== cur) {
      this.shownDateLabel = cur;
      this.dateLabelEl.textContent = formatDateLabel(cur);
    }
    this.prevBtn.disabled = this.dateIndex <= 0;
    this.nextBtn.disabled = this.dateIndex >= this.dates.length - 1;
    // While dragging, the thumb belongs to the finger
    if (!this.scrubber.isDragging) this.timeSlider.value = String(this.scrubber.position);
    const time = formatSliderTime(this.continuous ? this.scrubber.target : this.scrubber.hour);
    this.timeLabelEl.textContent = time;
    this.timeSlider.setAttribute('aria-valuetext', time);
  }

  renderLegends(activeLayers: LayerId[], ranges: LegendRanges = {}, notes: Partial<Record<LayerId, string>> = {}): void {
    this.legendMount.innerHTML = buildLegendMarkup(activeLayers, ranges, notes);
    this.bottomMount.classList.toggle('without-time', isWithoutTime(activeLayers));
  }
}
