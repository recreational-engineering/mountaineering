import { ACCESS_LAYERS, ALWAYS_LAYERS, NEW_SNOW_LAYERS, SHEET_LAYOUT_QUERY, WINTER_ONLY_LAYERS } from '../config/alps';
import { LAYER_INFO } from '../config/layer-info';
import { LAYER_LEGENDS } from '../config/scales';
import type { BasemapId, LayerId, LayerState, SeasonMode } from '../types';
import type { UserLocationState } from '../platform/user-location';
import { escapeHtml } from '../utils/html';
import { afterPaint } from './slider-activity';
import { attachTouchSlider } from './touch-slider';

export interface LayerCardCallbacks {
  onChangeBasemap: (id: BasemapId) => void;
  /** Switching an overlay on switches all others off. */
  onToggleLayer: (id: LayerId, visible: boolean) => void;
  /** One value for every overlay. */
  onChangeOpacity: (opacity: number) => void;
  onToggleSnowlineMask: (enabled: boolean) => void;
  onToggleScale: (visible: boolean) => void;
  onToggleLocation: (visible: boolean) => void;
  onResetNorth: () => void;
}

const LAYER_LABELS: Record<LayerId, string> = {
  sun: 'Shadow',
  cloud: 'Cloud Cover',
  wind: 'Wind Strength',
  temp: 'Ground Temp',
  precip: 'Precipitation',
  'avalanche-detail': 'Avalanche Detail',
  'avalanche-official': 'Avalanche Official',
  slope: 'Slope Angle',
  'snow-height': 'Snow Height',
  'snow-quality': 'Snow Quality',
  'new-snow-24': 'New Snow 24 h',
  'new-snow-72': 'New Snow 72 h',
  zones: 'Nature Protection',
  'satellite-snow': 'Satellite Snow',
};

function statusTextOf(st: LayerState): string {
  switch (st.status) {
    case 'loading':
      return 'Loading…';
    case 'live':
      return st.detail ?? 'Live';
    case 'cached':
      return 'Cached';
    case 'unavailable':
      return 'No bulletin';
    case 'error':
      return st.detail ?? 'Error';
    default:
      return '';
  }
}

export class LayerCard {
  private readonly container: HTMLElement;
  private readonly callbacks: LayerCardCallbacks;
  private expanded = false;
  private season: SeasonMode = 'winter';
  private basemap: BasemapId = 'topo';
  private snowlineMask = true;
  private showScale: boolean;
  private layers: Record<LayerId, LayerState> | null = null;
  private infoDialog: HTMLDialogElement | null = null;
  private infoLayer: LayerId | null = null;
  /** What the markup on the page was built for. */
  private builtFor = '';
  private bearing = 0;
  private location: UserLocationState = { on: false, message: '' };

  constructor(
    container: HTMLElement,
    showScale: boolean,
    private opacity: number,
    private showNewSnow: boolean,
    callbacks: LayerCardCallbacks
  ) {
    this.showScale = showScale;
    this.container = container;
    this.callbacks = callbacks;
  }

  sync(
    season: SeasonMode,
    basemap: BasemapId,
    layers: Record<LayerId, LayerState>,
    snowlineMask: boolean
  ): void {
    this.season = season;
    this.basemap = basemap;
    this.layers = layers;
    this.snowlineMask = snowlineMask;
    // New markup would end a drag, lose a tap and scroll the panel back to the top
    if (this.builtFor !== this.markupKey()) this.render();
    else if (this.expanded) this.update();
    this.syncInfoStatus();
  }

  setLocation(state: UserLocationState): void {
    this.location = state;
    const toggle = this.container.querySelector<HTMLInputElement>('#location-toggle');
    if (!toggle) return;
    toggle.checked = state.on;
    this.container.querySelector('#location-note')!.textContent = state.message;
  }

  /** Turns the compass beside the collapsed button. */
  setBearing(bearing: number): void {
    this.bearing = bearing;
    const compass = this.container.querySelector<SVGElement>('#map-compass-btn svg');
    if (compass) compass.style.transform = `rotate(${-bearing}deg)`;
  }

