import { searchUnified } from '../data/geocoder';
import type { AppMode, SavedTour, SearchSuggestion } from '../types';
import { escapeHtml } from '../utils/html';

export interface TopBarCallbacks {
  onSelectMode: (mode: AppMode) => void;
  onToggleSettings: () => void;
  onToggleVideo: () => void;
  onSelectSuggestion: (suggestion: SearchSuggestion) => void;
  getTours: () => SavedTour[];
}

export class TopBar {
  private readonly locBtn: HTMLButtonElement;
  private readonly tourBtn: HTMLButtonElement;
  private readonly settingsBtn: HTMLButtonElement;
  private readonly searchBtn: HTMLButtonElement;
  private readonly videoBtn: HTMLButtonElement;
  private readonly offlinePill: HTMLElement;
  private readonly searchPopover: HTMLElement;
  private readonly searchInput: HTMLInputElement;
  private readonly resultsEl: HTMLUListElement;
  private debounceTimer: number | null = null;
  private reqId = 0;

  constructor(container: HTMLElement, callbacks: TopBarCallbacks) {
    container.innerHTML = `
      <div class="top-brand">
        <svg class="top-brand-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M13 7 9 3 5 7l4 4"/>
          <path d="m17 11 4 4-4 4-4-4"/>
          <path d="m8 12 4 4 6-6-4-4Z"/>
          <path d="m16 8 3-3"/>
          <path d="M9 21a6 6 0 0 0-6-6"/>
        </svg>
        <h1 class="top-brand-title">MOUNTAINEERING</h1>
      </div>

      <nav class="top-tools" aria-label="Primary tools">
        <button type="button" class="top-tool-btn active" id="tool-location-btn" title="Location mode">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/>
            <circle cx="12" cy="10" r="3"/>
          </svg>
          <span>Location</span>
        </button>

        <button type="button" class="top-tool-btn" id="tool-tour-btn" title="Tour mode">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="5" cy="19" r="2.5"/>
            <circle cx="19" cy="5" r="2.5"/>
            <path d="M7.5 18C12 16 11 8 16.5 6"/>
          </svg>
          <span>Tour</span>
        </button>

        <button type="button" class="top-tool-btn" id="tool-settings-btn" title="Settings">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="3"/>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z"/>
          </svg>
          <span>Settings</span>
        </button>

        <button type="button" class="top-tool-btn" id="tool-search-btn" title="Search peaks, huts, cities, and tours">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/>
            <path d="m21 21-4.3-4.3"/>
          </svg>
          <span>Search</span>
        </button>
      </nav>

      <div class="top-spacer"></div>

      <span class="offline-pill hidden" id="top-offline-pill" title="Offline — using downloaded &amp; cached on-device data">Offline</span>

      <button type="button" class="top-tool-btn" id="top-video-btn" title="Record a video of the overlays over time" aria-label="Video" aria-pressed="false">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="2" y="6" width="13" height="12" rx="2"/>
          <path d="m15 11 7-4v10l-7-4"/>
        </svg>
        <span>Video</span>
      </button>

      <div class="glass-card search-popover hidden" id="unified-search-popover">
        <div class="search-input-row">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>
          </svg>
          <input type="text" id="unified-search-input" class="search-input" placeholder="Search peaks, huts, cities, or tours…" autocomplete="off" aria-label="Search locations and tours" />
          <button type="button" class="icon-btn" id="unified-search-close" aria-label="Close search">&times;</button>
        </div>
        <ul class="search-results" id="unified-search-results" role="listbox"></ul>
      </div>
    `;

    this.locBtn = container.querySelector<HTMLButtonElement>('#tool-location-btn')!;
    this.tourBtn = container.querySelector<HTMLButtonElement>('#tool-tour-btn')!;
    this.settingsBtn = container.querySelector<HTMLButtonElement>('#tool-settings-btn')!;
    this.searchBtn = container.querySelector<HTMLButtonElement>('#tool-search-btn')!;
    this.videoBtn = container.querySelector<HTMLButtonElement>('#top-video-btn')!;
    this.offlinePill = container.querySelector<HTMLElement>('#top-offline-pill')!;
    this.searchPopover = container.querySelector<HTMLElement>('#unified-search-popover')!;
    this.searchInput = container.querySelector<HTMLInputElement>('#unified-search-input')!;
    this.resultsEl = container.querySelector<HTMLUListElement>('#unified-search-results')!;

    this.locBtn.addEventListener('click', () => {
      this.closeSearch();
      callbacks.onSelectMode('location');
    });
    this.tourBtn.addEventListener('click', () => {
      this.closeSearch();
      callbacks.onSelectMode('tour');
    });
    this.settingsBtn.addEventListener('click', () => {
      this.closeSearch();
      callbacks.onToggleSettings();
    });
    this.videoBtn.addEventListener('click', () => {
      this.closeSearch();
      callbacks.onToggleVideo();
    });
    this.searchBtn.addEventListener('click', () => {
      const opening = this.searchPopover.classList.contains('hidden');
      this.searchPopover.classList.toggle('hidden', !opening);
      this.searchBtn.classList.toggle('active', opening);
      if (opening) {
        this.searchInput.focus();
        void this.runSearch(this.searchInput.value, callbacks);
      }
    });

    container.querySelector<HTMLButtonElement>('#unified-search-close')!.addEventListener('click', () => {
      this.closeSearch();
    });

    this.searchInput.addEventListener('input', () => {
      if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
      this.debounceTimer = window.setTimeout(() => {
        void this.runSearch(this.searchInput.value, callbacks);
      }, 180);
    });

    document.addEventListener('click', (e) => {
      if (!container.contains(e.target as Node)) {
        this.closeSearch();
      }
    });
  }

