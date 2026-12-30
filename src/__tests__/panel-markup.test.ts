import { describe, expect, it } from 'vitest';
import type { OfflineDownloadProgress } from '../types';
import { replacePanel, showProgress } from '../ui/panel-markup';
import inspectorTs from '../ui/inspector-card?raw';
import settingsTs from '../ui/settings-panel?raw';
import tourTs from '../ui/tour-panel?raw';

/** Stands in for the drawer: its markup is the id of the panel it shows. */
function fakeDrawer() {
  let panel: { scrollTop: number; closest: () => { id: string } } | null = null;
  return {
    set innerHTML(id: string) {
      panel = id ? { scrollTop: 0, closest: () => ({ id }) } : null;
    },
    querySelector: () => panel,
  };
}

describe('panel scrolling', () => {
  it('keeps the scroll position when the same panel is rebuilt', () => {
    const drawer = fakeDrawer();
    replacePanel(drawer as unknown as HTMLElement, 'settings-panel');
    drawer.querySelector()!.scrollTop = 240;
    replacePanel(drawer as unknown as HTMLElement, 'settings-panel');
    expect(drawer.querySelector()!.scrollTop).toBe(240);
  });

  it('opens another panel at its top', () => {
    const drawer = fakeDrawer();
    replacePanel(drawer as unknown as HTMLElement, 'settings-panel');
    drawer.querySelector()!.scrollTop = 240;
    replacePanel(drawer as unknown as HTMLElement, 'tour-panel');
    expect(drawer.querySelector()!.scrollTop).toBe(0);
  });

  it('is kept by every panel in the drawer', () => {
    for (const source of [inspectorTs, settingsTs, tourTs]) {
      expect(source).toContain('replacePanel(');
      expect(source).not.toContain('this.container.innerHTML =');
    }
  });

  it('shows download progress without new markup', () => {
    const bar = { style: { width: '' } };
    const note = { textContent: '' };
    const container = {
      querySelector: (selector: string) => (selector.includes('bar') ? bar : note),
    };
    const progress = { done: 30, total: 120, message: '30 of 120' } as OfflineDownloadProgress;
    showProgress(container as unknown as HTMLElement, progress);
    expect(bar.style.width).toBe('25%');
    expect(note.textContent).toBe('30 of 120');
  });
});
