import type {
  AppSettings,
  OfflineDownloadProgress,
  OfflineMapPack,
  OfflineStorageStats,
  SeasonMode,
} from '../types';
import { escapeHtml } from '../utils/html';

export interface SettingsPanelCallbacks {
  onClose: () => void;
  onChangeSeason: (season: SeasonMode) => void;
  onToggle3D: (enabled: boolean) => void;
  onToggleHillshade: (enabled: boolean) => void;
  onToggleSnowlineMask: (enabled: boolean) => void;
  onToggleWindArrows: (enabled: boolean) => void;
  onDownloadViewportOffline: (includeBothBasemaps: boolean) => void;
  onClearFallbackCache: () => void;
  onClearAllOfflineData: () => void;
  onViewOfflinePack: (pack: OfflineMapPack) => void;
  onUpdateOfflinePack: (pack: OfflineMapPack) => void;
  onDeleteOfflinePack: (packId: string) => void;
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export class SettingsPanel {
  private readonly container: HTMLElement;
  private readonly callbacks: SettingsPanelCallbacks;
  private includeBothBasemaps = false;

  constructor(container: HTMLElement, callbacks: SettingsPanelCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  hide(): void {
    const el = this.container.querySelector('#settings-panel');
    el?.remove();
  }

  render(
    season: SeasonMode,
    settings: AppSettings,
    offlineStats: OfflineStorageStats & {
      statusMsg?: string;
      platformLabel: string;
      online: boolean;
      progress: OfflineDownloadProgress | null;
    }
  ): void {
    const isDownloading =
      offlineStats.progress !== null && offlineStats.progress.phase !== 'done';
    const pct =
      isDownloading && offlineStats.progress && offlineStats.progress.total > 0
        ? Math.round((offlineStats.progress.done / offlineStats.progress.total) * 100)
        : 0;

    const packsHtml =
      offlineStats.packs.length === 0
        ? `<div style="font-size:10.5px;color:var(--ink-muted)">No downloaded offline packs yet. Select a tour or tap "Download Current Area".</div>`
        : `<div class="offline-pack-list">
            ${offlineStats.packs
              .map(
                (p) => `
                  <div class="offline-pack-item" data-pack-id="${escapeHtml(p.id)}">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
                      <strong style="font-size:11.5px;color:var(--ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(p.name)}</strong>
                      <span class="tag-chip">${p.kind === 'tour' ? 'Tour' : 'Area'}</span>
                    </div>
                    <div class="mono" style="font-size:10px;color:var(--ink-muted)">
                      ${p.tileCount} tiles · ${formatMb(p.bytesTotal)} · ${escapeHtml(p.basemap)}${p.includeBothBasemaps ? '+both' : ''} · ${escapeHtml(new Date(p.updatedAt).toLocaleDateString())}
                    </div>
                    <div style="display:flex;gap:4px;flex-wrap:wrap;margin-top:2px">
                      <button type="button" class="btn" data-pack-view="${escapeHtml(p.id)}">View</button>
                      <button type="button" class="btn" data-pack-update="${escapeHtml(p.id)}" ${isDownloading ? 'disabled' : ''}>Update</button>
                      <button type="button" class="btn danger" data-pack-delete="${escapeHtml(p.id)}" ${isDownloading ? 'disabled' : ''}>Delete</button>
                    </div>
                  </div>
                `
              )
              .join('')}
          </div>`;

    this.container.innerHTML = `
      <aside class="glass-card drawer-panel" id="settings-panel" aria-label="Application settings">
        <div class="panel-header">
          <h2 class="panel-title">Settings</h2>
          <button type="button" class="icon-btn" id="settings-close-btn" aria-label="Close settings">&times;</button>
        </div>

        <div class="panel-scroll">
          <div>
            <p class="section-label">Season Mode (Manual Override)</p>
            <div class="segmented" role="group" aria-label="Season mode">
              <button type="button" class="seg-btn${season === 'winter' ? ' active' : ''}" id="settings-winter-btn">❄ Winter</button>
              <button type="button" class="seg-btn${season === 'summer' ? ' active' : ''}" id="settings-summer-btn">☀ Summer</button>
            </div>
            <div style="font-size:10.5px;color:var(--ink-muted);margin-top:4px">
              Winter shows ski lifts/pistes &amp; avalanche/snow layers. Summer shows hiking routes &amp; alpine huts.
            </div>
          </div>

          <div class="section-divider" style="display:flex;flex-direction:column;gap:7px">
            <p class="section-label" style="margin:0">Map &amp; Terrain</p>
            <label style="display:flex;justify-content:space-between;align-items:center;font-size:12px">
              <span>3D Terrain Relief</span>
              <input type="checkbox" id="settings-3d-cb" ${settings.is3D ? 'checked' : ''} />
            </label>
            <label style="display:flex;justify-content:space-between;align-items:center;font-size:12px">
              <span>DEM Hillshade</span>
              <input type="checkbox" id="settings-hillshade-cb" ${settings.hillshade ? 'checked' : ''} />
            </label>
            <label style="display:flex;justify-content:space-between;align-items:center;font-size:12px">
              <span>SLABS Soft Snowline Mask</span>
              <input type="checkbox" id="settings-snowline-cb" ${settings.snowlineMask ? 'checked' : ''} />
            </label>
            <label style="display:flex;justify-content:space-between;align-items:center;font-size:12px">
              <span>Wind Direction Arrows</span>
              <input type="checkbox" id="settings-wind-arrows-cb" ${settings.windArrows ? 'checked' : ''} />
            </label>
          </div>

          <div class="section-divider" style="display:flex;flex-direction:column;gap:7px">
            <p class="section-label" style="margin:0">iOS &amp; Offline Maps (On-Device)</p>
            <div class="offline-meta-row">
              <span class="tag-chip">${escapeHtml(offlineStats.platformLabel)}</span>
              <span class="tag-chip ${offlineStats.online ? 'online' : 'offline'}">${offlineStats.online ? 'Online · Live-first' : 'Offline · Cache fallback'}</span>
              <span class="tag-chip">100% On-Device Compute</span>
            </div>
            <div style="font-size:10.5px;color:var(--ink-muted)">
              Always loads fresh live data when online; automatically falls back to explicitly downloaded tour maps &amp; local cache when offline. All slope, SLABS-1LR, snow, and tour calculations run locally on device with no server.
            </div>
            <div class="kv-grid" style="font-size:11px">
              <div class="kv-row"><span>Packs</span><span>${offlineStats.packCount}</span></div>
              <div class="kv-row"><span>Total size</span><span>${formatMb(offlineStats.totalBytes)}</span></div>
              <div class="kv-row"><span>Downloaded</span><span>${offlineStats.downloadedTiles} tiles</span></div>
              <div class="kv-row"><span>Fallback cache</span><span>${offlineStats.passiveTiles} tiles</span></div>
            </div>
            ${offlineStats.supported ? '' : `<div style="font-size:10.5px;color:var(--danger)">IndexedDB offline storage unavailable in this context.</div>`}
            <label style="display:flex;justify-content:space-between;align-items:center;font-size:11.5px">
              <span>Include both Topo &amp; Satellite</span>
              <input type="checkbox" id="settings-both-basemaps-cb" ${this.includeBothBasemaps ? 'checked' : ''} />
            </label>
            <div style="display:flex;gap:5px;flex-wrap:wrap">
              <button type="button" class="btn primary" id="settings-cache-view-btn" ${!offlineStats.supported || isDownloading ? 'disabled' : ''}>${isDownloading ? 'Downloading…' : 'Download Current Area'}</button>
              <button type="button" class="btn" id="settings-clear-passive-btn" ${!offlineStats.supported || isDownloading ? 'disabled' : ''}>Clear Fallback Cache</button>
              <button type="button" class="btn danger" id="settings-clear-cache-btn" ${!offlineStats.supported || isDownloading ? 'disabled' : ''}>Clear All Offline Data</button>
            </div>
            ${
              isDownloading && offlineStats.progress
                ? `<div class="offline-progress-wrap">
                    <div class="offline-progress-track"><div class="offline-progress-bar" style="width:${pct}%"></div></div>
                    <div style="font-size:10.5px;color:var(--accent)">${escapeHtml(offlineStats.progress.message)}</div>
                  </div>`
                : offlineStats.statusMsg
                  ? `<div style="font-size:10.5px;color:var(--accent)">${escapeHtml(offlineStats.statusMsg)}</div>`
                  : ''
            }
            <div style="margin-top:2px">
              <p class="section-label">Downloaded Offline Packs (${offlineStats.packs.length})</p>
              ${packsHtml}
            </div>
          </div>

          <div class="section-divider">
            <p class="section-label">Safety &amp; Open Data Attribution</p>
            <div class="safety-note">
              <strong>Mountaineering Safety Notice:</strong> Planning aid only. Never rely solely on model outputs or green/uncolored zones. Always check official national avalanche bulletins and assess terrain &amp; snowpack on site.
            </div>
            <ul style="margin:6px 0 0;padding-left:16px;font-size:10.5px;color:var(--ink-2)">
              <li>DEM: Mapterhorn Terrarium (fallback: AWS Terrain Tiles)</li>
              <li>Basemaps &amp; Overlays: OpenTopoMap (© OSM contributors), swisstopo, Esri, OpenFreeMap, Waymarked Trails, OpenSnowMap</li>
              <li>Avalanche: EAWS / avalanche.report (CC BY 4.0), WSL SLF, eaws/eaws-regions (CC0-1.0); SLABS-1LR model (Degraeuwe et al., 2024)</li>
              <li>Weather &amp; Geocoding: Open-Meteo (non-commercial)</li>
            </ul>
          </div>
        </div>
      </aside>
    `;

    this.container
      .querySelector<HTMLButtonElement>('#settings-close-btn')!
      .addEventListener('click', () => this.callbacks.onClose());
    this.container
      .querySelector<HTMLButtonElement>('#settings-winter-btn')!
      .addEventListener('click', () => this.callbacks.onChangeSeason('winter'));
    this.container
      .querySelector<HTMLButtonElement>('#settings-summer-btn')!
      .addEventListener('click', () => this.callbacks.onChangeSeason('summer'));

    this.container
      .querySelector<HTMLInputElement>('#settings-3d-cb')!
      .addEventListener('change', (e) =>
        this.callbacks.onToggle3D((e.target as HTMLInputElement).checked)
      );
    this.container
      .querySelector<HTMLInputElement>('#settings-hillshade-cb')!
      .addEventListener('change', (e) =>
        this.callbacks.onToggleHillshade((e.target as HTMLInputElement).checked)
      );
    this.container
      .querySelector<HTMLInputElement>('#settings-snowline-cb')!
      .addEventListener('change', (e) =>
        this.callbacks.onToggleSnowlineMask((e.target as HTMLInputElement).checked)
      );
    this.container
      .querySelector<HTMLInputElement>('#settings-wind-arrows-cb')!
      .addEventListener('change', (e) =>
        this.callbacks.onToggleWindArrows((e.target as HTMLInputElement).checked)
      );
    this.container
      .querySelector<HTMLInputElement>('#settings-both-basemaps-cb')!
      .addEventListener('change', (e) => {
        this.includeBothBasemaps = (e.target as HTMLInputElement).checked;
      });
    this.container
      .querySelector<HTMLButtonElement>('#settings-cache-view-btn')!
      .addEventListener('click', () =>
        this.callbacks.onDownloadViewportOffline(this.includeBothBasemaps)
      );
    this.container
      .querySelector<HTMLButtonElement>('#settings-clear-passive-btn')!
      .addEventListener('click', () => this.callbacks.onClearFallbackCache());
    this.container
      .querySelector<HTMLButtonElement>('#settings-clear-cache-btn')!
      .addEventListener('click', () => this.callbacks.onClearAllOfflineData());

    for (const btn of this.container.querySelectorAll<HTMLButtonElement>('[data-pack-view]')) {
      btn.addEventListener('click', () => {
        const pack = offlineStats.packs.find((p) => p.id === btn.dataset.packView);
        if (pack) this.callbacks.onViewOfflinePack(pack);
      });
    }
    for (const btn of this.container.querySelectorAll<HTMLButtonElement>('[data-pack-update]')) {
      btn.addEventListener('click', () => {
        const pack = offlineStats.packs.find((p) => p.id === btn.dataset.packUpdate);
        if (pack) this.callbacks.onUpdateOfflinePack(pack);
      });
    }
    for (const btn of this.container.querySelectorAll<HTMLButtonElement>('[data-pack-delete]')) {
      btn.addEventListener('click', () => {
        const id = btn.dataset.packDelete;
        if (id) this.callbacks.onDeleteOfflinePack(id);
      });
    }
  }
}
