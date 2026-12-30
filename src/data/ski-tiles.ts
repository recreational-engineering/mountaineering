import { addProtocol } from 'maplibre-gl';
import tileIndex from './ski-tiles-index.json';

/**
 * Pistes, lifts and peaks of the Alps from OpenStreetMap, bundled with the app as vector tiles.
 * Rebuild them with `scripts/build-ski-map.mjs`.
 */
export const SKI_TILES_MIN_ZOOM = 8;
export const SKI_TILES_MAX_ZOOM = 11;

const index = tileIndex as Record<string, Record<string, number[]>>;

export function hasSkiTile(z: number, x: number, y: number): boolean {
  return index[z]?.[x]?.includes(y) ?? false;
}

export function skiTileUrl(z: number, x: number, y: number): string {
  return `${import.meta.env.BASE_URL}ski/${z}/${x}/${y}.bin`;
}

async function gunzip(data: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(data, 0, Math.min(2, data.byteLength));
  if (head[0] !== 0x1f || head[1] !== 0x8b) return data;
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

export async function loadSkiTile(
  z: number,
  x: number,
  y: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  if (!hasSkiTile(z, x, y)) return new ArrayBuffer(0);
  const res = await fetch(skiTileUrl(z, x, y), { signal });
  if (!res.ok) throw new Error(`Ski tile ${z}/${x}/${y}: HTTP ${res.status}`);
  const data = await gunzip(await res.arrayBuffer());
  // Some servers answer a missing file with their HTML start page
  if (new Uint8Array(data)[0] === 0x3c) throw new Error(`Ski tile ${z}/${x}/${y} is not a map tile`);
  return data;
}

let registered = false;

export function registerSkiTileProtocol(): void {
  if (registered) return;
  registered = true;
  addProtocol('ski', async (params, abortController) => {
    const [z, x, y] = params.url.slice('ski://'.length).split('/').map(Number);
    return { data: await loadSkiTile(z, x, y, abortController.signal) };
  });
}

/** On the web, fetching a bundled tile once lets the service worker keep it for offline use. */
export async function prefetchSkiTiles(tiles: Array<{ z: number; x: number; y: number }>): Promise<void> {
  await Promise.allSettled(
    tiles.filter((t) => hasSkiTile(t.z, t.x, t.y)).map((t) => 
      fetch(skiTileUrl(t.z, t.x, t.y), { signal: AbortSignal.timeout(8000) })
    )
  );
}
