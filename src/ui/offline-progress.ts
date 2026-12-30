import type { OfflineDownloadProgress } from '../types';
import { escapeHtml } from '../utils/html';

const percent = (p: OfflineDownloadProgress) => (p.total > 0 ? Math.round((p.done / p.total) * 100) : 0);

export function offlineProgressHtml(p: OfflineDownloadProgress): string {
  return `<div class="offline-progress-wrap" data-pack-progress="${escapeHtml(p.packId)}">
      <div class="offline-progress-track"><div class="offline-progress-bar" style="width:${percent(p)}%"></div></div>
      <p class="note">${escapeHtml(p.message)}</p>
    </div>`;
}

/** Moves a bar that is already shown, so that the panel around it stays where it was scrolled to. */
export function updateOfflineProgress(container: HTMLElement, p: OfflineDownloadProgress): boolean {
  const wrap = container.querySelector<HTMLElement>('.offline-progress-wrap');
  if (wrap?.dataset.packProgress !== p.packId) return false;
  wrap.querySelector<HTMLElement>('.offline-progress-bar')!.style.width = `${percent(p)}%`;
  wrap.querySelector('.note')!.textContent = p.message;
  return true;
}

/** Runs `render`, which rebuilds the panel, and scrolls it back to where it was. */
export function keepPanelScroll(container: HTMLElement, panel: string, render: () => void): void {
  const find = () => container.querySelector<HTMLElement>(`${panel} .panel-scroll`);
  const top = find()?.scrollTop ?? 0;
  render();
  const el = find();
  if (el && top > 0) el.scrollTop = top;
}
