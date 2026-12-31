import { addProtocol } from 'maplibre-gl';
import { BARE_GROUND_RGBA, SEEN_SNOW_RGBA, type Rgba } from '../config/scales';
import { EMPTY_TILE_RESPONSE, rgbaToMapLibreTile } from '../utils/tile-image';
import { gunzip, saveBundledTile } from './bundled-tiles';
import { lngLatToTilePixel } from './dem';

/**
 * Snow cover seen by the Sentinel-2 satellites: at every spot the newest image without clouds,
 * prepared by `scripts/build-snow-map.py` for each publication of the app.
 */
export const SNOW_MAP_MIN_ZOOM = 6;
export const SNOW_MAP_MAX_ZOOM = 11;
export const SNOW_TILE_SIZE = 512;

export interface SnowMapIndex {
  v: number;
  createdAt: string;
  /** Day of the newest image, such as "2026-12-28". */
  newest: string;
  /** Tile rows by zoom and column. */
  tiles: Record<string, Record<string, number[]>>;
}

export interface SeenSnow {
  hasSnow: boolean;
  /** Day of the image. */
  date: string;
}

/** Days since 1970 of the images in the tile, and one byte for each pixel. */
export interface SnowTile {
  days: number[];
  pixels: Uint8Array;
}

export function decodeSnowTile(data: Uint8Array): SnowTile {
  const count = data[0];
  const pixels = data.subarray(1 + count * 2);
  if (pixels.length !== SNOW_TILE_SIZE ** 2) throw new Error('Not a snow tile');
  return { days: Array.from({ length: count }, (_, i) => data[1 + i * 2] + data[2 + i * 2] * 256), pixels };
}

/** Null where no image shows the ground. */
export function seenSnowAt({ days, pixels }: SnowTile, px: number, py: number): SeenSnow | null {
  const code = pixels[py * SNOW_TILE_SIZE + px];
  if (code === 0) return null;
  const date = new Date(days[(code - 1) >> 1] * 86_400_000).toISOString().slice(0, 10);
  return { hasSnow: code % 2 === 0, date };
}

export function drawSnowTile({ pixels }: SnowTile): Uint8ClampedArray<ArrayBuffer> {
  const words = new Uint32Array(pixels.length);
  const word = (color: Rgba) => new Uint32Array(Uint8ClampedArray.from(color).buffer)[0];
  const [bare, snow] = [word(BARE_GROUND_RGBA), word(SEEN_SNOW_RGBA)];
  for (let i = 0; i < pixels.length; i++) if (pixels[i] > 0) words[i] = pixels[i] % 2 === 0 ? snow : bare;
  return new Uint8ClampedArray(words.buffer);
}

type FetchFile = (path: string, signal?: AbortSignal) => Promise<ArrayBuffer>;
const urlOf = (path: string) => `${import.meta.env.BASE_URL}snow/${path}`;

/** The service worker keeps what was fetched, and a downloaded area keeps its tiles. */
const fetchFromSite: FetchFile = async (path, signal) => {
  const res = await fetch(urlOf(path), { signal });
  if (!res.ok) throw new Error(`Snow map ${path}: HTTP ${res.status}`);
  return res.arrayBuffer();
};

export class SnowMap {
  private index: Promise<SnowMapIndex> | null = null;

  constructor(private readonly fetchFile: FetchFile = fetchFromSite) {}

  /** Asks again after a failure. */
  loadIndex(): Promise<SnowMapIndex> {
    this.index ??= this.fetchFile('index.json')
      .then((data) => {
        const index = JSON.parse(new TextDecoder().decode(data)) as SnowMapIndex;
        if (index.v !== 1) throw new Error(`Snow map version ${index.v}`);
        return index;
      })
      .catch((err: unknown) => {
        this.index = null;
        throw err;
      });
    return this.index;
  }

  /** Null for a tile without any image. */
  async loadTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<SnowTile | null> {
    const { tiles } = await this.loadIndex();
    if (!tiles[z]?.[x]?.includes(y)) return null;
    const data = await gunzip(await this.fetchFile(`${z}/${x}/${y}.bin`, signal));
    return decodeSnowTile(new Uint8Array(data));
  }

  /** What the newest clear image shows at a place, in the finest detail. */
  async at(lng: number, lat: number): Promise<SeenSnow | null> {
    const { x, y, px, py } = lngLatToTilePixel(lng, lat, SNOW_MAP_MAX_ZOOM, SNOW_TILE_SIZE);
    const tile = await this.loadTile(SNOW_MAP_MAX_ZOOM, x, y);
    return tile && seenSnowAt(tile, px, py);
  }

  /** Downloads that an area needs for use without internet. None when there is no snow map. */
  async downloads(tilesOfArea: Array<{ z: number; x: number; y: number }>): Promise<Array<() => Promise<number>>> {
    const index = await this.loadIndex().catch(() => null);
    if (!index) return [];
    const files = tilesOfArea.filter(({ z, x, y }) => index.tiles[z]?.[x]?.includes(y)).map(({ z, x, y }) => `${z}/${x}/${y}.bin`);
    return ['index.json', ...files].map((path) => () => saveBundledTile(urlOf(path)));
  }

  /** Serves `snowmap://{z}/{x}/{y}`. */
  registerProtocol(): void {
    addProtocol('snowmap', async ({ url }, { signal }) => {
      const [z, x, y] = url.slice('snowmap://'.length).split('/').map(Number);
      const tile = await this.loadTile(z, x, y, signal);
      return tile ? rgbaToMapLibreTile(drawSnowTile(tile), SNOW_TILE_SIZE, SNOW_TILE_SIZE, signal) : EMPTY_TILE_RESPONSE();
    });
  }
}

export const snowMap = new SnowMap();
