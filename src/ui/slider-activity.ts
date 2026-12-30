/** A slider that has not moved for this long rests, also with the finger still on it. */
export const SLIDER_REST_MS = 120;

let lastMoveMs = -Infinity;

export function noteSliderMove(): void {
  lastMoveMs = performance.now();
}

/** True while a finger or mouse is moving a slider. Work that would hold it up waits meanwhile. */
export function isSliderMoving(): boolean {
  return performance.now() - lastMoveMs < SLIDER_REST_MS;
}

/** Runs `task` once no slider is moving. Returns a function that calls it off. */
export function whenSlidersRest(task: () => void, delayMs = 0): () => void {
  const attempt = () => {
    if (isSliderMoving()) timer = setTimeout(attempt, SLIDER_REST_MS / 2);
    else task();
  };
  let timer = setTimeout(attempt, delayMs);
  return () => clearTimeout(timer);
}

/**
 * Lets the page react to the finger before the next piece of work, and holds the work back for as
 * long as a slider moves.
 */
export async function untilSlidersRest(): Promise<void> {
  do {
    const waitMs = isSliderMoving() ? SLIDER_REST_MS / 2 : 0;
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  } while (isSliderMoving());
}

/** Runs `task` after the next picture is on the screen, so that a pressed control shows it first. */
export function afterPaint(task: () => void): void {
  requestAnimationFrame(() => setTimeout(task, 0));
}
