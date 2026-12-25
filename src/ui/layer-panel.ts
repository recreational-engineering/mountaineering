import { EAWS_DANGER_SCALE, SLOPE_BANDS } from '../config/scales';
import type { BasemapId, CloudAltitude, LayerId, LayerState } from '../types';

export interface LayerPanelCallbacks {
  onToggleLayer: (id: LayerId, visible: boolean) => void;
  onChangeOpacity: (id: LayerId, opacity: number) => void;
  onChangeBasemap: (id: BasemapId) => void;
  onToggleHillshade: (visible: boolean) => void;
  onToggle3D: (enabled: boolean) => void;
  onChangeCloudAltitude: (alt: CloudAltitude) => void;
  onToggleWindArrows: (visible: boolean) => void;
}

const LAYER_META: Array<{ id: LayerId; label: string; dot: string }> = [
  { id: 'slope', label: 'Slope Angle', dot: '#FB923C' },
  { id: 'avalanche', label: 'Avalanche Risk', dot: '#FF9900' },
  { id: 'snow', label: 'Snow Height', dot: '#0284C7' },
  { id: 'cloud', label: 'Cloud Cover', dot: '#64748B' },
  { id: 'wind', label: 'Wind Strength', dot: '#10B981' },
];

function renderLegend(id: LayerId): string {
  if (id === 'slope') {
    return `
      <div class="slope-legend-grid" aria-label="Slope angle legend">
        ${SLOPE_BANDS.map(
          (b) =>
            `<span class="slope-chip${b.min >= 40 ? ' dark' : ''}" style="background:${b.hex}" title="${b.risk}">${b.label}</span>`
        ).join('')}
      </div>
    `;
  }

  if (id === 'avalanche') {
    const levels = [1, 2, 3, 4, 5];
    return `
      <div class="slope-legend-grid" style="grid-template-columns:repeat(5,1fr)" aria-label="EAWS avalanche danger legend">
        ${levels
          .map((lvl) => {
            const s = EAWS_DANGER_SCALE[lvl];
            return `<span class="slope-chip" style="background:${s.color};color:${s.text}" title="${s.label}">${lvl}</span>`;
          })
          .join('')}
      </div>
      <div class="legend-ticks"><span>Low</span><span>Moderate</span><span>Consid.</span><span>High</span><span>Extreme</span></div>
    `;
  }

  if (id === 'snow') {
    return `
      <div class="legend-bar" style="background:linear-gradient(90deg, rgba(186,230,253,0.45), #38bdf8, #0284c7, #1e40af, #312e81)"></div>
      <div class="legend-ticks"><span>0</span><span>35</span><span>100</span><span>200</span><span>300+ cm</span></div>
    `;
  }

  if (id === 'cloud') {
    return `
      <div class="legend-bar" style="background:linear-gradient(90deg, rgba(241,245,249,0.2), #cbd5e1, #94a3b8, #334155)"></div>
      <div class="legend-ticks"><span>0%</span><span>25%</span><span>50%</span><span>75%</span><span>100%</span></div>
    `;
  }

  return `
    <div class="legend-bar" style="background:linear-gradient(90deg, #a7f3d0, #34d399, #facc15, #f97316, #ef4444, #7f1d1d)"></div>
    <div class="legend-ticks"><span>0</span><span>20</span><span>40</span><span>60</span><span>90+ km/h</span></div>
  `;
}

export class LayerPanel {
  private readonly root: HTMLElement;
  private collapsed = false;
  private readonly layerCards = new Map<LayerId, HTMLElement>();
  private readonly statusEls = new Map<LayerId, HTMLElement>();
  private readonly checkboxes = new Map<LayerId, HTMLInputElement>();
  private readonly topoBtn: HTMLButtonElement;
  private readonly satBtn: HTMLButtonElement;
  private readonly check3D: HTMLInputElement;
  private readonly checkHillshade: HTMLInputElement;
  private readonly cloudBtns = new Map<CloudAltitude, HTMLButtonElement>();
  private readonly windArrowCheck: HTMLInputElement;