  private markupKey(): string {
    return this.expanded ? `expanded ${this.season} ${this.showNewSnow}` : `compact ${this.countActive()}`;
  }

  private countActive(): number {
    return this.getVisibleIds().filter((id) => this.layers![id].visible).length;
  }

  /** Brings the expanded card up to date without replacing its controls. */
  private update(): void {
    const el = <T extends HTMLElement>(id: string) => this.container.querySelector<T>(`#${id}`)!;
    el('basemap-topo-btn').classList.toggle('active', this.basemap === 'topo');
    el('basemap-sat-btn').classList.toggle('active', this.basemap === 'satellite');
    for (const id of this.getVisibleIds()) {
      const st = this.layers![id];
      el(`layer-item-${id}`).classList.toggle('active', st.visible);
      el<HTMLInputElement>(`layer-toggle-${id}`).checked = st.visible;
    }
    const mask = this.container.querySelector<HTMLInputElement>('#slabs-snowline-mask-toggle');
    if (mask) mask.checked = this.snowlineMask;
  }

  /** On small screens the expanded card and the side panel share the same space. */
  collapseOnSmallScreen(): void {
    if (!this.expanded || !window.matchMedia(SHEET_LAYOUT_QUERY).matches) return;
    this.expanded = false;
    this.render();
  }

  /** Lists the new snow layers or leaves them out, from the next sync on. */
  setNewSnow(show: boolean): void {
    this.showNewSnow = show;
  }

  private winterLayers(): LayerId[] {
    return this.showNewSnow ? WINTER_ONLY_LAYERS : WINTER_ONLY_LAYERS.filter((id) => !NEW_SNOW_LAYERS.includes(id));
  }

  private getVisibleIds(): LayerId[] {
    return this.season === 'winter'
      ? [...ALWAYS_LAYERS, ...this.winterLayers(), ...ACCESS_LAYERS]
      : [...ALWAYS_LAYERS, ...ACCESS_LAYERS];
  }

