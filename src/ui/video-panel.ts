import type { EncodedVideo } from '../video/encoder';
import {
  buildVideoSteps,
  defaultVideoRange,
  hoursForDate,
  toStepTime,
  videoDurationS,
  videoFileName,
  type VideoStep,
} from '../video/timeline';
import { canShareVideo, downloadVideoFile, shareVideoFile } from '../platform/ios';
import { escapeHtml } from '../utils/html';
import { formatDateLabel } from './bottom-bar';

export type VideoPhase = 'off' | 'framing' | 'range' | 'exporting' | 'result';

export interface VideoPanelCallbacks {
  onPhaseChange: (phase: VideoPhase) => void;
  /** Resolves with the forecast times once a forecast is available. */
  loadTimes: () => Promise<string[]>;
  getSelectedTime: () => string;
  getDates: () => string[];
  exportVideo: (
    steps: VideoStep[],
    square: { x: number; y: number; size: number },
    onProgress: (done: number, total: number) => void,
    signal: AbortSignal
  ) => Promise<EncodedVideo>;
}

function errorText(err: unknown): string {
  return err instanceof Error && err.message ? err.message : 'Something went wrong. Please try again.';
}

function formatLeft(seconds: number): string {
  return seconds < 55 ? `${Math.max(5, Math.ceil(seconds / 5) * 5)} s` : `${Math.ceil(seconds / 60)} min`;
}

/** Frame, lock, pick the time range, export, then download or share. */
export class VideoPanel {
  private phase: VideoPhase = 'off';
  private readonly root: HTMLElement;
  private readonly modal: HTMLElement;
  private times: string[] = [];
  private range = { startDate: '', startHour: 0, endDate: '', endHour: 0 };
  private abort: AbortController | null = null;
  /** The latest export including its clean-up. A new export waits for it. */
  private running: Promise<unknown> = Promise.resolve();
  private videoUrl: string | null = null;

