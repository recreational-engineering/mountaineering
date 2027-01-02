import { afterEach, describe, expect, it, vi } from 'vitest';
import { bestPhoto, HutPhotos, isNamedIn, photoFrom, type CommonsPage } from '../tour/hut-photos';

const page = (title: string, { width = 3000, height = 2000, license = 'CC BY-SA 4.0', ...meta }: Record<string, string | number> = {}): CommonsPage => ({
  title: `File:${title}`,
  imageinfo: [
    {
      url: `https://upload.wikimedia.org/${title}`,
      descriptionurl: `https://commons.wikimedia.org/wiki/File:${title}`,
      width: Number(width),
      height: Number(height),
      mime: 'image/jpeg',
      extmetadata: {
        LicenseShortName: { value: String(license) },
        Artist: { value: '<a href="//x">Anna &amp; Co</a>' },
        ...Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, { value: String(v) }])),
      },
    },
  ],
});
const urlOf = (name: string, pages: CommonsPage[]) => bestPhoto(name, pages)?.url.split('/').pop();

describe('Photos of huts', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('know a hut by its own words', () => {
    expect(isNamedIn('Franz-Senn-Hütte', 'Franz Senn Huette 2019.jpg')).toBe(true);
    expect(isNamedIn('Nürnberger Hütte', 'Blick zur Bremer Hütte')).toBe(false);
    expect(isNamedIn('Rifugio Nuvolau', 'Rifugio Averau')).toBe(false);
    expect(isNamedIn('Alpe', 'Alpe im Nebel')).toBe(false);
  });

  it('are wide, show the hut from outside and are free', () => {
    expect(urlOf('Bremer Hütte', [page('Bremer Hütte Stube.jpg'), page('Bremer Hütte hoch.jpg', { width: 2000, height: 3000 }), page('Bremer Hütte.jpg', { width: 1600, height: 1067 })])).toBe('Bremer Hütte.jpg');
    expect(urlOf('Bremer Hütte', [page('Bremer Hütte a.jpg'), page('Bremer Hütte b.jpg', { Assessments: 'quality' })])).toBe('Bremer Hütte b.jpg');
    expect(bestPhoto('Bremer Hütte', [page('Bremer Hütte.jpg', { license: 'Fair use' }), page('Nürnberger Hütte.jpg')])).toBeNull();
    expect(photoFrom(page('a.jpg'))?.credit).toBe('Anna & Co, CC BY-SA 4.0');
  });

  it('come from the mapped ones, then from a search, then from above', async () => {
    const fetched = vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.startsWith('https://commons')
          ? { query: { pages: url.includes('47.2') ? [page('Bremer Hütte.jpg')] : [] } }
          : [{ lng: 11, lat: 47, url: 'https://upload.wikimedia.org/mapped.jpg', credit: 'x' }],
    }));
    vi.stubGlobal('fetch', fetched);
    const photos = new HutPhotos(() => undefined, 'places/hut-photos.json');
    const places = [47, 47.2, 47.4].map((lat) => ({ name: 'Bremer Hütte', lng: 11, lat }));
    expect(places.map((p) => photos.of(p))).toEqual([null, null, null]);
    await vi.waitFor(() => expect(places.every((p) => photos.of(p))).toBe(true));
    expect(places.map((p) => new URL(photos.of(p)!.url).pathname.split('/').pop())).toEqual(['mapped.jpg', 'Bremer%20H%C3%BCtte.jpg', 'export']);
    expect(fetched).toHaveBeenCalledTimes(3);
  });

  it('are looked for again after the search was too busy', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) });
    vi.stubGlobal('fetch', async (url: string) => ({ ok: true, json: async () => (url.startsWith('https://commons') ? { error: { code: 'cirrussearch-too-busy-error' } } : []) }));
    const photos = new HutPhotos(() => undefined, 'places/hut-photos.json');
    const place = { name: 'Bremer Hütte', lng: 11, lat: 47 };
    photos.of(place);
    await vi.waitFor(() => expect(photos.of(place)?.credit).toBe('Esri World Imagery'));
    expect(store.size).toBe(0);
  });
});
