import { formatDrive } from '../tour/drive-time';
import type { HutPhoto, PhotoPlace } from '../tour/hut-photos';
import type { HutSuggestion } from '../tour/similar-huts';
import { escapeHtml, sanitizeHttpUrl } from '../utils/html';

export interface ShownSuggestion extends HutSuggestion {
  driveMinutes: number | null;
}

/** What the sheet shows: still searching, a reason why there is nothing, or the huts. */
export type SimilarHuts = 'searching' | { problem: string } | { huts: ShownSuggestion[] };

/** Where a suggestion is on its way into the list, by its place in the suggestions. */
export type AddState = 'adding' | { tourId: string };

const bar = (share: number, color: string) =>
  `<span class="tl-track"><span style="width:${(Math.min(1, Math.max(0, share)) * 100).toFixed(1)}%;background:${color}"></span></span>`;

const mini = (label: string, value: string, share: number, color: string) =>
  `<div class="tl-mini"><span>${label}</span><b>${value}</b>${bar(share, color)}</div>`;

/** With its source, because there is no opened card to name it. */
function photoMarkup(name: string, photo: HutPhoto | null): string {
  const url = sanitizeHttpUrl(photo?.url);
  if (!photo || !url) return '<div class="tl-similar-photo"></div>';
  const page = sanitizeHttpUrl(photo.page);
  const credit = escapeHtml(photo.credit);
  return `<div class="tl-similar-photo">
      <img class="tl-photo" src="${escapeHtml(url)}" alt="" data-photo-of="${escapeHtml(name)}" loading="lazy" decoding="async" draggable="false" />
      ${page ? `<a class="tl-photo-credit" href="${escapeHtml(page)}" target="_blank" rel="noopener noreferrer">${credit}</a>` : `<span class="tl-photo-credit">${credit}</span>`}
    </div>`;
}

function hutMarkup(
  { hut, match, driveMinutes }: ShownSuggestion,
  index: number,
  state: AddState | undefined,
  photo: HutPhoto | null
): string {
  const name = escapeHtml(hut.name);
  const facts = [
    `${hut.ele} m`,
    hut.region,
    hut.lakeM !== undefined && hut.lakeM <= 500 && 'Lake',
    hut.ferrata && 'Via Ferrata',
    hut.glacier && 'Glacier Crossing',
  ].filter(Boolean);
  const website = sanitizeHttpUrl(hut.website);
  const button =
    typeof state === 'object'
      ? `<button type="button" class="tl-btn" data-act="open-added" data-index="${index}" aria-label="Open ${name}">Open</button>`
      : `<button type="button" class="tl-btn" data-act="add-similar" data-index="${index}" aria-label="Add ${name}" ${state ? 'disabled' : ''}>${state ? 'Adding…' : 'Add'}</button>`;
  return `<article class="tl-similar">
    ${photoMarkup(hut.name, photo)}
    <div class="tl-similar-head">
      <div><h3>${website ? `<a href="${escapeHtml(website)}" target="_blank" rel="noopener noreferrer">${name}</a>` : name}</h3>
        <p>${escapeHtml(facts.join(' · '))}</p></div>
      ${button}
    </div>
    <div class="tl-score"><span>Match</span>${bar(match / 100, 'var(--accent)')}<b>${match}</b></div>
    <div class="tl-score"><span>View</span>${bar(hut.view / 100, 'var(--tl-green)')}<b>${hut.view}</b></div>
    <div class="tl-score"><span>Exposed</span>${bar(hut.free / 100, 'var(--tl-blue)')}<b>${hut.free}</b></div>
    <div class="tl-minis">
      ${mini('Climb', `${hut.climbM} m`, hut.climbM! / 2500, 'var(--tl-red)')}
      ${mini('Distance', `${hut.distanceKm} km`, hut.distanceKm! / 20, 'var(--tl-orange)')}
      ${driveMinutes === null ? mini('Drive', '–', 0, '') : mini('Drive', formatDrive(driveMinutes), driveMinutes / 300, 'var(--tl-yellow)')}
    </div>
  </article>`;
}

export function similarMarkup(similar: SimilarHuts, states: ReadonlyMap<number, AddState>, photoOf: (hut: PhotoPlace) => HutPhoto | null): string {
  if (similar === 'searching') return '<p class="tl-similar-note" role="status">Searching…</p>';
  if ('problem' in similar) return `<p class="tl-similar-note" role="status">${escapeHtml(similar.problem)}</p>`;
  return similar.huts.map((hut, i) => hutMarkup(hut, i, states.get(i), photoOf(hut.hut))).join('');
}
