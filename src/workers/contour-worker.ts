import mlcontour from 'maplibre-contour';
import { DEM_FALLBACK_TILES, DEM_PRIMARY_TILES } from '../config/alps';
import { fetchTileNetworkFirst } from '../data/offline-store';

export type ContourWorkerRequest =
  | { type: 'render'; id: number; z: number; x: number; y: number; levels: number[] }
  | { type: 'cancel'; id: number }
  | { type: 'setOnlineStatus'; online: boolean };

export type ContourWorkerResponse = { id: number; data?: ArrayBuffer; error?: string };

/** Finer heights would only add noise to the lines. */
const DEM_MAX_ZOOM = 12;

let online = navigator.onLine !== false;

const createManager = () => new mlcontour.LocalDemManager({
  demUrlPattern: '{z}/{x}/{y}',
  cacheSize: 60,
  encoding: 'terrarium',
  minzoom: 10,
  maxzoom: DEM_MAX_ZOOM,
  // Lets a tile at the edge of a downloaded area draw without its missing neighbours
  sparse: true,
  timeoutMs: 15_000,
  getTile: async (key, abortController) => {
    const [z, x, y] = key.split('/');
    const url = (template: string) =>
      template.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    try {
      const res = await fetchTileNetworkFirst(url(DEM_PRIMARY_TILES[0]), {
        online,
        signal: abortController.signal,
        timeoutMs: 6500,
        fallbackUrl: url(DEM_FALLBACK_TILES[0]),
      });
      return { data: new Blob([res.data], { type: res.contentType }) };
    } catch (err) {
      if (abortController.signal.aborted) throw err;
      // Neither live nor saved: the lines stop at this tile instead of failing the ones around it
      throw Object.assign(new Error(`No DEM ${key}`), { status: 404 });
    }
  },
});

let manager = createManager();

const running = new Map<number, AbortController>();

self.onmessage = async (event: MessageEvent<ContourWorkerRequest>) => {
  const msg = event.data;
  if (msg.type === 'cancel') {
    running.get(msg.id)?.abort();
    return;
  }
  if (msg.type === 'setOnlineStatus') {
    // Tiles drawn with missing terrain must not outlive the outage
    if (msg.online && !online) manager = createManager();
    online = msg.online;
    return;
  }
  const controller = new AbortController();
  running.set(msg.id, controller);
  const reply = (res: ContourWorkerResponse, transfer: Transferable[] = []) =>
    (self as unknown as Worker).postMessage(res, transfer);
  try {
    const { arrayBuffer } = await manager.fetchContourTile(
      msg.z,
      msg.x,
      msg.y,
      { levels: msg.levels, overzoom: msg.z > 11 ? 1 : 0 },
      controller
    );
    if (arrayBuffer.byteLength === 0) {
      manager = createManager();
      throw new Error('No terrain data');
    }
    reply({ id: msg.id, data: arrayBuffer }, [arrayBuffer]);
  } catch (err) {
    reply({ id: msg.id, error: String((err as Error)?.message ?? err) });
  } finally {
    running.delete(msg.id);
  }
};
