import { addProtocol } from 'maplibre-gl';
import hikingIndex from './hiking-tiles-index.json';
import { SW_DATA_CACHE_NAME } from './offline-store';
import skiIndex from './ski-tiles-index.json';

/**
 * OpenStreetMap data for the Alps, bundled with the app as vector tiles:
 * `ski` holds pistes, lifts and peaks (`scripts/build-ski-map.mjs`),
 * `hiking` holds marked hiking routes (`scripts/build-hiking-map.mjs`).
 */
export type BundledTileset = 'ski' | 'hiking';

export const BUNDLED_MIN_ZOOM = 8;
export const BUNDLED_MAX_ZOOM = 11;

const indexes: Record<BundledTileset, Record<string, Record<string, number[]>>> = {
  ski: skiIndex,
  hiking: hikingIndex,
};

export function hasBundledTile(set: BundledTileset, z: number, x: number, y: number): boolean {
  return indexes[set][z]?.[x]?.includes(y) ?? false;
}

export function bundledTileUrl(set: BundledTileset, z: number, x: number, y: number): string {
  return `${import.meta.env.BASE_URL}${set}/${z}/${x}/${y}.bin`;
}

export async function gunzip(data: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(data, 0, Math.min(2, data.byteLength));
  if (head[0] !== 0x1f || head[1] !== 0x8b) return data;
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

async function loadBundledTile(
  set: BundledTileset,
  z: number,
  x: number,
  y: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  if (!hasBundledTile(set, z, x, y)) return new ArrayBuffer(0);
  const url = bundledTileUrl(set, z, x, y);
  const res = await fetch(url, { signal }).catch(async (err: unknown) => {
    const saved = signal?.aborted || typeof caches === 'undefined' ? undefined : await caches.match(url);
    if (!saved) throw err;
    return saved;
  });
  if (!res.ok) throw new Error(`Tile ${set}/${z}/${x}/${y}: HTTP ${res.status}`);
  const data = await gunzip(await res.arrayBuffer());
  // Some servers answer a missing file with their HTML start page
  if (new Uint8Array(data)[0] === 0x3c) throw new Error(`${set}/${z}/${x}/${y} is not a map tile`);
  return data;
}

let registered = false;

/** Serves `bundled://ski/{z}/{x}/{y}` and `bundled://hiking/{z}/{x}/{y}`. */
export function registerBundledTileProtocol(): void {
  if (registered) return;
  registered = true;
  addProtocol('bundled', async (params, abortController) => {
    const [set, z, x, y] = params.url.slice('bundled://'.length).split('/');
    return {
      data: await loadBundledTile(
        set as BundledTileset,
        Number(z),
        Number(x),
        Number(y),
        abortController.signal
      ),
    };
  });
}

export function bundledTileUrls(
  sets: BundledTileset[],
  tiles: Array<{ z: number; x: number; y: number }>
): string[] {
  return sets.flatMap((set) =>
    tiles
      .filter((t) => hasBundledTile(set, t.z, t.x, t.y))
      .map((t) => bundledTileUrl(set, t.z, t.x, t.y))
  );
}

/** On the web, bundled tiles are files on the server, so offline use needs a copy. Returns its size. */
export async function saveBundledTile(url: string): Promise<number> {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const cache = await caches.open(SW_DATA_CACHE_NAME);
  const size = (await res.clone().arrayBuffer()).byteLength;
  await cache.put(url, res);
  return size;
}
