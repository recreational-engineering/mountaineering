import { addProtocol } from 'maplibre-gl';
import type { ContourWorkerRequest, ContourWorkerResponse } from '../workers/contour-worker';

export const CONTOUR_MIN_ZOOM = 11;
export const CONTOUR_MAX_ZOOM = 14;

/** Line spacing in metres per zoom: [thin line, thick line with its height written on it]. */
export function contourLevels(z: number): [number, number] {
  if (z <= 11) return [100, 500];
  if (z === 12) return [50, 200];
  return [20, 100];
}

let worker: Worker | null = null;
let nextId = 1;
let online = true;
const pending = new Map<number, (res: ContourWorkerResponse) => void>();

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('../workers/contour-worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<ContourWorkerResponse>) => {
      pending.get(event.data.id)?.(event.data);
      pending.delete(event.data.id);
    };
    // A worker that fails to load would otherwise leave the map waiting for its tiles forever
    worker.onerror = () => {
      worker?.terminate();
      worker = null;
      for (const [id, done] of pending) done({ id, error: 'Contour worker failed' });
      pending.clear();
    };
    worker.postMessage({ type: 'setOnlineStatus', online } satisfies ContourWorkerRequest);
  }
  return worker;
}

export function setContourOnlineStatus(isOnline: boolean): void {
  online = isOnline;
  worker?.postMessage({ type: 'setOnlineStatus', online } satisfies ContourWorkerRequest);
}

function renderContours(z: number, x: number, y: number, signal: AbortSignal): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const post = (msg: ContourWorkerRequest) => getWorker().postMessage(msg);
    pending.set(id, (res) => {
      if (res.data) resolve(res.data);
      else reject(new Error(res.error));
    });
    signal.addEventListener(
      'abort',
      () => {
        if (!pending.delete(id)) return;
        post({ type: 'cancel', id });
        reject(new DOMException('Tile request aborted', 'AbortError'));
      },
      { once: true }
    );
    post({ type: 'render', id, z, x, y, levels: contourLevels(z) });
  });
}

let registered = false;

export function registerContourProtocol(): void {
  if (registered) return;
  registered = true;
  addProtocol('contour', async (params, abortController) => {
    const [z, x, y] = params.url.slice('contour://'.length).split('/').map(Number);
    return { data: await renderContours(z, x, y, abortController.signal) };
  });
}