  constructor(
    stage: HTMLElement,
    private readonly mapEl: HTMLElement,
    private readonly callbacks: VideoPanelCallbacks
  ) {
    this.root = document.createElement('div');
    this.root.className = 'video-root hidden';
    this.root.innerHTML = `
      <div class="video-stage"><div class="video-frame" id="video-frame"></div></div>
      <div class="glass-card video-bar" id="video-bar" role="group" aria-label="Video recording"></div>
    `;
    stage.appendChild(this.root);
    // Outside #app, so the app behind it can be made inert while exporting
    this.modal = document.createElement('div');
    this.modal.className = 'video-modal hidden';
    document.body.appendChild(this.modal);

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.phase !== 'off') this.close();
    });
  }

  toggle(): void {
    if (this.phase === 'off') this.setPhase('framing');
    else this.close();
  }

  close(): void {
    this.abort?.abort();
    this.abort = null;
    this.setPhase('off');
  }

  private setPhase(phase: VideoPhase): void {
    if (phase !== 'result') this.releaseVideo();
    this.phase = phase;
    this.root.classList.toggle('hidden', phase === 'off');
    this.root.dataset.phase = phase;
    this.modal.classList.toggle('hidden', phase !== 'exporting' && phase !== 'result');
    this.modal.innerHTML = '';
    if (phase === 'framing') this.renderFraming();
    this.callbacks.onPhaseChange(phase);
  }

  private releaseVideo(): void {
    if (this.videoUrl) URL.revokeObjectURL(this.videoUrl);
    this.videoUrl = null;
  }

  private get bar(): HTMLElement {
    return this.root.querySelector<HTMLElement>('#video-bar')!;
  }

  private onClick(scope: HTMLElement, selector: string, fn: () => void): void {
    scope.querySelector<HTMLButtonElement>(selector)!.addEventListener('click', fn);
  }

  private renderFraming(): void {
    this.bar.innerHTML = `
      <span class="video-hint">Zoom, pan and tilt to fill the square</span>
      <div class="video-actions">
        <button type="button" class="btn" id="video-cancel-btn">Cancel</button>
        <button type="button" class="btn primary" id="video-lock-btn">Lock frame</button>
      </div>
    `;
    this.onClick(this.bar, '#video-cancel-btn', () => this.close());
    this.onClick(this.bar, '#video-lock-btn', () => void this.lock());
  }

  private async lock(): Promise<void> {
    this.setPhase('range');
    this.bar.innerHTML = `<span class="video-hint">Loading forecast times…</span>`;
    try {
      this.times = await this.callbacks.loadTimes();
    } catch {
      this.times = [];
    }
    if (this.phase !== 'range') return;
    const dates = this.callbacks.getDates();
    this.times = this.times.filter((t) => dates.includes(t.slice(0, 10)));
    const range = defaultVideoRange(this.times, this.callbacks.getSelectedTime());
    if (range) {
      this.range = {
        startDate: range.start.date,
        startHour: range.start.hour,
        endDate: range.end.date,
        endHour: range.end.hour,
      };
    }
    this.renderRange(range ? '' : 'No forecast is available right now. Check your connection.');
  }

  private getSteps(): VideoStep[] {
    const { startDate, startHour, endDate, endHour } = this.range;
    return buildVideoSteps(
      this.times,
      toStepTime(startDate, startHour),
      toStepTime(endDate, endHour)
    );
  }

  private renderRange(error = ''): void {
    const dates = Array.from(new Set(this.times.map((t) => t.slice(0, 10)))).sort();
    const field = (which: 'start' | 'end', label: string) => {
      const date = which === 'start' ? this.range.startDate : this.range.endDate;
      const hour = which === 'start' ? this.range.startHour : this.range.endHour;
      const dateOptions = dates
        .map(
          (d) =>
            `<option value="${escapeHtml(d)}"${d === date ? ' selected' : ''}>${escapeHtml(formatDateLabel(d))}</option>`
        )
        .join('');
      const hourOptions = hoursForDate(this.times, date)
        .map(
          (h) =>
            `<option value="${h}"${h === hour ? ' selected' : ''}>${String(h).padStart(2, '0')}:00</option>`
        )
        .join('');
      return `
        <fieldset class="video-field">
          <legend>${label}</legend>
          <select id="video-${which}-date" aria-label="${label} date">${dateOptions}</select>
          <select id="video-${which}-hour" aria-label="${label} time">${hourOptions}</select>
        </fieldset>
      `;
    };

    const steps = this.getSteps();
    const valid = steps.length >= 2;
    const summary = valid
      ? `${steps.length - 1} h of forecast, ${Math.round(videoDurationS(steps.length))} s video`
      : 'The end must be after the start.';
    this.bar.innerHTML = `
      <div class="video-fields">${field('start', 'Start')}${field('end', 'End')}</div>
      <span class="video-hint${error || !valid ? ' error' : ''}" id="video-summary" role="status">${escapeHtml(error || summary)}</span>
      <div class="video-actions">
        <button type="button" class="btn" id="video-cancel-btn">Cancel</button>
        <button type="button" class="btn" id="video-reframe-btn">Change frame</button>
        <button type="button" class="btn primary" id="video-export-btn"${valid ? '' : ' disabled'}>Export</button>
      </div>
    `;

    for (const which of ['start', 'end'] as const) {
      const dateEl = this.bar.querySelector<HTMLSelectElement>(`#video-${which}-date`)!;
      const hourEl = this.bar.querySelector<HTMLSelectElement>(`#video-${which}-hour`)!;
      const update = (focusId: string) => {
        const hours = hoursForDate(this.times, dateEl.value);
        const wanted = Number(hourEl.value);
        const hour = hours.includes(wanted) ? wanted : (hours[0] ?? 0);
        if (which === 'start') {
          this.range.startDate = dateEl.value;
          this.range.startHour = hour;
        } else {
          this.range.endDate = dateEl.value;
          this.range.endHour = hour;
        }
        this.renderRange();
        this.bar.querySelector<HTMLElement>(`#${focusId}`)?.focus();
      };
      dateEl.addEventListener('change', () => update(dateEl.id));
      hourEl.addEventListener('change', () => update(hourEl.id));
    }
    this.onClick(this.bar, '#video-cancel-btn', () => this.close());
    this.onClick(this.bar, '#video-reframe-btn', () => this.setPhase('framing'));
    this.onClick(this.bar, '#video-export-btn', () => void this.runExport());
  }

  private async runExport(): Promise<void> {
    const steps = this.getSteps();
    const frame = this.root.querySelector<HTMLElement>('#video-frame')!.getBoundingClientRect();
    const mapRect = this.mapEl.getBoundingClientRect();
    const square = { x: frame.left - mapRect.left, y: frame.top - mapRect.top, size: frame.width };

    let startedAt = 0;
    const abort = new AbortController();
    this.abort = abort;
    this.setPhase('exporting');
    this.modal.innerHTML = `
      <div class="video-dialog" role="dialog" aria-modal="true" aria-label="Creating video">
        <h2 class="panel-title">Creating video</h2>
        <progress id="video-progress" max="1" value="0"></progress>
        <span class="video-hint" id="video-progress-text">Preparing…</span>
        <span class="video-hint">Keep this page open until it is done.</span>
        <div class="video-actions"><button type="button" class="btn" id="video-abort-btn">Cancel</button></div>
      </div>
    `;
    const cancelBtn = this.modal.querySelector<HTMLButtonElement>('#video-abort-btn')!;
    cancelBtn.addEventListener('click', () => {
      cancelBtn.disabled = true;
      abort.abort();
    });
    cancelBtn.focus();

    try {
      await this.running;
      abort.signal.throwIfAborted();
      const job = this.callbacks.exportVideo(
        steps,
        square,
        (done, total) => {
          if (this.abort !== abort) return;
          const bar = this.modal.querySelector<HTMLProgressElement>('#video-progress');
          const text = this.modal.querySelector<HTMLElement>('#video-progress-text');
          if (bar) bar.value = done / total;
          startedAt ||= performance.now();
          const leftS = ((performance.now() - startedAt) / 1000 / done) * (total - done);
          if (text) {
            text.textContent =
              `${Math.round((done / total) * 100)} %` +
              // The first few frames say little about the pace
              (done / total > 0.04 ? `, about ${formatLeft(leftS)} left` : '');
          }
        },
        abort.signal
      );
      this.running = job.catch(() => undefined);
      const video = await job;
      abort.signal.throwIfAborted();
      this.showResult(video, steps);
    } catch (err) {
      // Closed in the meantime, and possibly started again
      if (this.abort !== abort) return;
      this.setPhase('range');
      this.renderRange(abort.signal.aborted ? '' : errorText(err));
    } finally {
      if (this.abort === abort) this.abort = null;
    }
  }

  private showResult(video: EncodedVideo, steps: VideoStep[]): void {
    this.setPhase('result');
    const name = videoFileName(steps[0], steps[steps.length - 1], video.extension);
    const file = new File([video.blob], name, { type: video.blob.type.split(';')[0] });
    const url = URL.createObjectURL(file);
    this.videoUrl = url;
    const shareable = canShareVideo(file);

    this.modal.innerHTML = `
      <div class="video-dialog result" role="dialog" aria-modal="true" aria-label="Your video">
        <div class="video-dialog-head">
          <h2 class="panel-title">Your video</h2>
          <button type="button" class="icon-btn" id="video-close-btn" aria-label="Close video"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
        </div>
        <video id="video-result" controls loop autoplay muted playsinline></video>
        <span class="video-hint" id="video-result-msg" role="status">${
          shareable ? '' : 'This browser cannot share files directly. Download the video to send it.'
        }</span>
        <div class="video-actions">
          <button type="button" class="btn" id="video-again-btn">Change times</button>
          <button type="button" class="btn" id="video-share-btn"${shareable ? '' : ' disabled'}>Share</button>
          <button type="button" class="btn primary" id="video-download-btn">Download</button>
        </div>
      </div>
    `;
    this.modal.querySelector<HTMLVideoElement>('#video-result')!.src = url;
    const msg = this.modal.querySelector<HTMLElement>('#video-result-msg')!;
    const run = (action: () => Promise<void>) => () => {
      msg.textContent = '';
      action().catch((err: unknown) => {
        // Closing the share sheet is not an error
        if (err instanceof Error && (err.name === 'AbortError' || /cancel/i.test(err.message))) return;
        msg.textContent = errorText(err);
      });
    };
    this.onClick(this.modal, '#video-close-btn', () => this.close());
    this.onClick(this.modal, '#video-again-btn', () => {
      this.setPhase('range');
      this.renderRange();
    });
    this.onClick(this.modal, '#video-share-btn', run(() => shareVideoFile(file)));
    this.onClick(this.modal, '#video-download-btn', run(() => downloadVideoFile(file, url)));
    this.modal.querySelector<HTMLButtonElement>('#video-download-btn')!.focus();
  }
}