  private closeSearch(): void {
    this.searchPopover.classList.add('hidden');
    this.searchBtn.classList.remove('active');
  }

  syncMode(mode: AppMode, settingsOpen: boolean): void {
    this.locBtn.classList.toggle('active', mode === 'location' && !settingsOpen);
    this.tourBtn.classList.toggle('active', mode === 'tour' && !settingsOpen);
    this.settingsBtn.classList.toggle('active', settingsOpen);
  }

  syncVideo(active: boolean): void {
    this.videoBtn.classList.toggle('active', active);
    this.videoBtn.setAttribute('aria-pressed', String(active));
  }

  syncConnectivity(online: boolean): void {
    this.offlinePill.classList.toggle('hidden', online);
  }

  private async runSearch(query: string, callbacks: TopBarCallbacks): Promise<void> {
    const id = ++this.reqId;
    const trimmed = query.trim();
    if (!trimmed) {
      // Show quick tour + landmark suggestions when empty
      const quick = await searchUnified('a', callbacks.getTours());
      if (id !== this.reqId) return;
      this.renderResults(quick.slice(0, 6), callbacks);
      return;
    }

    try {
      const suggestions = await searchUnified(trimmed, callbacks.getTours());
      if (id !== this.reqId) return;
      this.renderResults(suggestions, callbacks);
    } catch {
      if (id !== this.reqId) return;
      this.resultsEl.innerHTML = `<li style="padding:7px 8px;color:var(--ink-muted);font-size:11.5px">Search unavailable offline</li>`;
    }
  }

  private renderResults(suggestions: SearchSuggestion[], callbacks: TopBarCallbacks): void {
    if (suggestions.length === 0) {
      this.resultsEl.innerHTML = `<li style="padding:7px 8px;color:var(--ink-muted);font-size:11.5px">No matching locations or tours</li>`;
      return;
    }

    this.resultsEl.innerHTML = '';
    for (const s of suggestions) {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'search-result-btn';

      const eleStr = s.elevationM ? `${Math.round(s.elevationM)} m` : '';
      btn.innerHTML = `
        <div style="min-width:0;flex:1">
          <div style="font-weight:600;font-size:12px;color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(s.name)}</div>
          <div style="font-size:10.5px;color:var(--ink-muted)">${escapeHtml(s.subtitle)}${eleStr ? ` · ${escapeHtml(eleStr)}` : ''}</div>
        </div>
        <span class="search-kind-badge ${escapeHtml(s.kind)}">${escapeHtml(s.kind)}</span>
      `;
      btn.addEventListener('click', () => {
        this.searchInput.value = s.name;
        this.closeSearch();
        callbacks.onSelectSuggestion(s);
      });
      li.appendChild(btn);
      this.resultsEl.appendChild(li);
    }
  }
}
