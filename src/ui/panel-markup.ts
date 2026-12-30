import type { OfflineDownloadProgress } from '../types';

const scrollerOf = (container: HTMLElement) => container.querySelector<HTMLElement>('.panel-scroll');
const panelIdOf = (scroller: HTMLElement | null) => scroller?.closest('[id]')?.id;

/** Rebuilds a panel. If the same panel was open before, it stays scrolled where it was. */
export function replacePanel(container: HTMLElement, html: string): void {
  const before = scrollerOf(container);
  const panelId = panelIdOf(before);
  const scrollTop = before?.scrollTop ?? 0;
  container.innerHTML = html;
  const after = scrollerOf(container);
  if (after && scrollTop > 0 && panelIdOf(after) === panelId) after.scrollTop = scrollTop;
}

/** Empty, so that a panel's markup stays the same during a download. `showProgress` fills it. */
export const PROGRESS_MARKUP = `<div class="offline-progress-wrap">
    <div class="offline-progress-track"><div class="offline-progress-bar"></div></div>
    <p class="note offline-progress-note"></p>
  </div>`;

export function showProgress(container: HTMLElement, progress: OfflineDownloadProgress | null): void {
  const bar = container.querySelector<HTMLElement>('.offline-progress-bar');
  const note = container.querySelector<HTMLElement>('.offline-progress-note');
  if (!bar || !note || !progress) return;
  bar.style.width = `${progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0}%`;
  note.textContent = progress.message;
}
