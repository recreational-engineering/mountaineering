import { ALWAYS_LAYERS, WINTER_ONLY_LAYERS } from '../config/alps';
import type { BasemapId, LayerId, LayerState, SeasonMode } from '../types';
import { escapeHtml } from '../utils/html';

export interface LayerCardCallbacks {
  onChangeBasemap: (id: BasemapId) => void;
  onToggleLayer: (id: LayerId, visible: boolean) => void;
  onChangeOpacity: (id: LayerId, opacity: number) => void;
  onToggleSnowlineMask: (enabled: boolean) => void;
}

const LAYER_LABELS: Record<LayerId, { name: string; dot: string }> = {
  cloud: { name: 'Cloud Cover', dot: '#64748b' },
  wind: { name: 'Wind Strength', dot: '#22c55e' },
  temp: { name: 'Ground Temp', dot: '#3b82f6' },
  precip: { name: 'Precipitation', dot: '#0ea5e9' },
  'avalanche-detail': { name: 'Avalanche Detail (SLABS)', dot: '#ef4444' },
  'avalanche-official': { name: 'Avalanche Official', dot: '#ff9900' },
  slope: { name: 'Slope Angle', dot: '#f97316' },
  'snow-height': { name: 'Snow Height', dot: '#16a34a' },
  'snow-quality': { name: 'Snow Quality', dot: '#15803d' },
};

export class LayerCard {
  private readonly container: HTMLElement;
  private readonly callbacks: LayerCardCallbacks;
  private expanded = false;
  private season: SeasonMode = 'winter';
  private basemap: BasemapId = 'topo';
  private snowlineMask = true;
  private layers: Record<LayerId, LayerState> | null = null;

  constructor(container: HTMLElement, callbacks: LayerCardCallbacks) {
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
    this.render();
  }

  private getVisibleIds(): LayerId[] {
    return this.season === 'winter'
      ? [...ALWAYS_LAYERS, ...WINTER_ONLY_LAYERS]
      : [...ALWAYS_LAYERS];
  }

  private render(): void {
    if (!this.layers) return;
    const ids = this.getVisibleIds();
    const activeCount = ids.filter((id) => this.layers![id].visible).length;

    if (!this.expanded) {
      this.container.innerHTML = `
        <button type="button" class="layer-card-compact-btn" id="layer-card-toggle" aria-expanded="false">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polygon points="12 2 2 7 12 12 22 7 12 2"/>
            <polyline points="2 17 12 22 22 17"/>
            <polyline points="2 12 12 17 22 12"/>
          </svg>
          <span>Layers</span>
          ${activeCount > 0 ? `<span class="layer-card-count">${activeCount}</span>` : ''}
        </button>
      `;
      this.container
        .querySelector<HTMLButtonElement>('#layer-card-toggle')!
        .addEventListener('click', () => {
          this.expanded = true;
          this.render();
        });
      return;
    }

    const renderGroup = (title: string, groupIds: LayerId[]) => `
      <div>
        <p class="section-label">${title}</p>
        <div style="display:flex;flex-direction:column;gap:5px">
          ${groupIds
            .map((id) => {
              const st = this.layers![id];
              const meta = LAYER_LABELS[id];
              const pct = Math.round(st.opacity * 100);
              const statusText =
                st.status === 'loading'
                  ? 'Loading…'
                  : st.status === 'live'
                    ? st.detail ?? 'Live'
                    : st.status === 'cached'
                      ? 'Cached'
                      : st.status === 'unavailable'
                        ? 'No bulletin'
                        : st.status === 'error'
                          ? st.detail ?? 'Error'
                          : '';
              return `
                <div class="layer-item${st.visible ? ' active' : ''}" id="layer-item-${id}">
                  <div class="layer-item-row">
                    <label class="layer-item-label" for="layer-toggle-${id}">
                      <span class="layer-dot" style="background:${meta.dot}"></span>
                      <span>${meta.name}</span>
                    </label>
                    <span class="layer-status ${st.status}" id="layer-status-${id}">${escapeHtml(statusText)}</span>
                    <label class="switch" aria-label="Toggle ${meta.name}">
                      <input type="checkbox" id="layer-toggle-${id}" ${st.visible ? 'checked' : ''} />
                      <span class="switch-track"></span>
                    </label>
                  </div>
                  <div class="layer-item-sub">
                    ${
                      id === 'avalanche-detail'
                        ? `
                      <label style="display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--ink-2);cursor:pointer">
                        <input type="checkbox" id="slabs-snowline-mask-toggle" ${this.snowlineMask ? 'checked' : ''} />
                        <span>Soft snowline mask (&lt;5→30 cm)</span>
                      </label>
                      <div style="font-size:9.5px;color:var(--warn);line-height:1.3">
                        Planning exposure aid only — green/uncolored ≠ safe.
                      </div>
                    `
                        : ''
                    }
                    <div class="slider-row">
                      <span>Opacity</span>
                      <input type="range" min="15" max="100" value="${pct}" id="layer-opacity-${id}" />
                      <span class="mono" id="layer-opacity-val-${id}" style="min-width:28px;text-align:right">${pct}%</span>
                    </div>
                  </div>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    `;

    this.container.innerHTML = `
      <aside class="glass-card layer-card-expanded" id="layer-card-expanded" aria-label="Map layer options">
        <div class="panel-header">
          <h2 class="panel-title">Layers</h2>
          <button type="button" class="icon-btn" id="layer-card-close" aria-label="Collapse layers">&times;</button>
        </div>
        <div class="panel-scroll">
          <div>
            <p class="section-label">Base View</p>
            <div class="segmented" role="group" aria-label="Base map">
              <button type="button" class="seg-btn${this.basemap === 'topo' ? ' active' : ''}" id="basemap-topo-btn">Map (Topo)</button>
              <button type="button" class="seg-btn${this.basemap === 'satellite' ? ' active' : ''}" id="basemap-sat-btn">Satellite</button>
            </div>
          </div>
          ${renderGroup('Weather & Conditions', ALWAYS_LAYERS)}
          ${this.season === 'winter' ? renderGroup('Winter Layers', WINTER_ONLY_LAYERS) : ''}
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
      .addEventListener('click', () => this.callbacks.onChangeBasemap('topo'));

    this.container
      .querySelector<HTMLButtonElement>('#basemap-sat-btn')!
      .addEventListener('click', () => this.callbacks.onChangeBasemap('satellite'));

    const maskCb = this.container.querySelector<HTMLInputElement>('#slabs-snowline-mask-toggle');
    maskCb?.addEventListener('change', () => this.callbacks.onToggleSnowlineMask(maskCb.checked));

    for (const id of ids) {
      const cb = this.container.querySelector<HTMLInputElement>(`#layer-toggle-${id}`);
      cb?.addEventListener('change', () => this.callbacks.onToggleLayer(id, cb.checked));

      const slider = this.container.querySelector<HTMLInputElement>(`#layer-opacity-${id}`);
      slider?.addEventListener('input', () => {
        const val = Number(slider.value);
        const valEl = this.container.querySelector<HTMLElement>(`#layer-opacity-val-${id}`);
        if (valEl) valEl.textContent = `${val}%`;
        if (this.layers?.[id]) {
          this.layers[id].opacity = val / 100;
        }
        this.callbacks.onChangeOpacity(id, val / 100);
      });
    }
  }
}
