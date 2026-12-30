import {
  CLOUD_ABOVE_RED_HEX,
  CLOUD_CLEAR_GREEN_HEX,
  LAYER_LEGENDS,
} from '../config/scales';
import type { LayerId } from '../types';
import { escapeHtml } from '../utils/html';

export interface BottomBarCallbacks {
  onDateChange: (dateStr: string) => void;
  onHourChange: (hour: number) => void;
}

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
  private hour = 12;

  constructor(
    bottomMount: HTMLElement,
    legendMount: HTMLElement,
    callbacks: BottomBarCallbacks
  ) {
    this.legendMount = legendMount;

    bottomMount.innerHTML = `
      <div class="date-stepper" role="group" aria-label="Forecast date">
        <button type="button" class="date-arrow-btn" id="date-prev-btn" aria-label="Previous day" title="Previous day">&#8249;</button>
        <span class="date-display" id="date-display">—</span>
        <button type="button" class="date-arrow-btn" id="date-next-btn" aria-label="Next day" title="Next day">&#8250;</button>
      </div>
      <div class="time-slider-wrap">
        <input type="range" id="time-hour-slider" class="time-slider" min="0" max="23" step="1" value="12" aria-label="Time of day" />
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
        this.syncControls();
        callbacks.onDateChange(this.dates[this.dateIndex]);
      }
    });

    this.nextBtn.addEventListener('click', () => {
      if (this.dateIndex < this.dates.length - 1) {
        this.dateIndex++;
        this.syncControls();
        callbacks.onDateChange(this.dates[this.dateIndex]);
      }
    });

    this.timeSlider.addEventListener('input', () => {
      this.hour = Number(this.timeSlider.value);
      this.syncControls();
      callbacks.onHourChange(this.hour);
    });
  }

  setSchedule(dates: string[], selectedDate: string, hour: number): void {
    this.dates = dates.length > 0 ? dates : [selectedDate];
    const idx = this.dates.indexOf(selectedDate);
    this.dateIndex = idx >= 0 ? idx : Math.min(1, this.dates.length - 1);
    this.hour = Math.max(0, Math.min(23, Math.round(hour)));
    this.syncControls();
  }

  private syncControls(): void {
    const cur = this.dates[this.dateIndex] ?? '';
    this.dateLabelEl.textContent = formatDateLabel(cur);
    this.prevBtn.disabled = this.dateIndex <= 0;
    this.nextBtn.disabled = this.dateIndex >= this.dates.length - 1;
    this.timeSlider.value = String(this.hour);
    this.timeLabelEl.textContent = `${String(this.hour).padStart(2, '0')}:00`;
  }

  renderLegends(activeLayers: LayerId[], ranges: LegendRanges = {}): void {
    this.legendMount.innerHTML = buildLegendMarkup(activeLayers, ranges);
  }
}
