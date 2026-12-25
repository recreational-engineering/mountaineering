import type { DemSample } from '../types';

export interface TimelineCallbacks {
  onHourChange: (hourIdx: number) => void;
}

function formatForecastTime(iso: string | undefined, hourIdx: number): string {
  if (!iso) return `+${hourIdx}h`;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return `+${hourIdx}h`;
  const day = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return `${day} ${time}`;
}

export class TimelineAndTelemetry {
  private readonly timelineEl: HTMLElement;
  private readonly slider: HTMLInputElement;
  private readonly label: HTMLElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly telemetryEl: HTMLElement;
  private playTimer: number | null = null;
  private times: string[] = [];
  private hourIdx = 0;

  constructor(container: HTMLElement, callbacks: TimelineCallbacks) {
    this.timelineEl = document.createElement('div');
    this.timelineEl.className = 'glass-pill timeline-bar hidden';
    this.timelineEl.id = 'forecast-timeline';
    this.timelineEl.innerHTML = `
      <button type="button" class="play-btn" id="timeline-play-btn" aria-label="Play forecast animation" title="Play / Pause forecast">
        <svg id="timeline-play-icon" width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <polygon points="6 4 20 12 6 20 6 4"/>
        </svg>
      </button>
      <input type="range" id="timeline-hour-slider" class="timeline-slider" min="0" max="47" value="0" aria-label="Forecast hour" />
      <span class="timeline-label" id="timeline-hour-label">+0h</span>
    `;

    this.telemetryEl = document.createElement('div');
    this.telemetryEl.className = 'glass-pill telemetry-strip';
    this.telemetryEl.id = 'cursor-telemetry';
    this.telemetryEl.innerHTML = `
      <span class="telemetry-item">Move cursor over Alps terrain</span>
    `;

    container.appendChild(this.timelineEl);
    container.appendChild(this.telemetryEl);

    this.slider = this.timelineEl.querySelector<HTMLInputElement>('#timeline-hour-slider')!;
    this.label = this.timelineEl.querySelector<HTMLElement>('#timeline-hour-label')!;
    this.playBtn = this.timelineEl.querySelector<HTMLButtonElement>('#timeline-play-btn')!;

    this.slider.addEventListener('input', () => {
      this.hourIdx = Number(this.slider.value);
      this.updateLabel();
      callbacks.onHourChange(this.hourIdx);
    });

    this.playBtn.addEventListener('click', () => {
      if (this.playTimer !== null) {
        this.stop();
      } else {
        this.playBtn.setAttribute('aria-label', 'Pause forecast animation');
        this.playBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>`;
        this.playTimer = window.setInterval(() => {
          const max = Math.max(0, Number(this.slider.max));
          this.hourIdx = this.hourIdx >= max ? 0 : this.hourIdx + 1;
          this.slider.value = String(this.hourIdx);
          this.updateLabel();
          callbacks.onHourChange(this.hourIdx);
        }, 650);
      }
    });
  }

  private stop(): void {
    if (this.playTimer !== null) {
      window.clearInterval(this.playTimer);
      this.playTimer = null;
    }
    this.playBtn.setAttribute('aria-label', 'Play forecast animation');
    this.playBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>`;
  }

  setVisible(visible: boolean): void {
    this.timelineEl.classList.toggle('hidden', !visible);
    if (!visible) this.stop();
  }

  setTimes(times: string[]): void {
    this.times = times;
    const max = Math.max(0, times.length - 1);
    this.slider.max = String(max || 47);
    if (this.hourIdx > max && max > 0) {
      this.hourIdx = 0;
      this.slider.value = '0';
    }
    this.updateLabel();
  }

  private updateLabel(): void {
    this.label.textContent = formatForecastTime(this.times[this.hourIdx], this.hourIdx);
  }

  updateTelemetry(lng: number, lat: number, dem: DemSample | null): void {
    const coordStr = `${lat.toFixed(4)}°N ${lng.toFixed(4)}°E`;
    if (!dem) {
      this.telemetryEl.innerHTML = `<span class="telemetry-item">${coordStr}</span>`;
      return;
    }

    this.telemetryEl.innerHTML = `
      <span class="telemetry-item">${coordStr}</span>
      <span class="telemetry-sep">·</span>
      <span class="telemetry-item">Elev <strong>${Math.round(dem.elevation)} m</strong></span>
      <span class="telemetry-sep">·</span>
      <span class="telemetry-item">Slope <strong>${dem.slopeDeg.toFixed(1)}°</strong></span>
      <span class="telemetry-sep">·</span>
      <span class="telemetry-item">Aspect <strong>${dem.aspectCardinal}</strong></span>
    `;
  }
}
