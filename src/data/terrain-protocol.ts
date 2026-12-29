import { addProtocol } from 'maplibre-gl';
import type { SlabsRegionSummary, WorkerSnowGrid } from '../types';
import type {
  TerrainWorkerRequest,
  TerrainWorkerResponse,
} from '../workers/terrain-worker';
import { lngLatToTilePixel } from './dem';

interface TileStats {
  min: number;
  max: number;
  hasData: boolean;
}

interface PendingRequest {
  resolve: (value: { data: ArrayBuffer }) => void;
  reject: (reason?: unknown) => void;
  statsKey: string;
  cleanupAbort?: () => void;
}

interface StoredSlabsState {
  regions: SlabsRegionSummary[];
  period: 'am' | 'pm';
  snowlineMaskEnabled: boolean;
  snowGrid: WorkerSnowGrid | null;
}

const MAX_STATS_ENTRIES = 512;

export class TerrainProtocolManager {
  private worker: Worker | null = null;
  private registered = false;
  private nextRequestId = 1;
  private slabsVersion = 1;
  private pending = new Map<number, PendingRequest>();
  private tileStats = new Map<string, TileStats>();
  private latestSlabsState: StoredSlabsState | null = null;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;

    const worker = new Worker(new URL('../workers/terrain-worker.ts', import.meta.url), {
      type: 'module',
    });

    worker.onmessage = (event: MessageEvent<TerrainWorkerResponse>) => {
      const msg = event.data;
      const req = this.pending.get(msg.id);
      if (!req) return;
      this.pending.delete(msg.id);
      req.cleanupAbort?.();

      if (msg.type === 'tileResult') {
        this.putStats(req.statsKey, {
          min: msg.minVal,
          max: msg.maxVal,
          hasData: msg.hasData,
        });
        req.resolve({ data: msg.data });
      } else {
        req.reject(new Error(msg.error));
      }
    };

    worker.onerror = (err) => {
      if (this.worker === worker) {
        this.worker = null;
      }
      worker.terminate();
      for (const req of this.pending.values()) {
        req.cleanupAbort?.();
        req.reject(err);
      }
      this.pending.clear();
    };

    this.worker = worker;

    if (this.latestSlabsState) {
      this.postSlabsState(worker, this.latestSlabsState);
    }

    return worker;
  }

  private postSlabsState(worker: Worker, state: StoredSlabsState): void {
    const msg: TerrainWorkerRequest = {
      type: 'setSlabsState',
      regions: state.regions,
      period: state.period,
      snowlineMaskEnabled: state.snowlineMaskEnabled,
      snowGrid: state.snowGrid,
    };
    worker.postMessage(msg);
  }

  private putStats(key: string, stats: TileStats): void {
    this.tileStats.delete(key);
    this.tileStats.set(key, stats);
    if (this.tileStats.size > MAX_STATS_ENTRIES) {
      const oldest = this.tileStats.keys().next().value;
      if (oldest !== undefined) this.tileStats.delete(oldest);
    }
  }

  private requestTile(
    mode: 'slope' | 'slabs',
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal
  ): Promise<{ data: ArrayBuffer }> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException('Tile request aborted', 'AbortError'));
    }

    const worker = this.ensureWorker();
    const id = this.nextRequestId++;
    const statsMode = mode === 'slope' ? 'slope' : 'avalanche-detail';
    const statsKey = `${statsMode}:${z}/${x}/${y}`;

    return new Promise((resolve, reject) => {
      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        const onAbort = () => {
          this.pending.delete(id);
          if (this.worker) {
            const cancelMsg: TerrainWorkerRequest = { type: 'cancelTile', id };
            this.worker.postMessage(cancelMsg);
          }
          reject(new DOMException('Tile request aborted', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(id, { resolve, reject, statsKey, cleanupAbort });

      const msg: TerrainWorkerRequest = {
        type: 'renderTile',
        id,
        mode,
        z,
        x,
        y,
      };
      worker.postMessage(msg);
    });
  }

  register(): void {
    if (this.registered) return;
    this.registered = true;

    addProtocol('slope', (params, abortController) => {
      const match = params.url.match(/^slope:\/\/(\d+)\/(\d+)\/(\d+)/);
      if (!match) {
        return Promise.reject(new Error(`Invalid slope tile URL: ${params.url}`));
      }
      return this.requestTile(
        'slope',
        Number(match[1]),
        Number(match[2]),
        Number(match[3]),
        abortController.signal
      );
    });

    addProtocol('slabs', (params, abortController) => {
      const match = params.url.match(/^slabs:\/\/v\d+\/(\d+)\/(\d+)\/(\d+)/);
      if (!match) {
        return Promise.reject(new Error(`Invalid slabs tile URL: ${params.url}`));
      }
      return this.requestTile(
        'slabs',
        Number(match[1]),
        Number(match[2]),
        Number(match[3]),
        abortController.signal
      );
    });
  }

  updateSlabsState(
    regions: SlabsRegionSummary[],
    period: 'am' | 'pm',
    snowlineMaskEnabled: boolean,
    snowGrid: WorkerSnowGrid | null
  ): number {
    this.latestSlabsState = {
      regions,
      period,
      snowlineMaskEnabled,
      snowGrid,
    };
    this.slabsVersion += 1;

    // Clear stale SLABS tile stats so viewport range reflects new bulletin/period/snowline
    for (const key of Array.from(this.tileStats.keys())) {
      if (key.startsWith('avalanche-detail:')) {
        this.tileStats.delete(key);
      }
    }

    if (this.worker) {
      this.postSlabsState(this.worker, this.latestSlabsState);
    }

    return this.slabsVersion;
  }

  getSlabsVersion(): number {
    return this.slabsVersion;
  }

  getViewportRange(
    mode: 'slope' | 'avalanche-detail',
    bbox: [number, number, number, number],
    zoom: number
  ): { min: number; max: number } | null {
    const [west, south, east, north] = bbox;
    const baseZ = Math.max(0, Math.min(14, Math.round(zoom)));
    const candidateZooms = [baseZ, baseZ - 1, baseZ + 1, baseZ - 2].filter(
      (z, idx, arr) => z >= 0 && z <= 14 && arr.indexOf(z) === idx
    );

    for (const z of candidateZooms) {
      const nw = lngLatToTilePixel(west, north, z, 256);
      const se = lngLatToTilePixel(east, south, z, 256);
      const xMin = Math.min(nw.x, se.x);
      const xMax = Math.max(nw.x, se.x);
      const yMin = Math.min(nw.y, se.y);
      const yMax = Math.max(nw.y, se.y);

      let min = Infinity;
      let max = -Infinity;
      let found = false;

      for (let x = xMin; x <= xMax; x++) {
        for (let y = yMin; y <= yMax; y++) {
          const stats = this.tileStats.get(`${mode}:${z}/${x}/${y}`);
          if (stats && stats.hasData) {
            if (stats.min < min) min = stats.min;
            if (stats.max > max) max = stats.max;
            found = true;
          }
        }
      }

      if (found) {
        return { min, max };
      }
    }

    return null;
  }

  dispose(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const req of this.pending.values()) {
      req.cleanupAbort?.();
      req.reject(new Error('TerrainProtocolManager disposed'));
    }
    this.pending.clear();
  }
}