  constructor(container: HTMLElement, callbacks: LayerPanelCallbacks) {
    this.root = document.createElement('aside');
    this.root.className = 'glass-panel layers-panel';
    this.root.id = 'layers-panel';
    this.root.setAttribute('aria-label', 'Map layers');

    this.root.innerHTML = `
      <div class="layers-header">
        <h2 class="layers-title">Layers</h2>
        <button type="button" class="collapse-btn" id="layers-collapse-btn" aria-expanded="true">
          <span id="layers-collapse-text">Hide</span>
        </button>
      </div>
      <div class="layers-body">
        <section>
          <p class="section-label">Basemap</p>
          <div class="segmented" role="group" aria-label="Basemap selection">
            <button type="button" class="seg-btn active" id="basemap-topo-btn">Alpine Topo</button>
            <button type="button" class="seg-btn" id="basemap-sat-btn">Satellite</button>
          </div>
          <div class="terrain-quick-row">
            <label class="inline-check">
              <input type="checkbox" id="toggle-3d-inline" checked />
              <span>3D Relief</span>
            </label>
            <label class="inline-check">
              <input type="checkbox" id="toggle-hillshade" checked />
              <span>Hillshade</span>
            </label>
          </div>
        </section>

        <section>
          <p class="section-label">Overlays</p>
          <div class="layer-list">
            ${LAYER_META.map(
              (meta) => `
              <div class="layer-card" id="layer-card-${meta.id}">
                <div class="layer-row">
                  <label class="layer-toggle-label" for="layer-toggle-${meta.id}">
                    <span class="layer-swatch-dot" style="background:${meta.dot}"></span>
                    <span class="layer-name">${meta.label}</span>
                  </label>
                  <span class="layer-status" id="layer-status-${meta.id}"></span>
                  <label class="switch" aria-label="Toggle ${meta.label}">
                    <input type="checkbox" id="layer-toggle-${meta.id}" />
                    <span class="switch-track"></span>
                  </label>
                </div>
                <div class="layer-controls">
                  ${
                    meta.id === 'cloud'
                      ? `
                    <div class="segmented four" role="group" aria-label="Cloud altitude">
                      <button type="button" class="seg-btn active" data-cloud="total" id="cloud-alt-total">All</button>
                      <button type="button" class="seg-btn" data-cloud="low" id="cloud-alt-low">Low</button>
                      <button type="button" class="seg-btn" data-cloud="mid" id="cloud-alt-mid">Mid</button>
                      <button type="button" class="seg-btn" data-cloud="high" id="cloud-alt-high">High</button>
                    </div>
                  `
                      : ''
                  }
                  ${
                    meta.id === 'wind'
                      ? `
                    <label class="inline-check" style="font-size:11px">
                      <input type="checkbox" id="toggle-wind-arrows" checked />
                      <span>Directional arrows</span>
                    </label>
                  `
                      : ''
                  }
                  <div class="slider-row">
                    <span>Opacity</span>
                    <input type="range" min="15" max="100" value="60" id="layer-opacity-${meta.id}" aria-label="${meta.label} opacity" />
                    <span class="slider-val" id="layer-opacity-val-${meta.id}">60%</span>
                  </div>
                  ${renderLegend(meta.id)}
                </div>
              </div>
            `
            ).join('')}
          </div>
        </section>
      </div>
    `;

    container.appendChild(this.root);

    // Collapse toggle
    const collapseBtn = this.root.querySelector<HTMLButtonElement>('#layers-collapse-btn')!;
    const collapseText = this.root.querySelector<HTMLElement>('#layers-collapse-text')!;
    collapseBtn.addEventListener('click', () => {
      this.collapsed = !this.collapsed;
      this.root.classList.toggle('collapsed', this.collapsed);
      collapseBtn.setAttribute('aria-expanded', String(!this.collapsed));
      collapseText.textContent = this.collapsed ? 'Show' : 'Hide';
    });

    // Basemaps
    this.topoBtn = this.root.querySelector<HTMLButtonElement>('#basemap-topo-btn')!;
    this.satBtn = this.root.querySelector<HTMLButtonElement>('#basemap-sat-btn')!;
    this.topoBtn.addEventListener('click', () => callbacks.onChangeBasemap('topo'));
    this.satBtn.addEventListener('click', () => callbacks.onChangeBasemap('satellite'));

    // 3D & Hillshade
    this.check3D = this.root.querySelector<HTMLInputElement>('#toggle-3d-inline')!;
    this.checkHillshade = this.root.querySelector<HTMLInputElement>('#toggle-hillshade')!;
    this.check3D.addEventListener('change', () => callbacks.onToggle3D(this.check3D.checked));
    this.checkHillshade.addEventListener('change', () =>
      callbacks.onToggleHillshade(this.checkHillshade.checked)
    );

    // Cloud altitude
    for (const alt of ['total', 'low', 'mid', 'high'] as CloudAltitude[]) {
      const btn = this.root.querySelector<HTMLButtonElement>(`#cloud-alt-${alt}`)!;
      this.cloudBtns.set(alt, btn);
      btn.addEventListener('click', () => callbacks.onChangeCloudAltitude(alt));
    }

    // Wind arrows
    this.windArrowCheck = this.root.querySelector<HTMLInputElement>('#toggle-wind-arrows')!;
    this.windArrowCheck.addEventListener('change', () =>
      callbacks.onToggleWindArrows(this.windArrowCheck.checked)
    );

    // Layers
    for (const meta of LAYER_META) {
      const card = this.root.querySelector<HTMLElement>(`#layer-card-${meta.id}`)!;
      const cb = this.root.querySelector<HTMLInputElement>(`#layer-toggle-${meta.id}`)!;
      const status = this.root.querySelector<HTMLElement>(`#layer-status-${meta.id}`)!;
      const slider = this.root.querySelector<HTMLInputElement>(`#layer-opacity-${meta.id}`)!;
      const valEl = this.root.querySelector<HTMLElement>(`#layer-opacity-val-${meta.id}`)!;

      this.layerCards.set(meta.id, card);
      this.checkboxes.set(meta.id, cb);
      this.statusEls.set(meta.id, status);

      cb.addEventListener('change', () => callbacks.onToggleLayer(meta.id, cb.checked));
      slider.addEventListener('input', () => {
        const pct = Number(slider.value);
        valEl.textContent = `${pct}%`;
        callbacks.onChangeOpacity(meta.id, pct / 100);
      });
    }

    // Auto-collapse on narrow mobile viewports
    if (window.matchMedia('(max-width: 820px)').matches) {
      this.collapsed = true;
      this.root.classList.add('collapsed');
      collapseBtn.setAttribute('aria-expanded', 'false');
      collapseText.textContent = 'Show';
    }
  }

