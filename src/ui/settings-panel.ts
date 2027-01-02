import { offlinePackNeedsUpdate } from '../data/offline-cache';
import type { HomePlace } from '../data/home-search';
import type {
  AppSettings,
  HomeLocation,
  OfflineDownloadProgress,
  OfflineMapPack,
  OfflineStorageStats,
  PaceSettings,
  SeasonMode,
} from '../types';
import { escapeHtml } from '../utils/html';
import { PROGRESS_MARKUP, replacePanel, showProgress } from './panel-markup';
import { afterPaint } from './slider-activity';
import { attachTouchSlider } from './touch-slider';
import { DEFAULT_PACE } from '../tour/planner';

export interface SettingsPanelCallbacks {
  onClose: () => void;
  onChangeHome: (home: HomeLocation) => void;
  onChangePace: (pace: PaceSettings) => void;
  onSearchHome: (query: string) => Promise<HomePlace[]>;
  onChangeSeason: (season: SeasonMode) => void;
  onToggle3D: (enabled: boolean) => void;
  onToggleHillshade: (enabled: boolean) => void;
  onToggleSnowlineMask: (enabled: boolean) => void;
  onToggleWindArrows: (enabled: boolean) => void;
  onToggleStations: (enabled: boolean) => void;
  onToggleNewSnow: (enabled: boolean) => void;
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

const PACE_ROWS: Array<{ key: keyof PaceSettings; label: string; min: number; max: number; step: number; text: (v: number) => string }> = [
  { key: 'hikeUp', label: 'Climb', min: 200, max: 1000, step: 25, text: (v) => `${v} m/h` },
  { key: 'hikeDown', label: 'Descent', min: 300, max: 1500, step: 50, text: (v) => `${v} m/h` },
  { key: 'skiUp', label: 'Ski climb', min: 200, max: 1000, step: 25, text: (v) => `${v} m/h` },
  { key: 'skiDown', label: 'Ski descent', min: 500, max: 3000, step: 100, text: (v) => `${v} m/h` },
  { key: 'flat', label: 'On the flat', min: 2000, max: 7000, step: 250, text: (v) => `${(v / 1000).toFixed(2)} km/h` },
  { key: 'breakMin', label: 'Break every 2 h', min: 0, max: 45, step: 5, text: (v) => `${v} min` },
  { key: 'topBreakMin', label: 'Break at the top', min: 0, max: 120, step: 5, text: (v) => `${v} min` },
];

export class SettingsPanel {
  private readonly container: HTMLElement;
  private readonly callbacks: SettingsPanelCallbacks;
  private includeBothBasemaps = true;
  private builtHtml = '';
  private homeTimer: number | null = null;
  private homeSeq = 0;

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

    const packsHtml =
      offlineStats.packs.length === 0
        ? ''
        : `<div class="stack">
            ${offlineStats.packs
              .map(
                (p) => `
                  <div class="offline-pack-item" data-pack-id="${escapeHtml(p.id)}">
                    <span class="tour-name truncate">${escapeHtml(p.name)}</span>
                    <span class="note">${formatMb(p.bytesTotal)} · ${p.includeBothBasemaps ? 'topo + satellite' : escapeHtml(p.basemap)} · ${escapeHtml(new Date(p.updatedAt).toLocaleDateString())}${offlinePackNeedsUpdate(p) ? ' · update needed' : ''}</span>
                    <div class="btn-row">
                      <button type="button" class="btn" data-pack-view="${escapeHtml(p.id)}">View</button>
                      <button type="button" class="btn" data-pack-update="${escapeHtml(p.id)}" ${isDownloading ? 'disabled' : ''}>Update</button>
                      <button type="button" class="btn danger" data-pack-delete="${escapeHtml(p.id)}" ${isDownloading ? 'disabled' : ''}>Delete</button>
                    </div>
                  </div>
                `
              )
              .join('')}
          </div>`;

