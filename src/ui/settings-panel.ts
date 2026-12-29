import type { AppSettings, SeasonMode } from '../types';
import { escapeHtml } from '../utils/html';

export interface SettingsPanelCallbacks {
  onClose: () => void;
  onChangeSeason: (season: SeasonMode) => void;
  onToggle3D: (enabled: boolean) => void;
  onToggleHillshade: (enabled: boolean) => void;
  onToggleSnowlineMask: (enabled: boolean) => void;
  onToggleWindArrows: (enabled: boolean) => void;
  onCacheViewportOffline: () => void;
  onClearOfflineCache: () => void;
}

export class SettingsPanel {
  private readonly container: HTMLElement;
  private readonly callbacks: SettingsPanelCallbacks;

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
    offlineStats: { tileCount: number; supported: boolean; statusMsg?: string }
  ): void {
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

          <div class="section-divider" style="display:flex;flex-direction:column;gap:6px">
            <p class="section-label" style="margin:0">Offline Cache (Web POC)</p>
            <div style="font-size:11px;color:var(--ink-2)">
              Cached entries: <strong class="mono">${offlineStats.tileCount}</strong>${offlineStats.supported ? '' : ' (Cache API unavailable)'}
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn primary" id="settings-cache-view-btn" ${offlineStats.supported ? '' : 'disabled'}>Download Current Area</button>
              <button type="button" class="btn danger" id="settings-clear-cache-btn" ${offlineStats.supported ? '' : 'disabled'}>Clear Cache</button>
            </div>
            ${offlineStats.statusMsg ? `<div style="font-size:10.5px;color:var(--accent)">${escapeHtml(offlineStats.statusMsg)}</div>` : ''}
            <div style="font-size:10.5px;color:var(--ink-muted)">
              Web app pulls live updates when online and falls back to cached tiles, weather, and bulletins offline (native iOS offline companion planned).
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
      .querySelector<HTMLButtonElement>('#settings-cache-view-btn')!
      .addEventListener('click', () => this.callbacks.onCacheViewportOffline());
    this.container
      .querySelector<HTMLButtonElement>('#settings-clear-cache-btn')!
      .addEventListener('click', () => this.callbacks.onClearOfflineCache());
  }
}