  syncBasemap(id: BasemapId): void {
    this.topoBtn.classList.toggle('active', id === 'topo');
    this.satBtn.classList.toggle('active', id === 'satellite');
  }

  sync3D(enabled: boolean): void {
    this.check3D.checked = enabled;
  }

  syncCloudAltitude(alt: CloudAltitude): void {
    for (const [k, btn] of this.cloudBtns.entries()) {
      btn.classList.toggle('active', k === alt);
    }
  }

  syncLayer(id: LayerId, state: LayerState): void {
    const card = this.layerCards.get(id);
    const cb = this.checkboxes.get(id);
    const status = this.statusEls.get(id);
    const slider = this.root.querySelector<HTMLInputElement>(`#layer-opacity-${id}`);
    const valEl = this.root.querySelector<HTMLElement>(`#layer-opacity-val-${id}`);

    if (card) card.classList.toggle('active', state.visible);
    if (cb) cb.checked = state.visible;
    if (slider && valEl) {
      const pct = Math.round(state.opacity * 100);
      slider.value = String(pct);
      valEl.textContent = `${pct}%`;
    }

    if (status) {
      status.className = 'layer-status';
      if (state.status === 'loading') {
        status.classList.add('loading');
        status.textContent = 'Loading…';
      } else if (state.status === 'live') {
        status.classList.add('live');
        status.textContent = state.detail ?? 'Live';
      } else if (state.status === 'partial') {
        status.textContent = state.detail ?? 'Partial';
      } else if (state.status === 'error') {
        status.classList.add('error');
        status.textContent = state.detail ?? 'Error';
      } else {
        status.textContent = '';
      }
    }
  }
}