    const html = `
      <aside class="glass-card drawer-panel" id="settings-panel" aria-label="Application settings">
        <div class="panel-header">
          <h2 class="panel-title">Settings</h2>
          <button type="button" class="icon-btn" id="settings-close-btn" aria-label="Close settings"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
        </div>

        <div class="panel-scroll">
          <div class="panel-section">
            <div class="segmented" role="group" aria-label="Season">
              <button type="button" class="seg-btn${season === 'winter' ? ' active' : ''}" id="settings-winter-btn">Winter</button>
              <button type="button" class="seg-btn${season === 'summer' ? ' active' : ''}" id="settings-summer-btn">Summer</button>
            </div>
          </div>

          <div class="panel-section" id="settings-home">
            <div class="row">
              <p class="section-label">Drive from</p>
              <span class="note" id="settings-home-name">${escapeHtml(settings.home.name)}</span>
            </div>
            <input type="search" id="settings-home-input" class="text-input" placeholder="Town or postcode" aria-label="Start of the drive to a tour" autocomplete="off" />
            <ul class="search-results" id="settings-home-results" role="listbox"></ul>
          </div>

          <div class="panel-section" id="settings-pace">
            <div class="row">
              <p class="section-label">Tour time</p>
              <button type="button" class="btn" id="settings-pace-reset">Reset</button>
            </div>
            <p class="note">Estimates too long? Raise the speeds. Too short? Lower them.</p>
            ${PACE_ROWS.map(
              ({ key, label, min, max, step, text }) => `
                <div class="slider-row pace-row">
                  <label class="layer-item-label" for="pace-${key}">${label}</label>
                  <div class="slider-hit in-panel"><input type="range" id="pace-${key}" min="${min}" max="${max}" step="${step}" value="${settings.pace[key]}" /></div>
                  <span class="mono" id="pace-${key}-val">${text(settings.pace[key])}</span>
                </div>`
            ).join('')}
          </div>

          <div class="panel-section">
            <p class="section-label">Map</p>
            <div class="segmented" role="group" aria-label="Map view">
              <button type="button" class="seg-btn${settings.is3D ? '' : ' active'}" id="settings-2d-btn" aria-pressed="${!settings.is3D}">2D</button>
              <button type="button" class="seg-btn${settings.is3D ? ' active' : ''}" id="settings-3d-btn" aria-pressed="${settings.is3D}">3D</button>
            </div>
            <label class="check-row">
              <span>Hillshade</span>
              <input type="checkbox" id="settings-hillshade-cb" ${settings.hillshade ? 'checked' : ''} />
            </label>
            <label class="check-row">
              <span>Hide avalanche detail below snowline</span>
              <input type="checkbox" id="settings-snowline-cb" ${settings.snowlineMask ? 'checked' : ''} />
            </label>
            <label class="check-row">
              <span>Wind arrows</span>
              <input type="checkbox" id="settings-wind-arrows-cb" ${settings.windArrows ? 'checked' : ''} />
            </label>
            <label class="check-row">
              <span>Weather stations</span>
              <input type="checkbox" id="settings-stations-cb" ${settings.showStations ? 'checked' : ''} />
            </label>
            <p class="note warn" id="settings-stations-note" role="status"></p>
            <label class="check-row">
              <span>New snow layers</span>
              <input type="checkbox" id="settings-new-snow-cb" ${settings.showNewSnow ? 'checked' : ''} />
            </label>
          </div>

          <div class="panel-section">
            <div class="row">
              <p class="section-label">Offline maps</p>
              <span class="note" id="settings-offline-total"></span>
            </div>
            ${offlineStats.supported ? '' : `<p class="note danger">Offline storage is unavailable in this browser.</p>`}
            <label class="check-row">
              <span>Include topo and satellite</span>
              <input type="checkbox" id="settings-both-basemaps-cb" ${this.includeBothBasemaps ? 'checked' : ''} />
            </label>
            <button type="button" class="btn primary" id="settings-cache-view-btn" ${!offlineStats.supported || isDownloading ? 'disabled' : ''}>${isDownloading ? 'Downloading…' : 'Download this area'}</button>
            ${
              isDownloading
                ? PROGRESS_MARKUP
                : offlineStats.statusMsg
                  ? `<p class="note" id="settings-offline-status" role="status">${escapeHtml(offlineStats.statusMsg)}</p>`
                  : ''
            }
            ${packsHtml}
            <div class="btn-row">
              <button type="button" class="btn" id="settings-clear-passive-btn" ${!offlineStats.supported || isDownloading ? 'disabled' : ''}>Clear cache</button>
              <button type="button" class="btn danger" id="settings-clear-cache-btn" ${!offlineStats.supported || isDownloading ? 'disabled' : ''}>Delete all offline data</button>
            </div>
          </div>

          <div class="panel-section">
            <div class="safety-note">
              <strong>Planning aid only.</strong> Green or uncolored terrain is not safe terrain. Check the official avalanche bulletin and assess terrain and snowpack on site.
            </div>
            <p class="section-label">Map info</p>
            <ul class="credits">
              <li>Terrain: © <a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener">Mapterhorn</a>, AWS Terrain Tiles</li>
              <li>Topo, labels, pistes, lifts, trails, huts, protected areas (may have gaps), parking places and drive times: © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap contributors</a>, <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a></li>
              <li>Swiss wildlife areas and their winter routes: © <a href="https://www.bafu.admin.ch/jagdbanngebiete" target="_blank" rel="noopener">BAFU</a></li>
              <li>Reserves of Bavaria, simplified: Datenquelle: Bayerisches Landesamt für Umwelt, <a href="https://www.lfu.bayern.de" target="_blank" rel="noopener">www.lfu.bayern.de</a> (CC BY 4.0)</li>
              <li>Hut photos: <a href="https://commons.wikimedia.org" target="_blank" rel="noopener">Wikimedia Commons</a>, authors and licences at each photo</li>
              <li>Satellite: © Esri World Imagery, © swisstopo SWISSIMAGE</li>
              <li>Satellite snow: contains modified <a href="https://www.copernicus.eu/" target="_blank" rel="noopener">Copernicus</a> Sentinel data ${new Date().getFullYear()}</li>
              <li>Avalanche: © <a href="https://avalanche.report/more/open-data" target="_blank" rel="noopener">EAWS / avalanche.report</a> (CC BY 4.0), <a href="https://www.slf.ch/" target="_blank" rel="noopener">WSL SLF</a>, eaws-regions (CC0-1.0), SLABS-1LR (Degraeuwe et al., 2024)</li>
              <li>Weather: MeteoSwiss and DWD via <a href="https://open-meteo.com/" target="_blank" rel="noopener">Open-Meteo</a> (non-commercial)</li>
              <li>Clouds and sky of past hours: contains modified <a href="https://www.eumetsat.int/" target="_blank" rel="noopener">EUMETSAT</a> Meteosat data ${new Date().getFullYear()} (CC BY 4.0)</li>
              <li>Precipitation of past hours, adapted: Source: <a href="https://www.meteoswiss.admin.ch/" target="_blank" rel="noopener">MeteoSwiss</a> (CombiPrecip), <a href="https://data.hub.geosphere.at/dataset/inca-v2-1h-1km" target="_blank" rel="noopener">GeoSphere Austria</a> (INCA, CC BY 4.0)</li>
              <li>Weather stations (CC BY 4.0): <a href="https://www.slf.ch/" target="_blank" rel="noopener">WSL Institute for Snow and Avalanche Research SLF</a>, <a href="https://data.hub.geosphere.at/" target="_blank" rel="noopener">GeoSphere Austria</a>, <a href="https://avalanche.report/weather/stations" target="_blank" rel="noopener">avalanche.report</a> with LWD Tirol, HD Tirol and others</li>
            </ul>
          </div>
        </div>
      </aside>
    `;

