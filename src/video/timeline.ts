export const VIDEO_FPS = 30;
/** The first and last moment stay a little, so that they can be read. */
export const HOLD_FRAMES = 15;
/** Steps of the running clock between two forecast hours. */
const CLOCK_STEP_MIN = 10;

export interface VideoStep {
  /** Local forecast time, `YYYY-MM-DDTHH:MM`, exactly as delivered by the forecast. */
  time: string;
  date: string;
  hour: number;
}

export function toStepTime(date: string, hour: number): string {
  return `${date}T${String(hour).padStart(2, '0')}:00`;
}

function toStep(time: string): VideoStep {
  return { time: time.slice(0, 16), date: time.slice(0, 10), hour: Number(time.slice(11, 13)) };
}

/** Forecast steps from `start` to `end`, both included. No in-between times are invented. */
export function buildVideoSteps(times: string[], start: string, end: string): VideoStep[] {
  const unique = Array.from(new Set(times.map((t) => t.slice(0, 16)))).sort();
  return unique.filter((t) => t >= start && t <= end).map(toStep);
}

export function hoursForDate(times: string[], date: string): number[] {
  return buildVideoSteps(times, toStepTime(date, 0), toStepTime(date, 23)).map((s) => s.hour);
}

/** Default range: 24 hours from the selected time, moved earlier if the forecast ends before that. */
export function defaultVideoRange(
  times: string[],
  selected: string
): { start: VideoStep; end: VideoStep } | null {
  const steps = buildVideoSteps(times, '', '9999');
  if (steps.length < 2) return null;
  const found = steps.findIndex((s) => s.time >= selected);
  const endIdx = Math.min(steps.length - 1, (found < 0 ? steps.length - 1 : found) + 24);
  const startIdx = found < 0 || endIdx - found < 24 ? Math.max(0, endIdx - 24) : found;
  return { start: steps[startIdx], end: steps[endIdx] };
}

/** Video frames from one forecast step to the next: short ranges play slower, long ones faster. */
export function framesPerInterval(stepCount: number): number {
  const seconds = Math.min(1.5, Math.max(0.25, 12 / Math.max(1, stepCount - 1)));
  return Math.round(seconds * VIDEO_FPS);
}

/** Index of the last frame, not counting the hold at both ends. */
export function lastFrame(stepCount: number): number {
  return Math.max(0, stepCount - 1) * framesPerInterval(stepCount);
}

export function videoDurationS(stepCount: number): number {
  return (lastFrame(stepCount) + 1 + 2 * HOLD_FRAMES) / VIDEO_FPS;
}

/** A point in time: `t` (0 up to, but not including, 1) of the way between two forecast steps. */
export interface VideoMoment {
  from: VideoStep;
  to: VideoStep;
  t: number;
}

export function momentAtFrame(steps: VideoStep[], frame: number): VideoMoment {
  const perInterval = framesPerInterval(steps.length);
  const i = Math.min(steps.length - 1, Math.floor(frame / perInterval));
  const t = i === steps.length - 1 ? 0 : (frame % perInterval) / perInterval;
  return { from: steps[i], to: steps[Math.min(steps.length - 1, i + 1)], t };
}

function timeAt({ from, to, t }: VideoMoment, stepMs: number): string {
  // Read as UTC only to add minutes; these are local forecast times
  const a = Date.parse(`${from.time}:00Z`);
  const b = Date.parse(`${to.time}:00Z`);
  const ms = a + Math.floor(((b - a) * t) / stepMs + 1e-6) * stepMs;
  return new Date(ms).toISOString().slice(0, 19);
}

/** Local time to the second, `YYYY-MM-DDTHH:MM:SS`. */
export function exactTime(moment: VideoMoment): string {
  return timeAt(moment, 1000);
}

/** Clock reading at a moment. On a forecast step it is exactly the time of that step. */
export function clockAt(moment: VideoMoment): VideoStep {
  return toStep(timeAt(moment, CLOCK_STEP_MIN * 60_000));
}

export function videoFileName(first: VideoStep, last: VideoStep, extension: string): string {
  const part = (s: VideoStep) => `${s.date}-${String(s.hour).padStart(2, '0')}h`;
  return `mountaineering-${part(first)}-to-${part(last)}${extension}`;
}
