import type { CatalogTour } from './catalog';
import { checkTour, decodeTour, describeTour, encodeTour, fitTour, issueBlock } from './tour-code';

/**
 * Tours that people saved from the app. They go through a GitHub issue, which
 * .github/workflows/save-tour.yml writes to `tours.json` on the branch `tour-data`.
 */

const REPO = 'recreational-engineering/mountaineering';
const TOURS_URL = `https://raw.githubusercontent.com/${REPO}/tour-data/tours.json`;
const APP_URL = 'https://recreational-engineering.github.io/mountaineering/';

/** Both as a list of tour codes, which take a fraction of the space. */
const SHARED_KEY = 'mt_shared_tours_v1';
const PENDING_KEY = 'mt_pending_tours_v1';

/** GitHub refuses addresses above about 8000 characters. */
const MAX_URL = 7500;

function buildIssueUrl(tour: CatalogTour): string {
  const body = [
    ...describeTour(tour),
    '',
    ...(tour.hut ? ['Photo (optional): drop your own picture below this line.', ''] : []),
    '',
    issueBlock(encodeTour(tour)),
  ].join('\n');
  const title = `${tour.hut ? 'Hut' : 'Tour'}: ${tour.name}`;
  return `https://github.com/${REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}

/** The tour as it will be saved. Without a sign-in GitHub encodes the address once more, which has to fit too. */
function toSaved(tour: CatalogTour): CatalogTour {
  return fitTour(tour, (candidate) => encodeURIComponent(buildIssueUrl(candidate)).length <= MAX_URL);
}

/** A new GitHub issue, filled in. Throws a readable reason when the tour cannot be saved. */
export function issueUrl(tour: CatalogTour): string {
  return buildIssueUrl(toSaved(tour));
}

// === Link for people without GitHub ===

/** Opens the app with this tour, so that somebody else can save it. Throws like `issueUrl`. */
export function proposalLink(tour: CatalogTour): string {
  return `${APP_URL}#tour=${encodeTour(toSaved(tour))}`;
}

export function tourFromLink(hash: string): CatalogTour | null {
  try {
    const code = new URLSearchParams(hash.replace(/^#/, '')).get('tour');
    return code ? decodeTour(code) : null;
  } catch {
    return null;
  }
}

// === Storage ===

function readStored(key: string): CatalogTour[] {
  try {
    const codes: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(codes) ? readEach(codes, (code) => decodeTour(String(code))) : [];
  } catch {
    return [];
  }
}

/** False when the browser has no room or does not allow it. */
function writeStored(key: string, tours: CatalogTour[]): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(tours.map(encodeTour)));
    return true;
  } catch {
    return false;
  }
}

/** Leaves out what cannot be read. A later entry replaces an earlier one with the same id. */
function readEach(entries: unknown[], read: (entry: unknown) => CatalogTour): CatalogTour[] {
  const tours = new Map<string, CatalogTour>();
  for (const entry of entries) {
    try {
      const tour = read(entry);
      tours.set(tour.id, tour);
    } catch {
      // The others are still good
    }
  }
  return [...tours.values()];
}

// === Not yet in the shared list ===

export function pendingTours(): CatalogTour[] {
  return readStored(PENDING_KEY);
}

/** Whether it was stored. Throws like `issueUrl`. */
export function addPending(tour: CatalogTour): boolean {
  const saved = toSaved(tour);
  return writeStored(PENDING_KEY, [...pendingTours().filter((t) => t.id !== saved.id), saved]);
}

export function removePending(id: string): void {
  writeStored(PENDING_KEY, pendingTours().filter((t) => t.id !== id));
}

/** Everything but the photo, which may be added on GitHub. */
function contentOf(tour: CatalogTour): string {
  const { photo: _photo, photoCredit: _credit, ...hut } = tour.hut ?? {};
  return JSON.stringify({ ...tour, hut });
}

function dropArrived(shared: CatalogTour[]): void {
  const arrived = new Set(shared.map(contentOf));
  const pending = pendingTours();
  const waiting = pending.filter((t) => !arrived.has(contentOf(t)));
  if (waiting.length < pending.length) writeStored(PENDING_KEY, waiting);
}

// === Shared list ===

/** What everybody saved. Without internet the last copy. */
export async function loadSharedTours(fetcher: typeof fetch = fetch): Promise<CatalogTour[]> {
  try {
    const response = await fetcher(TOURS_URL, { signal: AbortSignal.timeout(15_000) });
    // Nobody saved anything yet
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const file = (await response.json()) as { tours?: unknown } | null;
    if (!Array.isArray(file?.tours)) throw new Error('No list of tours');
    const tours = readEach(file.tours, (entry) => checkTour(entry));
    writeStored(SHARED_KEY, tours);
    dropArrived(tours);
    return tours;
  } catch {
    return readStored(SHARED_KEY);
  }
}
