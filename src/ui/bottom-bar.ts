import { CLOUD_PIN_LEGEND_GRADIENT, LAYER_LEGENDS } from '../config/scales';
import type { LayerId, ViewportRange } from '../types';
import { escapeHtml } from '../utils/html';

export interface BottomBarCallbacks {
  onDateChange: (dateStr: string) => void;
  onHourChange: (hour: number) => void;
}

function formatDateLabel(dateStr: string): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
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

  renderLegends(
    activeLayers: LayerId[],
    ranges: Partial<Record<LayerId, ViewportRange | null>>,
    pinGroundAltM: number | null
  ): void {
    if (activeLayers.length === 0) {
      this.legendMount.innerHTML = '';
      return;
    }

    // Show horizontal colorbar(s) for active color overlay(s) (up to 2 stacked compactly)
    const shown = activeLayers.slice(0, 2);
    this.legendMount.innerHTML = shown
      .map((id) => {
        const spec = LAYER_LEGENDS[id];
        const range = ranges[id];
        const isCloudPin = id === 'cloud' && pinGroundAltM !== null;

        const gradient = isCloudPin ? CLOUD_PIN_LEGEND_GRADIENT : spec.gradientCss;
        const title = isCloudPin
          ? `Clouds vs Pin (${Math.round(pinGroundAltM)} m)`
          : spec.title;

        let low = spec.lowLabel;
        let mid = spec.midLabel ?? '';
        let high = spec.highLabel;
        let rangeStr = '';

        if (isCloudPin) {
          low = 'Below (Green)';
          mid = 'Pin alt';
          high = 'Above (Red)';
          if (range) {
            const fmtOff = (v: number) => `${v >= 0 ? '+' : ''}${Math.round(v)} m`;
            rangeStr = `View: ${fmtOff(range.min)} .. ${fmtOff(range.max)}`;
          }
        } else if (range && Number.isFinite(range.min) && Number.isFinite(range.max)) {
          const fmt = (v: number) =>
            id === 'precip' ? v.toFixed(1) : id === 'avalanche-detail' ? `${Math.round(v * 100)}%` : String(Math.round(v));
          const u = range.unit ? ` ${range.unit}` : '';
          rangeStr =
            id === 'avalanche-detail'
              ? `View: ${fmt(range.min)}–${fmt(range.max)} · green ≠ safe`
              : `View: ${fmt(range.min)}–${fmt(range.max)}${u}`;
        } else if (id === 'avalanche-detail') {
          rangeStr = 'Exposure aid (green ≠ safe)';
        }

        return `
          <div class="colorbar-pill" id="legend-${id}">
            <span class="colorbar-title">${escapeHtml(title)}</span>
            <div class="colorbar-track-wrap">
              <div class="colorbar-gradient" style="background:${gradient}"></div>
              <div class="colorbar-labels">
                <span>${escapeHtml(low)}</span>
                ${mid ? `<span>${escapeHtml(mid)}</span>` : ''}
                <span>${escapeHtml(high)}</span>
              </div>
            </div>
            ${rangeStr ? `<span class="colorbar-range">${escapeHtml(rangeStr)}</span>` : ''}
          </div>
        `;
      })
      .join('');
  }
}
