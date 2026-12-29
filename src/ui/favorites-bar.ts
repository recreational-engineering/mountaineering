import type { FavoriteLocation } from '../types';

export interface FavoritesBarCallbacks {
  onSelectFavorite: (fav: FavoriteLocation) => void;
}

export class FavoritesBar {
  private readonly container: HTMLElement;
  private readonly callbacks: FavoritesBarCallbacks;
  private activeId = '';

  constructor(container: HTMLElement, callbacks: FavoritesBarCallbacks) {
    this.container = container;
    this.callbacks = callbacks;
  }

  setVisible(visible: boolean): void {
    this.container.classList.toggle('hidden', !visible);
  }

  setActive(id: string): void {
    this.activeId = id;
    for (const btn of this.container.querySelectorAll<HTMLButtonElement>('.fav-chip')) {
      btn.classList.toggle('active', btn.dataset.favId === id);
    }
  }

  render(favorites: FavoriteLocation[]): void {
    this.container.innerHTML = '';
    for (const fav of favorites) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `fav-chip${fav.id === this.activeId ? ' active' : ''}`;
      btn.id = `fav-btn-${fav.id}`;
      btn.dataset.favId = fav.id;
      btn.textContent = fav.name;
      btn.title = fav.elevationM
        ? `${fav.name} (${fav.elevationM} m)`
        : fav.name;
      btn.addEventListener('click', () => {
        this.setActive(fav.id);
        this.callbacks.onSelectFavorite(fav);
      });
      this.container.appendChild(btn);
    }
  }
}
