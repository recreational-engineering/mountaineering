/** Safari has no idle callbacks. A pause between the jobs keeps the page responsive there. */
const FALLBACK_PAUSE_MS = 50;
const BUSY_PAUSE_MS = 300;

function whenIdle(run: () => void): void {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(run);
  else setTimeout(run, FALLBACK_PAUSE_MS);
}

/** Runs the jobs one by one while the page is idle and `isBusy` is false. Returns a function that stops. */
export function runInIdleTime(jobs: Array<() => void>, isBusy: () => boolean): () => void {
  let stopped = false;
  let next = 0;
  const step = () => {
    if (stopped || next >= jobs.length) return;
    if (isBusy()) {
      setTimeout(step, BUSY_PAUSE_MS);
      return;
    }
    jobs[next++]();
    whenIdle(step);
  };
  whenIdle(step);
  return () => {
    stopped = true;
  };
}
