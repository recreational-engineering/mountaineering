import { addProtocol } from 'maplibre-gl';
import { slopeAngleToRgba } from '../config/scales';
import { DemTileCache, metersPerPixelAtLat, tileYToLat } from './dem';

const PROTOCOL_NAME = 'slope';
let registered = false;

function encodePng(rgba: Uint8ClampedArray<ArrayBuffer>, size: number): Promise<ArrayBuffer> {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('OffscreenCanvas 2D context unavailable');
    ctx.putImageData(new ImageData(rgba, size, size), 0, 0);
    return canvas.convertToBlob({ type: 'image/png' }).then((b) => b.arrayBuffer());
  }

  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error('Canvas 2D context unavailable'));
      return;
    }
    ctx.putImageData(new ImageData(rgba, size, size), 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('Failed to encode slope tile PNG'));
        return;
      }
      blob.arrayBuffer().then(resolve, reject);
    }, 'image/png');
  });
}

function renderSlopeRgba(
  elevations: Float32Array,
  size: number,
  mpp: number
): Uint8ClampedArray<ArrayBuffer> {
  const out = new Uint8ClampedArray(size * size * 4);
  const denom = 8 * mpp;
  const radToDeg = 180 / Math.PI;

  for (let y = 0; y < size; y++) {
    const yUp = y > 0 ? y - 1 : 0;
    const yDown = y < size - 1 ? y + 1 : size - 1;
    const rowUp = yUp * size;
    const rowMid = y * size;
    const rowDown = yDown * size;

    for (let x = 0; x < size; x++) {
      const xLeft = x > 0 ? x - 1 : 0;
      const xRight = x < size - 1 ? x + 1 : size - 1;

      const a = elevations[rowUp + xLeft];
      const b = elevations[rowUp + x];
      const c = elevations[rowUp + xRight];
      const d = elevations[rowMid + xLeft];
      const f = elevations[rowMid + xRight];
      const g = elevations[rowDown + xLeft];
      const h = elevations[rowDown + x];
      const i = elevations[rowDown + xRight];

      const dzdx = (c + 2 * f + i - (a + 2 * d + g)) / denom;
      const dzdy = (g + 2 * h + i - (a + 2 * b + c)) / denom;
      const slopeDeg = Math.atan(Math.sqrt(dzdx * dzdx + dzdy * dzdy)) * radToDeg;

      if (slopeDeg >= 30) {
        const [r, gr, bl, al] = slopeAngleToRgba(slopeDeg);
        const p = (rowMid + x) * 4;
        out[p] = r;
        out[p + 1] = gr;
        out[p + 2] = bl;
        out[p + 3] = al;
      }
    }
  }

  return out;
}

export function registerSlopeProtocol(demCache: DemTileCache): void {
  if (registered) return;
  registered = true;

  addProtocol(PROTOCOL_NAME, async (params, abortController) => {
    const match = params.url.match(/^slope:\/\/(\d+)\/(\d+)\/(\d+)/);
    if (!match) {
      throw new Error(`Invalid slope tile URL: ${params.url}`);
    }

    const z = Number(match[1]);
    const x = Number(match[2]);
    const y = Number(match[3]);

    const tile = await demCache.getTile(z, x, y, abortController.signal);
    const centerLat = tileYToLat(y + 0.5, z);
    const mpp = metersPerPixelAtLat(centerLat, z, tile.size);
    const rgba = renderSlopeRgba(tile.elevations, tile.size, mpp);
    const data = await encodePng(rgba, tile.size);
    return { data };
  });
}
