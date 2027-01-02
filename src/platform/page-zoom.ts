/** Smaller differences are rounding, not a zoom. */
const ZOOM_TOLERANCE = 0.01;

/**
 * Keeps Safari on iOS from pinch-zooming the page, which pushes the bars off screen and can use up
 * so much memory that Safari reloads the page. Safari ignores `user-scalable=no`, and `touch-action`
 * in tokens.css does not hold everywhere, so every pinch is cancelled before it starts.
 *
 * - `touchstart` catches two fingers landing together, `touchmove` a second finger landing later.
 * - `gesturestart` and `gesturechange` catch a pinch that begins during a scroll.
 *
 * A single finger is never cancelled, so panels scroll. The map reads the same touches and zooms.
 */
export function preventPageZoom(page: EventTarget, pageScale: () => number): void {
  const cancel = (event: Event) => {
    // Safari can restore an old zoom on reload: then a pinch has to be able to undo it
    if (pageScale() > 1 + ZOOM_TOLERANCE) return;
    const touches = (event as TouchEvent).touches as TouchList | undefined;
    if (touches && touches.length < 2) return;
    if (event.cancelable) event.preventDefault();
  };
  for (const type of ['touchstart', 'touchmove', 'gesturestart', 'gesturechange']) {
    page.addEventListener(type, cancel, { passive: false, capture: true });
  }
}
