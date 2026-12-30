/**
 * Keeps Safari on iOS from pinch-zooming the page, which pushes the bars off screen.
 * `touch-action` in tokens.css rules the zoom out everywhere; this backs it up on the given parts.
 *
 * Give it only parts that never scroll. Safari holds back every touch on a part with a gesture
 * listener until the page's scripts have answered, so while the map is drawing, scrolling would stall.
 */
export function preventPageZoom(parts: EventTarget[]): void {
  for (const part of parts) {
    for (const type of ['gesturestart', 'gesturechange']) {
      part.addEventListener(type, (event) => event.preventDefault(), { passive: false });
    }
  }
}
