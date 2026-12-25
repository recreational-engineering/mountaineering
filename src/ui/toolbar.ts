export interface ToolbarCallbacks {
  onTogglePlanMode: () => void;
  onImportGpx: (xml: string) => void;
  onToggle3D: () => void;
  onResetNorth: () => void;
  onOpenInfo: () => void;
}

export class Toolbar {
  private readonly planBtn: HTMLButtonElement;
  private readonly mode3DBtn: HTMLButtonElement;
  private readonly gpxInput: HTMLInputElement;

  constructor(container: HTMLElement, callbacks: ToolbarCallbacks) {
    container.innerHTML = `
      <button type="button" class="glass-pill tool-btn" id="btn-plan-tour" title="Click waypoints on the map to plan a tour">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="5" cy="19" r="2.5"/>
          <circle cx="19" cy="5" r="2.5"/>
          <path d="M7.5 18C12 16 11 8 16.5 6"/>
        </svg>
        <span>Plan Tour</span>
      </button>

      <button type="button" class="glass-pill tool-btn" id="btn-import-gpx" title="Import a GPX route or track">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="17 8 12 3 7 8"/>
          <line x1="12" y1="3" x2="12" y2="15"/>
        </svg>
        <span>GPX</span>
      </button>
      <input type="file" id="gpx-file-input" accept=".gpx,application/gpx+xml,application/xml,text/xml" class="hidden" />

      <button type="button" class="glass-pill tool-btn active" id="btn-toggle-3d" title="Toggle 2D / 3D terrain view">
        <span id="btn-toggle-3d-label">3D</span>
      </button>

      <button type="button" class="glass-pill tool-btn icon-only" id="btn-reset-north" title="Reset map bearing to North" aria-label="Reset North">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polygon points="12 2 15.5 12 12 10 8.5 12 12 2" fill="currentColor"/>
          <polygon points="12 22 8.5 12 12 14 15.5 12 12 22"/>
        </svg>
      </button>

      <button type="button" class="glass-pill tool-btn icon-only" id="btn-open-info" title="About, specification & data sources" aria-label="About and data sources">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9"/>
          <line x1="12" y1="16" x2="12" y2="12"/>
          <line x1="12" y1="8" x2="12.01" y2="8"/>
        </svg>
      </button>
    `;

    this.planBtn = container.querySelector<HTMLButtonElement>('#btn-plan-tour')!;
    this.mode3DBtn = container.querySelector<HTMLButtonElement>('#btn-toggle-3d')!;
    this.gpxInput = container.querySelector<HTMLInputElement>('#gpx-file-input')!;

    this.planBtn.addEventListener('click', () => callbacks.onTogglePlanMode());
    this.mode3DBtn.addEventListener('click', () => callbacks.onToggle3D());

    container.querySelector<HTMLButtonElement>('#btn-import-gpx')!.addEventListener('click', () => {
      this.gpxInput.click();
    });

    this.gpxInput.addEventListener('change', async () => {
      const file = this.gpxInput.files?.[0];
      if (!file) return;
      const text = await file.text();
      callbacks.onImportGpx(text);
      this.gpxInput.value = '';
    });

    container.querySelector<HTMLButtonElement>('#btn-reset-north')!.addEventListener('click', () => {
      callbacks.onResetNorth();
    });

    container.querySelector<HTMLButtonElement>('#btn-open-info')!.addEventListener('click', () => {
      callbacks.onOpenInfo();
    });
  }

  syncPlanMode(active: boolean): void {
    this.planBtn.classList.toggle('active', active);
  }

  sync3D(enabled: boolean): void {
    this.mode3DBtn.classList.toggle('active', enabled);
    const label = this.mode3DBtn.querySelector('#btn-toggle-3d-label');
    if (label) label.textContent = enabled ? '3D' : '2D';
  }
}

export function showInfoModal(): void {
  const existing = document.getElementById('info-modal-backdrop');
  if (existing) {
    existing.remove();
    return;
  }

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.id = 'info-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'info-modal-title');

  backdrop.innerHTML = `
    <div class="modal-card">
      <div class="inspector-header">
        <h2 id="info-modal-title">Alps Mountaineering Map Viewer</h2>
        <button type="button" class="icon-close-btn" id="info-modal-close" aria-label="Close modal">&times;</button>
      </div>
      <div class="safety-callout">
        <strong>Safety Notice:</strong> This web app is an informational planning aid only. Avalanche risk, snowpack stability, and weather change rapidly in alpine terrain. Always consult official national warning services and evaluate terrain, snowpack, and conditions directly on site.
      </div>

      <h3>Human-Owned Spec Workflow</h3>
      <p>
        Requirements are maintained exclusively by humans in <code>SPEC.md</code> and treated as read-only by AI coding agents.
      </p>
      <div class="spec-badge-list">
        <span class="spec-badge">SPEC-001 Map 2D/3D</span>
        <span class="spec-badge">SPEC-002 Slope</span>
        <span class="spec-badge">SPEC-003 Snow</span>
        <span class="spec-badge">SPEC-004 Avalanche</span>
        <span class="spec-badge">SPEC-005 Clouds</span>
        <span class="spec-badge">SPEC-006 Wind</span>
        <span class="spec-badge">SPEC-007 Inspect</span>
        <span class="spec-badge">SPEC-008 Tour/GPX</span>
        <span class="spec-badge">SPEC-009 GH Pages</span>
      </div>

      <h3>Open Data Sources &amp; Licenses</h3>
      <ul>
        <li><strong>DEM / 3D Terrain &amp; Slope:</strong> Mapterhorn Terrarium WebP tiles (fallback: AWS Terrain Tiles).</li>
        <li><strong>Basemaps:</strong> OpenTopoMap (© OpenStreetMap contributors), swisstopo 1:25k &amp; SWISSIMAGE (Switzerland), Esri World Imagery.</li>
        <li><strong>Avalanche Bulletins &amp; Polygons:</strong> EAWS / avalanche.report / Euregio (CC BY 4.0), WSL Institute SLF, Météo-France, AINEVA, Lawinenwarndienst Bayern, ARSO. Region geometry © eaws/eaws-regions (CC0-1.0).</li>
        <li><strong>Weather &amp; Geocoding:</strong> Open-Meteo API (non-commercial, hourly 48h forecast).</li>
      </ul>
    </div>
  `;

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });
  backdrop.querySelector('#info-modal-close')!.addEventListener('click', () => backdrop.remove());

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      backdrop.remove();
      document.removeEventListener('keydown', onKeyDown);
    }
  };
  document.addEventListener('keydown', onKeyDown);

  document.body.appendChild(backdrop);
}