    // Download progress arrives many times a second. New markup would end a scroll each time.
    if (html !== this.builtHtml || !this.container.querySelector('#settings-panel')) {
      this.builtHtml = html;
      replacePanel(this.container, html);
      this.bind(offlineStats.packs);
      this.bindPace(settings.pace);
    }
    this.container.querySelector('#settings-offline-total')!.textContent = formatMb(
      offlineStats.totalBytes
    );
    showProgress(this.container, offlineStats.progress);
  }

  private bindPace(pace: PaceSettings): void {
    for (const { key, text } of PACE_ROWS) {
      const input = this.container.querySelector<HTMLInputElement>(`#pace-${key}`)!;
      attachTouchSlider(input.parentElement!, input, { scrolls: true });
      input.addEventListener('input', () => {
        pace = { ...pace, [key]: Number(input.value) };
        this.container.querySelector(`#pace-${key}-val`)!.textContent = text(pace[key]);
        this.callbacks.onChangePace(pace);
      });
    }
    this.container.querySelector('#settings-pace-reset')!.addEventListener('click', () => {
      this.callbacks.onChangePace({ ...DEFAULT_PACE });
      for (const { key } of PACE_ROWS) {
        const input = this.container.querySelector<HTMLInputElement>(`#pace-${key}`)!;
        input.value = String(DEFAULT_PACE[key]);
        input.dispatchEvent(new Event('input'));
      }
    });
  }

