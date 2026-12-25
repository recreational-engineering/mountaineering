import { MASSIF_PRESETS } from '../config/alps';
import { searchAlpinePlaces } from '../data/geocoder';
import type { GeocodeResult, MassifPreset } from '../types';

export interface SearchBarCallbacks {
  onSelectPlace: (result: GeocodeResult) => void;
  onSelectPreset: (preset: MassifPreset) => void;
}

export class SearchBar {
  private readonly input: HTMLInputElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly resultsEl: HTMLUListElement;
  private readonly presetBtns = new Map<string, HTMLButtonElement>();
  private debounceTimer: number | null = null;
  private reqId = 0;

  constructor(container: HTMLElement, callbacks: SearchBarCallbacks) {
    const row = document.createElement('div');
    row.className = 'brand-search-row';
    row.innerHTML = `
      <div class="glass-pill brand-badge">
        <svg class="brand-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="m3 20 7-13 4 7 2-3 5 9Z"/>
          <path d="m8.2 10.5 1.8 1.5 2-1.8"/>
        </svg>
        <h1 class="brand-title">Alps Topo</h1>
      </div>

      <div class="search-wrapper">
        <div class="glass-pill search-box">
          <svg class="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/>
            <path d="m21 21-4.3-4.3"/>
          </svg>
          <input type="text" id="place-search-input" class="search-input" placeholder="Search peak, hut, valley…" autocomplete="off" aria-label="Search Alpine peak or place" />
          <button type="button" id="place-search-clear" class="search-clear hidden" aria-label="Clear search">&times;</button>
        </div>
        <ul class="glass-panel search-results hidden" id="place-search-results" role="listbox"></ul>
      </div>
    `;

    const presetStrip = document.createElement('div');
    presetStrip.className = 'preset-strip';
    presetStrip.setAttribute('aria-label', 'Alpine massif quick jumps');

    for (const preset of MASSIF_PRESETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'preset-chip';
      btn.id = `preset-${preset.id}`;
      btn.textContent = preset.label;
      btn.title = preset.elevationM
        ? `${preset.label} (${preset.elevationM} m, ${preset.country})`
        : `${preset.label} (${preset.country})`;
      btn.addEventListener('click', () => {
        this.setActivePreset(preset.id);
        callbacks.onSelectPreset(preset);
      });
      this.presetBtns.set(preset.id, btn);
      presetStrip.appendChild(btn);
    }

    container.appendChild(row);
    container.appendChild(presetStrip);

    this.input = row.querySelector<HTMLInputElement>('#place-search-input')!;
    this.clearBtn = row.querySelector<HTMLButtonElement>('#place-search-clear')!;
    this.resultsEl = row.querySelector<HTMLUListElement>('#place-search-results')!;

    this.input.addEventListener('input', () => {
      const q = this.input.value;
      this.clearBtn.classList.toggle('hidden', q.length === 0);
      if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);

      if (q.trim().length < 2) {
        this.hideResults();
        return;
      }

      this.debounceTimer = window.setTimeout(() => this.runSearch(q, callbacks), 280);
    });

    this.clearBtn.addEventListener('click', () => {
      this.input.value = '';
      this.clearBtn.classList.add('hidden');
      this.hideResults();
      this.input.focus();
    });

    document.addEventListener('click', (e) => {
      if (!row.contains(e.target as Node)) {
        this.hideResults();
      }
    });

    this.setActivePreset('matterhorn');
  }

  private setActivePreset(id: string): void {
    for (const [k, btn] of this.presetBtns.entries()) {
      btn.classList.toggle('active', k === id);
    }
  }

  private hideResults(): void {
    this.resultsEl.classList.add('hidden');
    this.resultsEl.innerHTML = '';
  }

  private async runSearch(query: string, callbacks: SearchBarCallbacks): Promise<void> {
    const id = ++this.reqId;
    try {
      const results = await searchAlpinePlaces(query);
      if (id !== this.reqId) return;

      if (results.length === 0) {
        this.resultsEl.innerHTML = `<li style="padding:8px 10px;color:var(--ink-muted);font-size:12px">No Alpine matches for "${query}"</li>`;
        this.resultsEl.classList.remove('hidden');
        return;
      }

      this.resultsEl.innerHTML = '';
      for (const r of results) {
        const li = document.createElement('li');
        li.setAttribute('role', 'option');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'search-result-btn';
        const subParts = [r.admin1, r.countryCode].filter(Boolean).join(', ');
        btn.innerHTML = `
          <div>
            <div class="search-result-main">${r.name}</div>
            <div class="search-result-sub">${subParts || 'Alps'}</div>
          </div>
          ${r.elevation ? `<span class="search-result-ele">${Math.round(r.elevation)} m</span>` : ''}
        `;
        btn.addEventListener('click', () => {
          this.input.value = r.name;
          this.hideResults();
          this.setActivePreset('');
          callbacks.onSelectPlace(r);
        });
        li.appendChild(btn);
        this.resultsEl.appendChild(li);
      }
      this.resultsEl.classList.remove('hidden');
    } catch {
      if (id !== this.reqId) return;
      this.resultsEl.innerHTML = `<li style="padding:8px 10px;color:var(--danger);font-size:12px">Geocoding lookup failed</li>`;
      this.resultsEl.classList.remove('hidden');
    }
  }
}
