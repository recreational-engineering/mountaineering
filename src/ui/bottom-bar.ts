import {
  CLOUD_ABOVE_RED_HEX,
  CLOUD_CLEAR_GREEN_HEX,
  LAYER_LEGENDS,
} from '../config/scales';
import type { LayerId } from '../types';
import { escapeHtml } from '../utils/html';
import { formatSliderTime, HourScrubber, LAST_HOUR } from './hour-scrubber';

export interface BottomBarCallbacks {
  onDateChange: (dateStr: string) => void;
  /** Always a full hour. `isDragging` tells that more changes may follow right away. */
  onHourChange: (hour: number, isDragging: boolean) => void;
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

export function buildLegendMarkup(activeLayers: LayerId[], ranges: LegendRanges = {}): string {
  if (activeLayers.length === 0) return '';

  // Show horizontal colorbar(s) for active color overlay(s) (up to 2 stacked compactly)
  const shown = activeLayers.slice(0, 2);
  return shown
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
        id === 'avalanche-detail' ? 'Green ≠ safe' : range ? formatRange(id, range) : '';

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

export class BottomBar {
  private readonly legendMount: HTMLElement;
  private readonly dateLabelEl: HTMLElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly timeSlider: HTMLInputElement;
  private readonly timeLabelEl: HTMLElement;

  private dates: string[] = [];
  private dateIndex = 0;
  private continuous = false;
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
    this.legendMount = legendMount;

    bottomMount.innerHTML = `
      <div class="date-stepper" role="group" aria-label="Forecast date">
        <button type="button" class="date-arrow-btn" id="date-prev-btn" aria-label="Previous day" title="Previous day">&#8249;</button>
        <span class="date-display" id="date-display">—</span>
        <button type="button" class="date-arrow-btn" id="date-next-btn" aria-label="Next day" title="Next day">&#8250;</button>
      </div>
      <div class="time-slider-wrap">
        <input type="range" id="time-hour-slider" class="time-slider" min="0" max="${LAST_HOUR}" step="1" value="12" aria-label="Time of day" />
        <span class="time-display" id="time-hour-display">12:00</span>
      </div>
    `;

    this.prevBtn = bottomMount.querySelector<HTMLButtonElement>('#date-prev-btn')!;
    this.nextBtn = bottomMount.querySelector<HTMLButtonElement>('#date-next-btn')!;
    this.dateLabelEl = bottomMount.querySelector<HTMLElement>('#date-display')!;
    this.timeSlider = bottomMount.querySelector<HTMLInputElement>('#time-hour-slider')!;
    this.timeLabelEl = bottomMount.querySelector<HTMLElement>('#time-hour-display')!;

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
      this.move(() => {
        if (this.continuous) this.scrubber.drag(value, performance.now());
        else this.scrubber.jumpTo(value);
      });
    });
    const release = () => {
      if (this.scrubber.isDragging) this.move(() => this.scrubber.release(performance.now()));
    };
    // Not every browser sends all of these, and the pointer may be let go outside the slider
    this.timeSlider.addEventListener('change', release);
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    window.addEventListener('blur', release);

    // Without fixed steps the browser would move by fractions of an hour
    this.timeSlider.addEventListener('keydown', (e) => {
      const step = KEY_STEPS[e.key];
      if (!this.continuous || !step || e.altKey || e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      this.move(() => this.scrubber.glideTo(this.scrubber.hour + step, performance.now()));
    });
  }

  /** With clouds on the map the slider moves freely between the hours, otherwise in full hours. */
  setContinuous(continuous: boolean): void {
    if (this.continuous === continuous) return;
    this.continuous = continuous;
    this.timeSlider.step = continuous ? 'any' : '1';
    if (!continuous) this.settle();
  }

  /** Hour with fraction at which the clouds are shown. Whole unless the slider moves. */
  getPosition(): number {
    return this.scrubber.position;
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
    if (this.scrubber.hour !== before) {
      this.callbacks.onHourChange(this.scrubber.hour, this.scrubber.isDragging);
    }
    if (this.continuous) this.frame ??= requestAnimationFrame(this.onFrame);
  }

  private readonly onFrame = (): void => {
    this.frame = null;
    const before = this.scrubber.position;
    if (this.scrubber.tick(performance.now()) !== before) {
      this.syncControls();
      this.callbacks.onPositionChange();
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

  private syncControls(): void {
    const cur = this.dates[this.dateIndex] ?? '';
    this.dateLabelEl.textContent = formatDateLabel(cur);
    this.prevBtn.disabled = this.dateIndex <= 0;
    this.nextBtn.disabled = this.dateIndex >= this.dates.length - 1;
    // While dragging, the thumb belongs to the finger
    if (!this.scrubber.isDragging) this.timeSlider.value = String(this.scrubber.position);
    const time = formatSliderTime(this.scrubber.target);
    this.timeLabelEl.textContent = time;
    this.timeSlider.setAttribute('aria-valuetext', time);
  }

  renderLegends(activeLayers: LayerId[], ranges: LegendRanges = {}): void {
    this.legendMount.innerHTML = buildLegendMarkup(activeLayers, ranges);
  }
}
