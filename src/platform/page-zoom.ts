/**
 * Keeps Safari on iOS from pinch-zooming the page, which pushes the bars off screen.
 * Safari ignores `user-scalable=no`, so its gesture events have to be cancelled.
 * The map zooms from touch events, which stay untouched.
 */
export function preventPageZoom(target: EventTarget): void {
  for (const type of ['gesturestart', 'gesturechange']) {
    target.addEventListener(type, (event) => event.preventDefault(), { passive: false });
  }
}
