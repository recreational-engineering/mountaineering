import { lngLatToTilePixel, type DemTile } from '../data/dem';
import { ForecastFiles, type FileIndex } from '../data/forecast-files';
import recordedForecast from './fixtures/forecast-check.json';
import recordedTerrain from './fixtures/terrain.json';

/**
 * The forecast files that the app gets at five places, and the raw model values they were made of.
 * `scripts/build-forecast-files.py` writes both. The deployment replaces the copy in the repository
 * with the forecast that it is about to publish, so a wrong forecast stops it.
 */
export interface RawCell {
  height: number | null;
  temp: number;
  water: number;
  u: number;
  v: number;
  cloud: number;
  low: number;
  mid: number;
  high: number;
  cape: number;
  snowLimit: number | null;
  /** Metres. */
  depth: number;
}

type RawClouds = Array<[least: number, mean: number, most: number]>;

interface ForecastCheck {
  index: FileIndex;
  date: string;
  places: Array<{
    name: string;
    lat: number;
    lng: number;
    checks: Array<{
      hour: number;
      cells: RawCell[];
      /** Low, middle and high cloud (%) of all model cells that the nearest point of the cloud raster averages. */
      clouds: RawClouds;
      /** The same for all raster points around the place. */
      cloudsWide: RawClouds;
    }>;
    /** Hours up to noon, then the nearest four cells of each model, the most important first, with temperature, height, precipitation, snow limit and depth. */
    history: Array<Array<[number, number | null, number, number | null, number]>>;
  }>;
  bulletins: Record<string, unknown[]>;
  files: Record<string, string>;
}

export const forecastCheck = recordedForecast as unknown as ForecastCheck;
export const PLACES = forecastCheck.places;
export type Place = (typeof PLACES)[number];

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
async function pipe(data: Uint8Array, through: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(new Response(data as BodyInit).body!.pipeThrough(through)).arrayBuffer());
}

/** Files far from the five places are not recorded and count as empty. */
export function recordedFiles(): ForecastFiles {
  const empty = pipe(new Uint8Array(2 + 11 * 25 * 32 * 32), new CompressionStream('gzip'));
  return new ForecastFiles(async (path) => {
    const [key] = path.split('?');
    if (key === 'index.json') return new TextEncoder().encode(JSON.stringify(forecastCheck.index)).buffer;
    const file = forecastCheck.files[key];
    return file ? bytesOf(file).buffer : (await empty).buffer;
  });
}

const terrainCache = new Map<string, Promise<DemTile>>();

/** The recorded terrain around a place; everything outside the recorded square is NaN. */
export function terrainAt(name: string) {
  const place = recordedTerrain.places.find((p) => p.name === name)!;
  return (z: number, x: number, y: number): Promise<DemTile> => {
    const crop = place.dem.find((d) => d.z === z);
    if (!crop) return Promise.reject(new Error(`terrain zoom ${z} was not recorded`));
    const key = `${name}/${z}/${x}/${y}`;
    let tile = terrainCache.get(key);
    if (!tile) {
      tile = (async () => {
        const steps = new Int16Array((await pipe(bytesOf(crop.steps), new DecompressionStream('gzip'))).buffer);
        const elevations = new Float32Array(512 * 512).fill(NaN);
        for (let j = 0; j < crop.size; j++) {
          let code = 0;
          for (let i = 0; i < crop.size; i++) {
            code += steps[j * crop.size + i];
            const px = crop.gx + i - x * 512;
            const py = crop.gy + j - y * 512;
            if (px >= 0 && py >= 0 && px < 512 && py < 512) elevations[py * 512 + px] = code * crop.stepM;
          }
        }
        return { z, x, y, size: 512, elevations };
      })();
      terrainCache.set(key, tile);
    }
    return tile;
  };
}

/** Spots on a square around a place, `halfM` metres to each side. */
export function spotsAround(place: { lng: number; lat: number }, halfM: number, perSide = 24): Array<[number, number]> {
  const dLat = halfM / 111_200;
  const dLng = dLat / Math.cos((place.lat * Math.PI) / 180);
  return Array.from({ length: perSide * perSide }, (_, i) => [
    place.lng + dLng * ((2 * (i % perSide)) / (perSide - 1) - 1),
    place.lat + dLat * ((2 * Math.floor(i / perSide)) / (perSide - 1) - 1),
  ]);
}

/** Reads a drawn value at each spot. `read` draws the tile once and gets a pixel of it. */
export async function readSpots(
  spots: Array<[number, number]>,
  z: number,
  size: number,
  draw: (x: number, y: number) => Promise<(px: number, py: number) => number>
): Promise<number[]> {
  const tiles = new Map<string, Promise<(px: number, py: number) => number>>();
  return Promise.all(
    spots.map(async ([lng, lat]) => {
      const { x, y, px, py } = lngLatToTilePixel(lng, lat, z, size);
      const key = `${x}/${y}`;
      if (!tiles.has(key)) tiles.set(key, draw(x, y));
      return (await tiles.get(key)!)(px, py);
    })
  );
}

export const mean = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length;
