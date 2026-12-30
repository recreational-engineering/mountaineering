import { afterPaint, isSliderMoving, SLIDER_REST_MS } from './slider-activity';

/** Results that take no longer than this fit between two pictures. */
const SMOOTH_MS = 20;
/** Slower results than this would visibly hold up the slider. */
const SLOW_MS = 100;
/** The slider gets this many times as long as a result took before the next one. */
const PAUSE_FACTOR = 2;

/**
 * Shows the result of a slider without holding up the slider itself. Fast results follow every
 * movement. Slower ones come less often, and really slow ones wait until the slider rests. Only the
 * latest state counts, so skipped results are never caught up on.
 */
export class ResultPacer {
  private pending = false;
  private measuring = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private costMs = 0;
  private lastEndMs = -Infinity;

  /** `show` draws the current state. */
  constructor(private readonly show: () => void) {}

  /** Results are fast enough to follow every movement, so there is time for more. */
  get isSmooth(): boolean {
    return this.costMs <= SMOOTH_MS;
  }

  request(): void {
    this.pending = true;
    if (this.timer === null) this.attempt();
  }

  private attempt(): void {
    this.timer = null;
    if (!this.pending || this.measuring) return;
    const waitMs = this.waitMs();
    if (waitMs > 0) {
      this.timer = setTimeout(() => this.attempt(), waitMs);
      return;
    }
    this.pending = false;
    this.measuring = true;
    // The map draws in the next frame. The idle time until then is no cost.
    let frameMs = 0;
    requestAnimationFrame(() => {
      frameMs = performance.now();
    });
    afterPaint(() => {
      this.measuring = false;
      this.lastEndMs = performance.now();
      this.costMs = showMs + this.lastEndMs - frameMs;
      if (this.pending && this.timer === null) this.attempt();
    });
    const startMs = performance.now();
    this.show();
    const showMs = performance.now() - startMs;
  }

  private waitMs(): number {
    if (this.isSmooth) return 0;
    if (this.costMs > SLOW_MS && isSliderMoving()) return SLIDER_REST_MS / 2;
    if (!isSliderMoving()) return 0;
    return this.lastEndMs + this.costMs * PAUSE_FACTOR - performance.now();
  }
}