  private render(): void {
    if (!this.layers) return;
    const ids = this.getVisibleIds();
    const activeCount = this.countActive();
    this.builtFor = this.markupKey();

    if (!this.expanded) {
      this.container.innerHTML = `
        <div class="layer-card-compact">
          <button type="button" class="layer-card-compact-btn" id="layer-card-toggle" aria-expanded="false">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polygon points="12 2 2 7 12 12 22 7 12 2"/>
              <polyline points="2 17 12 22 22 17"/>
              <polyline points="2 12 12 17 22 12"/>
            </svg>
            <span>Layers</span>
            ${activeCount > 0 ? `<span class="layer-card-count">${activeCount}</span>` : ''}
          </button>
          <button type="button" class="layer-card-compass" id="map-compass-btn" aria-label="Reset to north" title="Reset to north">
            <svg viewBox="0 0 26 26" fill="none" aria-hidden="true">
              <circle cx="13" cy="13" r="11" stroke="currentColor" stroke-width="1.5" stroke-dasharray="1.5 4.26" />
              <path d="M13 1 15.5 5h-5Z" fill="#ff6b6b" />
              <text x="13" y="17" text-anchor="middle" font-size="11" font-weight="600" fill="currentColor">N</text>
            </svg>
          </button>
        </div>
      `;
      this.container
        .querySelector<HTMLButtonElement>('#layer-card-toggle')!
        .addEventListener('click', () => {
          this.expanded = true;
          this.render();
        });
      this.container
        .querySelector<HTMLButtonElement>('#map-compass-btn')!
        .addEventListener('click', () => this.callbacks.onResetNorth());
      this.setBearing(this.bearing);
      return;
    }

    const renderGroup = (title: string, groupIds: LayerId[]) => `
      <div class="panel-section">
        <p class="section-label">${title}</p>
        <div class="layer-list">
          ${groupIds
            .map((id) => {
              const st = this.layers![id];
              const name = LAYER_LABELS[id];
              return `
                <div class="layer-item${st.visible ? ' active' : ''}" id="layer-item-${id}">
                  <div class="layer-item-row">
                    <label class="layer-item-label" for="layer-toggle-${id}">
                      <span>${name}</span>
                    </label>
                    <button type="button" class="icon-btn layer-info-btn" id="layer-info-${id}" aria-label="About ${name}" aria-haspopup="dialog">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.6v.01"/></svg>
                    </button>
                    <label class="switch" aria-label="Toggle ${name}">
                      <input type="checkbox" id="layer-toggle-${id}" ${st.visible ? 'checked' : ''} />
                      <span class="switch-track"></span>
                    </label>
                  </div>
                  ${
                    id === 'avalanche-detail'
                      ? `
                    <div class="layer-item-sub">
                      <label class="check-row">
                        <span>Hide below snowline</span>
                        <input type="checkbox" id="slabs-snowline-mask-toggle" ${this.snowlineMask ? 'checked' : ''} />
                      </label>
                      <p class="note warn">Planning aid. Green or uncolored ≠ safe.</p>
                    </div>
                  `
                      : ''
                  }
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    `;

    const pct = Math.round(this.opacity * 100);
    this.container.innerHTML = `
      <aside class="glass-card layer-card-expanded" id="layer-card-expanded" aria-label="Map layer options">
        <div class="panel-header">
          <h2 class="panel-title">Layers</h2>
          <button type="button" class="icon-btn" id="layer-card-close" aria-label="Collapse layers"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
        </div>
        <div class="panel-scroll">
          <div class="panel-section">
            <div class="segmented" role="group" aria-label="Base map">
              <button type="button" class="seg-btn${this.basemap === 'topo' ? ' active' : ''}" id="basemap-topo-btn">Topo</button>
              <button type="button" class="seg-btn${this.basemap === 'satellite' ? ' active' : ''}" id="basemap-sat-btn">Satellite</button>
            </div>
            <div class="layer-item-row slider-row">
              <label class="layer-item-label" for="layer-opacity">Opacity</label>
              <div class="slider-hit in-panel" id="layer-opacity-hit">
                <input type="range" min="15" max="100" value="${pct}" id="layer-opacity" />
              </div>
              <span class="mono" id="layer-opacity-val">${pct}%</span>
            </div>
            <div class="layer-item-row">
              <label class="layer-item-label" for="scale-toggle">Scale</label>
              <span class="switch">
                <input type="checkbox" id="scale-toggle" ${this.showScale ? 'checked' : ''} />
                <span class="switch-track"></span>
              </span>
            </div>
            <div class="layer-item-row">
              <label class="layer-item-label" for="location-toggle">Current location</label>
              <span class="switch">
                <input type="checkbox" id="location-toggle" ${this.location.on ? 'checked' : ''} />
                <span class="switch-track"></span>
              </span>
            </div>
            <p class="note location-note" id="location-note" role="status">${escapeHtml(this.location.message)}</p>
          </div>
          ${renderGroup('Weather', ALWAYS_LAYERS)}
          ${this.season === 'winter' ? renderGroup('Winter', this.winterLayers()) : ''}
          ${renderGroup('Access', ACCESS_LAYERS)}
        </div>
      </aside>
    `;

    this.container
      .querySelector<HTMLButtonElement>('#layer-card-close')!
      .addEventListener('click', () => {
        this.expanded = false;
        this.render();
      });

    this.container
      .querySelector<HTMLButtonElement>('#basemap-topo-btn')!
      .addEventListener('click', () => this.selectBasemap('topo'));

    this.container
      .querySelector<HTMLButtonElement>('#basemap-sat-btn')!
      .addEventListener('click', () => this.selectBasemap('satellite'));

    const scaleCb = this.container.querySelector<HTMLInputElement>('#scale-toggle')!;
    scaleCb.addEventListener('change', () => {
      this.showScale = scaleCb.checked;
      this.callbacks.onToggleScale(scaleCb.checked);
    });

    // No delay here: browsers tie the permission question to the tap
    const locationCb = this.container.querySelector<HTMLInputElement>('#location-toggle')!;
    locationCb.addEventListener('change', () => this.callbacks.onToggleLocation(locationCb.checked));

    const maskCb = this.container.querySelector<HTMLInputElement>('#slabs-snowline-mask-toggle');
    maskCb?.addEventListener('change', () => this.callbacks.onToggleSnowlineMask(maskCb.checked));

    const slider = this.container.querySelector<HTMLInputElement>('#layer-opacity')!;
    attachTouchSlider(this.container.querySelector<HTMLElement>('#layer-opacity-hit')!, slider, { scrolls: true });
    slider.addEventListener('input', () => {
      this.opacity = Number(slider.value) / 100;
      this.container.querySelector('#layer-opacity-val')!.textContent = `${slider.value}%`;
      this.callbacks.onChangeOpacity(this.opacity);
    });

    for (const id of ids) {
      this.container
        .querySelector<HTMLButtonElement>(`#layer-info-${id}`)!
        .addEventListener('click', () => this.openInfo(id));

      const cb = this.container.querySelector<HTMLInputElement>(`#layer-toggle-${id}`);
      cb?.addEventListener('change', () => {
        const visible = cb.checked;
        // One overlay at a time
        if (visible) for (const other of Object.values(this.layers!)) other.visible = false;
        this.layers![id].visible = visible;
        this.update();
        afterPaint(() => this.callbacks.onToggleLayer(id, visible));
      });
    }
  }

  /** The card that explains a layer: what its colors mean and the state of its data. */
  private openInfo(id: LayerId): void {
    if (!this.infoDialog) {
      const dialog = document.createElement('dialog');
      dialog.className = 'glass-card layer-info-card';
      dialog.id = 'layer-info-card';
      dialog.setAttribute('aria-labelledby', 'layer-info-title');
      dialog.addEventListener('click', (e) => {
        // The dialog itself is only hit beside its content, on the backdrop
        if (e.target === dialog || (e.target as Element).closest('#layer-info-close')) dialog.close();
      });
      document.body.appendChild(dialog);
      this.infoDialog = dialog;
    }
    const legend = LAYER_LEGENDS[id];
    const labels = legend.segments
      ? legend.segments.map((s) => `<span style="flex:${s.weight}">${s.label}</span>`)
      : [legend.lowLabel, legend.midLabel, legend.highLabel].filter(Boolean).map((label) => `<span>${label}</span>`);
    this.infoLayer = id;
    this.infoDialog.innerHTML = `
      <div class="panel-header">
        <h2 class="panel-title" id="layer-info-title">${LAYER_LABELS[id]}</h2>
        <button type="button" class="icon-btn" id="layer-info-close" aria-label="Close"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 5l14 14M19 5 5 19"/></svg></button>
      </div>
      <div class="layer-info-body">
        <p>${LAYER_INFO[id]}</p>
        <div class="layer-info-bar" style="background:${legend.gradientCss}"></div>
        <div class="layer-info-labels${legend.segments ? ' segments' : ''}">${labels.join('')}</div>
        <div class="layer-info-status"><span>Data</span><span class="layer-status" id="layer-info-status"></span></div>
      </div>
    `;
    this.syncInfoStatus();
    this.infoDialog.showModal();
  }

  private syncInfoStatus(): void {
    const status = this.infoLayer && this.infoDialog?.querySelector<HTMLElement>('#layer-info-status');
    if (!status) return;
    const st = this.layers![this.infoLayer!];
    const text = statusTextOf(st);
    status.className = `layer-status ${st.status}`;
    status.textContent = text;
    status.parentElement!.hidden = !text;
  }

  private selectBasemap(id: BasemapId): void {
    this.basemap = id;
    this.update();
    afterPaint(() => this.callbacks.onChangeBasemap(id));
  }
}
