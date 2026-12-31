import { SnowMap, type SnowMapIndex } from '../data/snow-map';
import raw from './fixtures/snow-check.json';

/** Untouched values of one satellite image at the spots of `spotsAround(place, 400)`. */
export interface RawImage {
  /** Days since 1970. */
  day: number;
  /** ESA's own class of each spot. */
  scl: number[];
  green: number[];
  swir: number[];
}

/**
 * Written by `scripts/build-snow-map.py`. The deployment replaces the copy in the repository with
 * the one of the snow map that it is about to publish.
 */
export const snowCheck = raw as {
  places: Array<{ name: string; lng: number; lat: number; images: RawImage[] }>;
  tiles: Record<string, string>;
};

/** The snow map with the recorded tiles, which are cut out around the places. */
export function recordedSnowMap(): SnowMap {
  const tiles: SnowMapIndex['tiles'] = {};
  for (const key of Object.keys(snowCheck.tiles)) {
    const [z, x, y] = key.split('/');
    ((tiles[z] ??= {})[x] ??= []).push(Number(y));
  }
  const index: SnowMapIndex = { v: 1, createdAt: '', newest: '', tiles };
  return new SnowMap(async (path) =>
    path === 'index.json'
      ? (new TextEncoder().encode(JSON.stringify(index)).buffer as ArrayBuffer)
      : Uint8Array.from(atob(snowCheck.tiles[path.replace('.bin', '')]), (c) => c.charCodeAt(0)).buffer
  );
}
