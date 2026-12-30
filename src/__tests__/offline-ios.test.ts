import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OFFLINE_PACK_FORMAT,
  computeTourOfflinePlan,
  offlinePackNeedsUpdate,
} from '../data/offline-cache';
import {
  MAX_PASSIVE_TILES,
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
  it('includes DEM +1 cardinal halo, seasonal overlay, and respects maxTiles cap', () => {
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
    // Pistes and lifts come with the app, so nothing is downloaded for them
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
    expect(
      summerPlan.tiles.filter((t) => t.kind === 'overlay').every((t) => t.url.includes('waymarkedtrails.org'))
    ).toBe(true);

    const capped = computeTourOfflinePlan({
      bbox: [6.0, 45.0, 15.0, 48.0],
      basemap: 'topo',
      season: 'winter',
      maxTiles: 100,
    });
    expect(capped.tiles.length).toBe(100);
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
