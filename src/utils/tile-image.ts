export type MapLibreTileData = ImageBitmap | ArrayBuffer;

interface CanvasPoolEntry {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  queue: Promise<unknown>;
}

const canvasPool = new Map<string, CanvasPoolEntry>();

function getPooledCanvas(width: number, height: number): CanvasPoolEntry {
  const key = `${width}x${height}`;
  let entry = canvasPool.get(key);
  if (!entry) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('2D canvas context unavailable');
    }
    entry = { canvas, ctx, queue: Promise.resolve() };
    canvasPool.set(key, entry);
  }
  return entry;
}

/**
 * MapLibre GL v6 treats a 0-byte ArrayBuffer as a 1×1 transparent tile,
 * avoiding 256 KB VRAM allocation per empty tile on iOS Safari.
 */
export function EMPTY_TILE_RESPONSE(): { data: ArrayBuffer } {
  return { data: new ArrayBuffer(0) };
}

/**
 * Converts raw RGBA pixels into a MapLibre tile response using a single reused
 * canvas per tile size (preventing iOS Safari canvas backing-store exhaustion).
 * Prefers ImageBitmap (zero PNG encode/decode) with PNG ArrayBuffer fallback.
 */
export function rgbaToMapLibreTile(
  rgba: Uint8ClampedArray<ArrayBuffer>,
  width: number,
  height: number
): Promise<{ data: MapLibreTileData }> {
  const entry = getPooledCanvas(width, height);

  const task = entry.queue.then(async (): Promise<{ data: MapLibreTileData }> => {
    entry.ctx.putImageData(new ImageData(rgba, width, height), 0, 0);

    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(entry.canvas);
        return { data: bitmap };
      } catch {
        // Fall through to PNG ArrayBuffer fallback
      }
    }

    const blob = await new Promise<Blob>((resolve, reject) => {
      entry.canvas.toBlob((b) => {
        if (b) resolve(b);
        else reject(new Error('Canvas toBlob failed'));
      }, 'image/png');
    });
    return { data: await blob.arrayBuffer() };
  });

  // Keep queue alive even if one tile rejects
  entry.queue = task.catch(() => {});
  return task;
}

/**
 * Decodes a fetched image Blob without Display P3 color-space conversion or
 * alpha premultiplication (critical for exact Terrarium RGB DEM elevations on iPhone).
 * Falls back to plain createImageBitmap and then HTMLImageElement for older Safari.
 */
export async function decodeBlobToImageSource(
  blob: Blob
): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob, {
        colorSpaceConversion: 'none',
        premultiplyAlpha: 'none',
      });
    } catch {
      try {
        return await createImageBitmap(blob);
      } catch {
        // Fall through to HTMLImageElement
      }
    }
  }

  return new Promise<HTMLImageElement>((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode image blob'));
    };
    img.src = url;
  });
}