  showStationsNote(text: string): void {
    const note = this.container.querySelector('#settings-stations-note');
    if (note) note.textContent = text;
  }

  private async searchHome(query: string): Promise<void> {
    const seq = ++this.homeSeq;
    const places = query.trim().length < 2 ? [] : await this.callbacks.onSearchHome(query);
    const list = this.container.querySelector<HTMLElement>('#settings-home-results');
    if (seq !== this.homeSeq || !list) return;
    list.innerHTML = places.length
      ? places
          .map(
            (p, i) => `<li role="option"><button type="button" class="search-result-btn" data-home="${i}">
              <span class="search-result-name truncate">${escapeHtml(p.name)}</span>
              <span class="search-result-sub truncate">${escapeHtml(p.subtitle)}</span>
            </button></li>`
          )
          .join('')
      : query.trim().length < 2
        ? ''
        : '<li class="search-empty">No matches in or near the Alps</li>';
    for (const btn of list.querySelectorAll<HTMLButtonElement>('[data-home]')) {
      btn.addEventListener('click', () => {
        const { name, lng, lat } = places[Number(btn.dataset.home)];
        this.callbacks.onChangeHome({ name, lng, lat });
      });
    }
  }

  private bind(packs: OfflineMapPack[]): void {
    const homeInput = this.container.querySelector<HTMLInputElement>('#settings-home-input')!;
    homeInput.addEventListener('input', () => {
      if (this.homeTimer !== null) window.clearTimeout(this.homeTimer);
      this.homeTimer = window.setTimeout(() => void this.searchHome(homeInput.value), 200);
    });

    this.container
      .querySelector<HTMLButtonElement>('#settings-close-btn')!
      .addEventListener('click', () => this.callbacks.onClose());
    this.container
      .querySelector<HTMLButtonElement>('#settings-winter-btn')!
      .addEventListener('click', () => this.callbacks.onChangeSeason('winter'));
    this.container
      .querySelector<HTMLButtonElement>('#settings-summer-btn')!
      .addEventListener('click', () => this.callbacks.onChangeSeason('summer'));

    const viewBtns = [false, true].map((is3D) => ({
      is3D,
      el: this.container.querySelector<HTMLButtonElement>(`#settings-${is3D ? 3 : 2}d-btn`)!,
    }));
    for (const { is3D, el } of viewBtns) {
      el.addEventListener('click', () => {
        for (const btn of viewBtns) {
          btn.el.classList.toggle('active', btn.is3D === is3D);
          btn.el.setAttribute('aria-pressed', String(btn.is3D === is3D));
        }
        afterPaint(() => this.callbacks.onToggle3D(is3D));
      });
    }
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
      .querySelector<HTMLInputElement>('#settings-stations-cb')!
      .addEventListener('change', (e) =>
        this.callbacks.onToggleStations((e.target as HTMLInputElement).checked)
      );
    this.container
      .querySelector<HTMLInputElement>('#settings-new-snow-cb')!
      .addEventListener('change', (e) =>
        this.callbacks.onToggleNewSnow((e.target as HTMLInputElement).checked)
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
        const pack = packs.find((p) => p.id === btn.dataset.packView);
        if (pack) this.callbacks.onViewOfflinePack(pack);
      });
    }
    for (const btn of this.container.querySelectorAll<HTMLButtonElement>('[data-pack-update]')) {
      btn.addEventListener('click', () => {
        const pack = packs.find((p) => p.id === btn.dataset.packUpdate);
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
