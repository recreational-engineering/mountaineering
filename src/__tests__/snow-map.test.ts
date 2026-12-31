import { describe, expect, it, vi } from 'vitest';
import { decodeSnowTile, drawSnowTile, seenSnowAt, SnowMap } from '../data/snow-map';

const SIZE = 512 * 512;
const DAY = Date.parse('2026-12-28') / 86_400_000;

/** Snow from day 0 at the first pixel, bare ground from day 1 at the second, nothing elsewhere. */
function tile(): Uint8Array {
  const data = new Uint8Array(1 + 4 + SIZE);
  data.set([2, DAY & 255, DAY >> 8, (DAY - 3) & 255, (DAY - 3) >> 8, 2, 3]);
  return data;
}

describe('Satellite snow map', () => {
  it('reads snow, bare ground and the day of the image', () => {
    const read = decodeSnowTile(tile());
    expect(seenSnowAt(read, 0, 0)).toEqual({ hasSnow: true, date: '2026-12-28' });
    expect(seenSnowAt(read, 1, 0)).toEqual({ hasSnow: false, date: '2026-12-25' });
    expect(seenSnowAt(read, 2, 0)).toBeNull();
    expect(() => decodeSnowTile(tile().subarray(0, 900))).toThrow();
  });

  it('draws nothing where the ground was hidden', () => {
    const rgba = drawSnowTile(decodeSnowTile(tile()));
    expect(rgba[3]).toBe(255);
    expect(rgba[2]).toBeGreaterThan(rgba[6]);
    expect(rgba[11]).toBe(0);
  });

  it('asks only for tiles that exist, and for the list again after a failure', async () => {
    const list = JSON.stringify({ v: 1, createdAt: '', newest: '2026-12-28', tiles: { 11: { 1089: [716] } } });
    const fetchFile = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async (path: string) =>
        path === 'index.json' ? new TextEncoder().encode(list).buffer : tile().buffer
      );
    const map = new SnowMap(fetchFile);
    await expect(map.loadIndex()).rejects.toThrow('offline');
    expect(await map.loadTile(11, 1, 1)).toBeNull();
    expect((await map.loadTile(11, 1089, 716))!.days).toEqual([DAY, DAY - 3]);
    expect(fetchFile.mock.calls.map(([path]) => path)).toEqual(['index.json', 'index.json', '11/1089/716.bin']);
  });
});
