/** The last hour of a day on the time slider. */
export const LAST_HOUR = 23;

const GLIDE_MIN_MS = 300;
const GLIDE_MAX_MS = 600;
/** Glides over this many hours or more take the longest. */
const GLIDE_LONG_H = 6;
/** Below this the clouds follow a press at once. */
const PRESS_GLIDE_MIN_H = 0.25;

const clampHour = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.min(LAST_HOUR, v)) : 0);

/** Time of day in steps of 10 minutes. */
export function formatSliderTime(position: number): string {
  const steps = Math.round(clampHour(position) * 6);
  return `${String(Math.floor(steps / 6)).padStart(2, '0')}:${steps % 6}0`;
}

/** All hours of the day, those next to `hour` first. */
export function hoursNearestFirst(hour: number): number[] {
  return Array.from({ length: LAST_HOUR + 1 }, (_, h) => h).sort(
    (a, b) => Math.abs(a - hour) - Math.abs(b - hour)
  );
}

/**
 * Where the time slider stands. The position moves continuously while the slider is dragged and
 * glides to a full hour afterwards. Everything but the clouds uses `hour`, which is always whole.
 * Each call replaces what was going on before, so the last action wins.
 */
export class HourScrubber {
  private goal: number;
  private current: number;
  private glide: { from: number; startMs: number; durationMs: number } | null = null;
  private dragging = false;

  constructor(
    hour: number,
    private readonly reducedMotion: () => boolean = () => false
  ) {
    this.goal = this.current = Math.round(clampHour(hour));
  }

  /** The full hour that is nearest to the slider, or that the glide leads to. */
  get hour(): number {
    return Math.round(this.goal);
  }

  /** What the slider was last set to, without the glide towards it. */
  get target(): number {
    return this.goal;
  }

  /** Where the last `tick` left the clouds. */
  get position(): number {
    return this.current;
  }

  get isDragging(): boolean {
    return this.dragging;
  }

  get isGliding(): boolean {
    return this.glide !== null;
  }

  drag(value: number, nowMs: number): void {
    const isPress = !this.dragging;
    this.dragging = true;
    this.goal = clampHour(value);
    if (isPress) this.glide = null;
    // A press far from the thumb leads there quickly instead of jumping
    if (isPress && Math.abs(this.goal - this.current) > PRESS_GLIDE_MIN_H) this.startGlide(nowMs);
  }

  release(nowMs: number): void {
    if (this.dragging) this.glideTo(this.hour, nowMs);
  }

  glideTo(hour: number, nowMs: number): void {
    this.dragging = false;
    this.goal = Math.round(clampHour(hour));
    this.startGlide(nowMs);
  }

  jumpTo(hour: number): void {
    this.dragging = false;
    this.glide = null;
    this.goal = this.current = Math.round(clampHour(hour));
  }

  /** Moves on to `nowMs` and returns the position. Ends exactly on the target. */
  tick(nowMs: number): number {
    const { glide } = this;
    const t = glide ? Math.max(0, nowMs - glide.startMs) / glide.durationMs : 1;
    if (!glide || t >= 1) {
      this.glide = null;
      this.current = this.goal;
    } else {
      this.current = glide.from + (this.goal - glide.from) * (1 - (1 - t) ** 3);
    }
    return this.current;
  }

  private startGlide(nowMs: number): void {
    const distance = Math.abs(this.goal - this.current);
    this.glide = null;
    if (distance === 0 || this.reducedMotion()) return;
    const durationMs = GLIDE_MIN_MS + (GLIDE_MAX_MS - GLIDE_MIN_MS) * Math.min(1, distance / GLIDE_LONG_H);
    this.glide = { from: this.current, startMs: nowMs, durationMs };
  }
}
