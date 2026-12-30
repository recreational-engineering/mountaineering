import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PACK_MAX_TILES,
  OFFLINE_PACK_FORMAT,
  computeTileListForBbox,
  computeTourOfflinePlan,
  downloadOfflinePack,
  listOfflinePacks,
  offlinePackNeedsUpdate,
} from '../data/offline-cache';
import {
  MAX_PASSIVE_TILES,
  OfflineStorageFullError,
  canonicalizeTileUrl,
  clearPassiveTileCache,
  createMemoryOfflineAdapter,
  deleteOfflinePack,
  fetchTileNetworkFirst,
  fromCachedTileUrl,
  getKvRecord,
  getOfflineStorageStats,
  getTileRecord,
  isAllowedTileUrl,
  putKvRecord,
  putTileRecord,
  saveOfflinePack,
  setTestMemoryStore,
  toCachedTileUrl,
} from '../data/offline-store';
import type { OfflineMapPack } from '../types';

function bytesOf(str: string): ArrayBuffer {
  return new TextEncoder().encode(str).buffer.slice(0);
}

function textOf(buf: ArrayBuffer): string {
  return new TextDecoder().decode(buf);
}

describe('Offline Store URL & Security Helpers', () => {
  it('canonicalizes OpenTopoMap subdomains to a single cache key', () => {
    const a = canonicalizeTileUrl('https://a.tile.opentopomap.org/12/2178/1432.png');
    const b = canonicalizeTileUrl('https://b.tile.opentopomap.org/12/2178/1432.png');
    const c = canonicalizeTileUrl('https://c.tile.opentopomap.org/12/2178/1432.png');
    expect(a).toBe('https://tile.opentopomap.org/12/2178/1432.png');
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it('round-trips mtcache:// URLs cleanly', () => {
    const raw = 'https://tiles.mapterhorn.com/13/4356/2864.webp';
    const wrapped = toCachedTileUrl(raw);
    expect(wrapped).toBe('mtcache://tiles.mapterhorn.com/13/4356/2864.webp');
    expect(fromCachedTileUrl(wrapped)).toBe(raw);
  });

  it('enforces strict tile host allowlist including S3 path scoping', () => {
    expect(isAllowedTileUrl('https://a.tile.opentopomap.org/12/2178/1432.png')).toBe(true);
    expect(isAllowedTileUrl('https://tiles.mapterhorn.com/12/2178/1432.webp')).toBe(true);
    expect(
      isAllowedTileUrl('https://s3.amazonaws.com/elevation-tiles-prod/terrarium/12/2178/1432.png')
    ).toBe(true);
    expect(isAllowedTileUrl('https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/12/2140/1440.jpeg')).toBe(true);

    // Blocked hosts, protocols, and unrelated S3 buckets
    expect(isAllowedTileUrl('https://s3.amazonaws.com/other-bucket/secret.bin')).toBe(false);
    expect(isAllowedTileUrl('https://evil.example.com/12/1/2.png')).toBe(false);
    expect(isAllowedTileUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedTileUrl('javascript:alert(1)')).toBe(false);
  });
});

describe('fetchTileNetworkFirst (Strict Network-First -> Cache Fallback)', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setTestMemoryStore(createMemoryOfflineAdapter());
    fetchSpy = vi.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    setTestMemoryStore(null);
  });

  it('always fetches live network first when online and refreshes cache without losing pack pins', async () => {
    const url = 'https://a.tile.opentopomap.org/12/2178/1432.png';
    await putTileRecord(url, bytesOf('old-cached-tile'), 'image/png', 'tour-1');

    fetchSpy.mockResolvedValueOnce(
      new Response(bytesOf('fresh-live-tile'), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    );

    const res = await fetchTileNetworkFirst('https://b.tile.opentopomap.org/12/2178/1432.png', {
      online: true,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.fromCache).toBe(false);
    expect(textOf(res.data)).toBe('fresh-live-tile');

    // Wait one microtask for async cache write
    await new Promise((r) => setTimeout(r, 10));
    const stored = await getTileRecord('https://c.tile.opentopomap.org/12/2178/1432.png');
    expect(stored).not.toBeNull();
    expect(textOf(stored!.data)).toBe('fresh-live-tile');
    expect(stored!.packIds).toContain('tour-1');
  });

  it('falls back to cached tile when online network request fails', async () => {
    const url = 'https://a.tile.opentopomap.org/12/2178/1432.png';
    await putTileRecord(url, bytesOf('cached-tile'), 'image/png');
    fetchSpy.mockRejectedValueOnce(new Error('Network unreachable'));

    const res = await fetchTileNetworkFirst('https://c.tile.opentopomap.org/12/2178/1432.png', {
      online: true,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(res.fromCache).toBe(true);
    expect(textOf(res.data)).toBe('cached-tile');
  });

  it('skips network completely when offline and reads directly from cache', async () => {
    const url = 'https://tiles.mapterhorn.com/12/2178/1432.webp';
    await putTileRecord(url, bytesOf('dem-bytes'), 'image/webp', 'tour-1');

    const res = await fetchTileNetworkFirst(url, { online: false });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.fromCache).toBe(true);
    expect(textOf(res.data)).toBe('dem-bytes');
  });

  it('rejects with AbortError when caller aborts without falling back to cache', async () => {
    const url = 'https://a.tile.opentopomap.org/12/2178/1432.png';
    await putTileRecord(url, bytesOf('cached-tile'), 'image/png');

    const controller = new AbortController();
    fetchSpy.mockImplementationOnce(
      (_input: unknown, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
    );

    const promise = fetchTileNetworkFirst(url, { online: true, signal: controller.signal });
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('tries AWS Terrain fallback URL when Mapterhorn primary fails online', async () => {
    const primary = 'https://tiles.mapterhorn.com/12/2178/1432.webp';
    const fallback = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/12/2178/1432.png';

    fetchSpy
      .mockResolvedValueOnce(new Response('Not found', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(bytesOf('aws-dem'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      );

    const res = await fetchTileNetworkFirst(primary, {
      online: true,
      fallbackUrl: fallback,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(res.fromCache).toBe(false);
    expect(textOf(res.data)).toBe('aws-dem');
  });
});

describe('computeTourOfflinePlan', () => {
  it('includes DEM +1 cardinal halo and respects maxTiles cap', () => {
    const innsbruckTourBbox: [number, number, number, number] = [11.38, 47.30, 11.42, 47.33];

    const winterPlan = computeTourOfflinePlan({
      bbox: innsbruckTourBbox,
      basemap: 'topo',
      season: 'winter',
      maxTiles: 450,
    });
    const demCount = winterPlan.tiles.filter((t) => t.kind === 'dem').length;
    const baseCount = winterPlan.tiles.filter((t) => t.kind === 'basemap').length;
    const swissCount = winterPlan.tiles.filter((t) => t.kind === 'swiss').length;

    expect(demCount).toBeGreaterThan(baseCount);
    expect(swissCount).toBe(0);
    // Pistes, lifts and hiking routes come with the app, so nothing is downloaded for them
    expect(winterPlan.tiles.some((t) => t.kind === 'overlay')).toBe(false);
    expect(
      winterPlan.tiles.filter((t) => t.kind === 'basemap').every((t) => t.url.startsWith('https://tiles.openfreemap.org/'))
    ).toBe(true);

    const summerPlan = computeTourOfflinePlan({
      bbox: innsbruckTourBbox,
      basemap: 'satellite',
      season: 'summer',
      maxTiles: 450,
    });
    expect(summerPlan.tiles.some((t) => t.kind === 'overlay')).toBe(false);

    const capped = computeTourOfflinePlan({
      bbox: [6.0, 45.0, 15.0, 48.0],
      basemap: 'topo',
      season: 'winter',
      maxTiles: 100,
    });
    expect(capped.tiles.length).toBeLessThanOrEqual(100);
    expect(capped.isDetailed).toBe(false);
  });

  it.each([
    ['a phone view', [11.29, 47.19, 11.52, 47.43]],
    ['a desktop view', [10.6, 46.9, 12.2, 47.6]],
  ] as const)('saves whole zoom levels without gaps for %s', (_name, bbox) => {
    const plan = computeTourOfflinePlan({
      bbox: [...bbox],
      basemap: 'satellite',
      season: 'winter',
    });
    expect(plan.tiles.length).toBeLessThanOrEqual(DEFAULT_PACK_MAX_TILES);
    for (const host of ['openfreemap', 'arcgisonline', 'mapterhorn']) {
      const byZoom = new Map<number, Set<string>>();
      for (const t of plan.tiles.filter((t) => t.url.includes(host))) {
        byZoom.set(t.z, (byZoom.get(t.z) ?? new Set()).add(`${t.x}/${t.y}`));
      }
      const zooms = [...byZoom.keys()].sort((a, b) => a - b);
      expect(zooms[0]).toBe(6);
      expect(zooms).toEqual(zooms.map((_, i) => 6 + i));
      for (const [z, saved] of byZoom) {
        for (const c of computeTileListForBbox(plan.bbox, [z], Infinity)) {
          expect(saved.has(`${c.x}/${c.y}`), `${host} ${z}/${c.x}/${c.y}`).toBe(true);
        }
      }
    }
  });

  it('saves a phone view with all details, and says when an area is too large for that', () => {
    const plan = (bbox: [number, number, number, number]) =>
      computeTourOfflinePlan({ bbox, basemap: 'topo', season: 'winter', includeBothBasemaps: true });
    const phone = plan([11.29, 47.19, 11.52, 47.43]);
    expect(phone.isDetailed).toBe(true);
    expect(Math.max(...phone.tiles.filter((t) => t.url.includes('World_Imagery')).map((t) => t.z))).toBe(15);
    expect(plan([10.6, 46.9, 12.2, 47.6]).isDetailed).toBe(false);
  });

  it('automatically includes Swisstopo tiles inside Switzerland and optional alternate basemap', () => {
    const zermattBbox: [number, number, number, number] = [7.72, 45.98, 7.77, 46.02];
    const plan = computeTourOfflinePlan({
      bbox: zermattBbox,
      basemap: 'topo',
      season: 'summer',
      includeBothBasemaps: true,
      maxTiles: 450,
    });

    const swissTiles = plan.tiles.filter((t) => t.kind === 'swiss');
    expect(swissTiles.length).toBeGreaterThan(0);
    expect(swissTiles.every((t) => t.url.includes('swissimage'))).toBe(true);
    expect(plan.tiles.some((t) => t.url.includes('openfreemap.org'))).toBe(true);
    expect(plan.tiles.some((t) => t.url.includes('World_Imagery'))).toBe(true);
  });
});

describe('Offline Pack Pin Protection & Cleanup', () => {
  beforeEach(() => {
    setTestMemoryStore(createMemoryOfflineAdapter());
  });

  afterEach(() => {
    setTestMemoryStore(null);
  });

  it('protects pinned pack tiles from passive LRU eviction and passive cache clearing', async () => {
    const pinnedUrl = 'https://a.tile.opentopomap.org/12/2178/1432.png';
    await putTileRecord(pinnedUrl, bytesOf('pinned'), 'image/png', 'pack-a');

    // Insert more passive tiles than MAX_PASSIVE_TILES
    for (let i = 0; i < MAX_PASSIVE_TILES + 25; i++) {
      await putTileRecord(`https://a.tile.opentopomap.org/14/${i}/100.png`, bytesOf('p'), 'image/png');
    }

    const statsBeforeClear = await getOfflineStorageStats();
    expect(statsBeforeClear.passiveTiles).toBe(MAX_PASSIVE_TILES);
    expect(statsBeforeClear.downloadedTiles).toBe(1);
    expect(await getTileRecord(pinnedUrl)).not.toBeNull();

    await clearPassiveTileCache();
    const statsAfterClear = await getOfflineStorageStats();
    expect(statsAfterClear.passiveTiles).toBe(0);
    expect(statsAfterClear.downloadedTiles).toBe(1);
    expect(await getTileRecord(pinnedUrl)).not.toBeNull();
  });

  it('deletes only unshared tiles and pack weather KV when removing a pack', async () => {
    const sharedUrl = 'https://a.tile.opentopomap.org/12/2178/1432.png';
    const onlyAUrl = 'https://a.tile.opentopomap.org/12/2178/1433.png';

    await putTileRecord(sharedUrl, bytesOf('shared'), 'image/png', 'pack-a');
    await putTileRecord(sharedUrl, bytesOf('shared'), 'image/png', 'pack-b');
    await putTileRecord(onlyAUrl, bytesOf('only-a'), 'image/png', 'pack-a');
    await putKvRecord('weather:pack:pack-a', { ok: true });
    await putKvRecord('weather:pack:pack-b', { ok: true });

    const packA: OfflineMapPack = {
      id: 'pack-a',
      name: 'Tour A',
      kind: 'tour',
      tourId: 'a',
      bbox: [11.3, 47.2, 11.4, 47.3],
      basemap: 'topo',
      season: 'winter',
      zooms: [11, 12],
      tileCount: 2,
      bytesTotal: 12,
      hasWeather: true,
      hasAvalanche: false,
      createdAt: 1,
      updatedAt: 1,
    };
    await saveOfflinePack(packA);
    // Saved before Topo was drawn from vector tiles
    expect(offlinePackNeedsUpdate(packA)).toBe(true);
    expect(offlinePackNeedsUpdate({ ...packA, format: OFFLINE_PACK_FORMAT })).toBe(false);

    await deleteOfflinePack('pack-a');

    expect(await getTileRecord(onlyAUrl)).toBeNull();
    const stillShared = await getTileRecord(sharedUrl);
    expect(stillShared).not.toBeNull();
    expect(stillShared!.packIds).toEqual(['pack-b']);
    expect(await getKvRecord('weather:pack:pack-a')).toBeNull();
    expect(await getKvRecord('weather:pack:pack-b')).toEqual({ ok: true });
  });
});

describe('downloadOfflinePack', () => {
  const area = {
    id: 'area-1',
    name: 'Area',
    kind: 'area' as const,
    bbox: [11.4, 47.3, 11.401, 47.301] as [number, number, number, number],
    basemap: 'topo' as const,
    season: 'winter' as const,
  };
  const cache = { put: vi.fn(async () => undefined) };

  beforeEach(() => {
    setTestMemoryStore(createMemoryOfflineAdapter());
    vi.stubGlobal('caches', { open: async () => cache });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setTestMemoryStore(null);
  });

  it('asks again for tiles that failed, and counts those that still fail', async () => {
    const asked = new Map<string, number>();
    vi.stubGlobal('fetch', async (url: string) => {
      asked.set(url, (asked.get(url) ?? 0) + 1);
      const isDown = url.includes('openfreemap') && (url.includes('/14/') || asked.get(url) === 1);
      return new Response('tile', { status: isDown ? 503 : 200 });
    });
    const res = await downloadOfflinePack(area);
    expect(res.failed).toBe([...asked.keys()].filter((u) => /openfreemap.*\/14\//.test(u)).length);
    expect(res.failed).toBeGreaterThan(0);
    expect(cache.put).toHaveBeenCalled();
    expect(res.bytesDownloaded).toBe(res.cached * 'tile'.length);
    expect(await listOfflinePacks()).toHaveLength(1);
  });

  it('stops when the storage is full, and leaves nothing behind', async () => {
    vi.stubGlobal('fetch', async () => new Response('tile'));
    let puts = 0;
    cache.put.mockImplementation(async () => {
      if (++puts > 1) throw new OfflineStorageFullError();
      return undefined;
    });
    await expect(downloadOfflinePack(area)).rejects.toThrow('Not enough free storage');
    cache.put.mockImplementation(async () => undefined);
    expect(await listOfflinePacks()).toHaveLength(0);
    expect((await getOfflineStorageStats()).downloadedTiles).toBe(0);
  });

  it('reports a dead connection instead of listing an empty map', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('Load failed');
    });
    await expect(downloadOfflinePack(area)).rejects.toThrow('Download failed');
    expect(await listOfflinePacks()).toHaveLength(0);
  });
});
