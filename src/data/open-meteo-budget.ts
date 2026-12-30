/**
 * Shared bookkeeping for Open-Meteo's free per-minute limit (600 weighted calls).
 * Every location in a request counts as one call, or more when a request asks
 * for over 10 variables, so large grids can exhaust the limit in a few pans.
 */
const WINDOW_MS = 60_000;
const MAX_CALLS_PER_WINDOW = 560;

let spent: Array<{ at: number; calls: number }> = [];
let blockedUntil = 0;

export function weightedCalls(locations: number, variables: number): number {
  return Math.ceil(locations * Math.max(1, variables / 10));
}

export function recordOpenMeteoCalls(calls: number, now = Date.now()): void {
  spent.push({ at: now, calls });
}

/** Milliseconds to wait before `calls` more fit in the current window (0 = go ahead). */
export function openMeteoWaitMs(calls: number, now = Date.now()): number {
  spent = spent.filter((s) => now - s.at < WINDOW_MS);
  let wait = Math.max(0, blockedUntil - now);
  let total = spent.reduce((sum, s) => sum + s.calls, 0);
  for (const s of spent) {
    if (total + calls <= MAX_CALLS_PER_WINDOW) break;
    total -= s.calls;
    wait = Math.max(wait, s.at + WINDOW_MS - now);
  }
  return wait;
}

/** Called on HTTP 429: hold every further request for a minute. */
export function blockOpenMeteo(now = Date.now()): void {
  blockedUntil = now + WINDOW_MS;
}

export function resetOpenMeteoBudget(): void {
  spent = [];
  blockedUntil = 0;
}

/**
 * Repeats a load that ran out of requests once the limit allows more, for data that has to be complete.
 * Gives up when the service itself refuses, because its limit may last for the rest of the day.
 */
export async function loadWithinLimit(
  load: () => Promise<{ complete: boolean; retryInMs: number | null }>,
  maxWaits = 3
): Promise<boolean> {
  for (let waits = 0; ; waits++) {
    const { complete, retryInMs } = await load();
    if (complete) return true;
    if (retryInMs === null || waits === maxWaits || blockedUntil > Date.now()) return false;
    await new Promise((resolve) => setTimeout(resolve, retryInMs));
  }
}
