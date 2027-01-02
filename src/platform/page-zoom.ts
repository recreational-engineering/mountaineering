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

/** Smaller differences are rounding, not a zoom. */
const ZOOM_TOLERANCE = 0.01;

/** The transform that makes a box starting at `left`, `top` look as if the page were not zoomed. */
export function unzoomTransform(
  view: { scale: number; offsetLeft: number; offsetTop: number },
  left = 0,
  top = 0
): { transform: string; transformOrigin: string } | null {
  if (view.scale <= 1 + ZOOM_TOLERANCE) return null;
  return {
    transform: `translate(${view.offsetLeft}px, ${view.offsetTop}px) scale(${1 / view.scale})`,
    transformOrigin: `${0 - left}px ${0 - top}px`,
  };
}

/**
 * Safari on iOS can still zoom the page, and no script can set that zoom back. So the interface is
 * shrunk by the same factor and moved into view: every bar stays where it was, at its normal size.
 */
export function undoPageZoom(): void {
  const view = window.visualViewport;
  if (!view) return;
  const place = (el: HTMLElement, left: number, top: number) => {
    const style = unzoomTransform(view, left, top);
    el.style.transform = style?.transform ?? '';
    el.style.transformOrigin = style?.transformOrigin ?? '';
  };
  const sync = () => {
    place(document.body, 0, 0);
    // Open dialogs are drawn on top of the page, outside the transform of the body
    for (const dialog of document.querySelectorAll('dialog')) {
      place(dialog, dialog.offsetLeft, dialog.offsetTop);
    }
  };
  view.addEventListener('resize', sync);
  view.addEventListener('scroll', sync);
  // A dialog that opens while the page is zoomed. This event does not bubble.
  document.addEventListener('toggle', sync, true);
  // Safari keeps the zoom when the page is reloaded
  sync();
}
