export const VIDEO_FPS = 24;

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

/** Video frames each forecast step stays on screen: short ranges play slower, long ranges faster. */
export function framesPerStep(stepCount: number): number {
  const seconds = Math.min(1, Math.max(0.25, 8 / Math.max(1, stepCount)));
  return Math.max(1, Math.round(seconds * VIDEO_FPS));
}

export function videoDurationS(stepCount: number): number {
  return (stepCount * framesPerStep(stepCount)) / VIDEO_FPS;
}

export function videoFileName(first: VideoStep, last: VideoStep, extension: string): string {
  const part = (s: VideoStep) => `${s.date}-${String(s.hour).padStart(2, '0')}h`;
  return `mountaineering-${part(first)}-to-${part(last)}${extension}`;
}
