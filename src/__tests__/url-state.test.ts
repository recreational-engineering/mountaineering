import { describe, expect, it } from 'vitest';
import { buildHash, parseUrlState } from '../ui/url-state';

const view = {
  lng: 12.6841, lat: 47.1882, zoom: 13, pitch: 50, bearing: 20, basemap: 'satellite' as const, is3D: true,
  season: 'winter' as const, mode: 'location' as const, date: '2027-01-01', hour: 9, layers: ['temp' as const],
};

describe('a link to a view', () => {
  it('keeps the pin with its name', () => {
    const pin = { lat: 47.18834, lng: 12.68712, name: 'Kitzsteinhorn & Süd' };
    expect(parseUrlState(buildHash({ ...view, pin }))).toEqual({ ...view, pin });
    expect(parseUrlState(buildHash(view)).pin).toBeUndefined();
  });

  it('ignores a broken pin', () => {
    for (const pin of ['', '47', '47,', ',12', 'a,b', '95,12', '47,200']) {
      expect(parseUrlState(`#z=12&pin=${pin}`).pin).toBeUndefined();
    }
    expect(parseUrlState(`#pin=47,12&name=${'x'.repeat(200)}`).pin?.name).toHaveLength(60);
  });
});
