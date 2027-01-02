import { haversineMeters } from '../data/dem';

export interface HutPhoto {
  url: string;
  /** Author and licence. */
  credit: string;
  /** Page of the picture with its licence. */
  page?: string;
}

/** A photo of a mapped hut, found by `scripts/build-hut-photos.mjs`. */
export interface MappedHutPhoto extends HutPhoto {
  lng: number;
  lat: number;
}

export interface PhotoPlace {
  name: string;
  lng: number;
  lat: number;
}

/** One file of Wikimedia Commons as its API describes it. */
export interface CommonsPage {
  title: string;
  imageinfo?: Array<{
    url: string;
    thumburl?: string;
    descriptionurl?: string;
    width: number;
    height: number;
    mime: string;
    extmetadata?: Partial<Record<'LicenseShortName' | 'Artist' | 'Assessments' | 'ImageDescription', { value: string }>>;
  }>;
}

export const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
/** What `photoFrom` needs to know of a file. */
export const COMMONS_IMAGE = {
  prop: 'imageinfo',
  iiprop: 'url|size|mime|extmetadata',
  iiurlwidth: '960',
  iiextmetadatafilter: 'LicenseShortName|Artist|Assessments|ImageDescription',
};

const MIN_WIDTH_PX = 900;
const MAX_AUTHOR = 60;
/** The same hut in two sources. */
const SAME_HUT_M = 150;
const SEARCH_M = 700;
const FREE = /^(cc0|public domain|pd\b|cc[ -]by([ -]sa)?[ -]\d)/i;
/** Pictures with such a title show something else than the hut from outside. */
const NO_VIEW =
  /\b(plan|map|karte|logo|wappen|sign|schild|hinweis|wegweiser|tafel|plaque|stempel|stamp|interior|interno|innen|intérieur|stube|gaststube|küche|dormitor|lager|menu|speise|portrait|gruppe|flag|webcam|graffiti|toilet|wc|detail|inschrift|gedenk|kreuz|gipfelkreuz|blume|flower|flora|fauna|insect|schmetterling|kapelle|chapel|cappella)/i;
const KINDS_OF_HUT = new Set(
  'hutte hutt hut haus house schutzhaus alpengasthof gasthof berggasthof berggasthaus gasthaus alm alpe alp rifugio refuge refugio cabane chalet capanna baita malga bivacco hospiz hotel restaurant jausenstation koca dom planinski bergstation schutzhutte berghaus albergo agriturismo'.split(' ')
);

export function plainName(text: string): string {
  return text
    .toLowerCase()
    .replaceAll('ß', 'ss')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/([aou])e/g, '$1')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The words that tell a hut from others, without "hütte" at their end. */
function ownWords(name: string): string[] {
  return plainName(name)
    .split(' ')
    .filter((word) => word.length > 3 && !KINDS_OF_HUT.has(word))
    .map((word) => word.replace(/(schutz)?(hutten?|haus|alm|alpe)$/, '') || word)
    .filter((word) => word.length > 2);
}

/** Whether a text is about the hut and not about another one next to it. */
export function isNamedIn(name: string, text: string): boolean {
  const words = ownWords(name);
  const where = plainName(text).replaceAll(' ', '');
  return words.length > 0 && words.filter((word) => where.includes(word)).length >= Math.ceil(words.length / 2);
}

const textOf = (html: string | undefined) =>
  (html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** A file as a photo to show, or null when it is too small or not free. */
export function photoFrom({ imageinfo }: CommonsPage): HutPhoto | null {
  const info = imageinfo?.[0];
  const license = textOf(info?.extmetadata?.LicenseShortName?.value);
  if (!info || info.mime !== 'image/jpeg' || info.width < MIN_WIDTH_PX || !FREE.test(license)) return null;
  const author = textOf(info.extmetadata?.Artist?.value) || 'Unknown author';
  return {
    url: (info.thumburl ?? info.url).replace(/\?utm_.*$/, ''),
    credit: `${author.length > MAX_AUTHOR ? `${author.slice(0, MAX_AUTHOR - 1)}…` : author}, ${license}`,
    ...(info.descriptionurl && { page: info.descriptionurl }),
  };
}

/** The finest photo that shows the hut itself, of all that were taken around it. */
export function bestPhoto(name: string, pages: CommonsPage[]): HutPhoto | null {
  let best: HutPhoto | null = null;
  let bestScore = 0;
  for (const page of pages) {
    const photo = photoFrom(page);
    if (!photo) continue;
    const { width, height, extmetadata } = page.imageinfo![0];
    const title = page.title.replace(/^File:/, '').replaceAll('_', ' ');
    const shape = width / height;
    if (shape < 1.1 || shape > 2.4 || NO_VIEW.test(title)) continue;
    const isInTitle = isNamedIn(name, title);
    if (!isInTitle && !isNamedIn(name, textOf(extmetadata?.ImageDescription?.value))) continue;
    const isPraised = /quality|featured|valued/i.test(extmetadata?.Assessments?.value ?? '');
    const score = (isInTitle ? 3 : 1) + (isPraised ? 3 : 0) + Math.min(2, width / 2500) + 1 - Math.abs(shape - 1.5);
    if (score > bestScore) [best, bestScore] = [photo, score];
  }
  return best;
}

/** The hut from above. */
export function aerialPhoto({ lng, lat }: { lng: number; lat: number }): HutPhoto {
  const halfLat = 0.0016;
  const halfLng = (halfLat * 1.6) / Math.cos((lat * Math.PI) / 180);
  const box = [lng - halfLng, lat - halfLat, lng + halfLng, lat + halfLat].map((v) => v.toFixed(5)).join(',');
  return {
    url: `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/export?bbox=${box}&bboxSR=4326&imageSR=3857&size=960,600&format=jpg&f=image`,
    credit: 'Esri World Imagery',
  };
}

const STORE_KEY = 'mt_hut_photos_v1';
const MAX_STORED = 400;
const MAX_AT_ONCE = 3;

const keyOf = ({ lng, lat }: PhotoPlace) => `${lng.toFixed(4)},${lat.toFixed(4)}`;

function readStored(): Array<[string, HutPhoto]> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORE_KEY) ?? '[]');
    return Array.isArray(raw) ? raw.filter((e) => typeof e?.[0] === 'string' && typeof e[1]?.url === 'string') : [];
  } catch {
    return [];
  }
}

/** Photos of huts that have none in the list. Those that are not mapped are looked for when a hut is shown. */
export class HutPhotos {
  private readonly known = new Map<string, HutPhoto | null>();
  private mapped: Promise<MappedHutPhoto[]> | null = null;
  private readonly waiting: PhotoPlace[] = [];
  private running = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onChange: () => void,
    private readonly url = `${import.meta.env.BASE_URL}places/hut-photos.json`
  ) {
    for (const [key, photo] of readStored()) this.known.set(key, photo);
  }

  /** Null while it is looked for. `onChange` tells when there is one. */
  of(place: PhotoPlace): HutPhoto | null {
    const key = keyOf(place);
    const known = this.known.get(key);
    if (known !== undefined) return known;
    this.known.set(key, null);
    this.waiting.push(place);
    this.next();
    return null;
  }

  private next(): void {
    while (this.running < MAX_AT_ONCE && this.waiting.length > 0) {
      const place = this.waiting.shift()!;
      this.running++;
      void this.find(place).then((photo) => {
        this.running--;
        this.known.set(keyOf(place), photo);
        // Several at once change the page only once
        this.timer ??= setTimeout(() => {
          this.timer = null;
          this.onChange();
        }, 150);
        this.next();
      });
    }
  }

  private async find(place: PhotoPlace): Promise<HutPhoto> {
    try {
      const mapped = (await this.loadMapped())
        .map((photo) => ({ photo, m: haversineMeters(photo.lat, photo.lng, place.lat, place.lng) }))
        .filter(({ m }) => m <= SAME_HUT_M)
        .sort((a, b) => a.m - b.m)[0]?.photo;
      if (mapped) return mapped;
      const query = new URLSearchParams({
        action: 'query',
        format: 'json',
        formatversion: '2',
        origin: '*',
        generator: 'geosearch',
        ggscoord: `${place.lat}|${place.lng}`,
        ggsradius: String(SEARCH_M),
        ggsnamespace: '6',
        ggslimit: '50',
        ...COMMONS_IMAGE,
      });
      const res = await fetch(`${COMMONS_API}?${query}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const answer = (await res.json()) as { error?: unknown; query?: { pages?: CommonsPage[] } };
      // Also "too busy" comes as a good answer
      if (answer.error) throw new Error('No answer');
      const photo = bestPhoto(place.name, answer.query?.pages ?? []) ?? aerialPhoto(place);
      this.store(place, photo);
      return photo;
    } catch {
      // Looked for again the next time the app is opened
      return aerialPhoto(place);
    }
  }

  private loadMapped(): Promise<MappedHutPhoto[]> {
    this.mapped ??= fetch(this.url)
      .then((res) => (res.ok ? (res.json() as Promise<MappedHutPhoto[]>) : []))
      .catch(() => []);
    return this.mapped;
  }

  private store(place: PhotoPlace, photo: HutPhoto): void {
    const stored = readStored();
    stored.push([keyOf(place), photo]);
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(stored.slice(-MAX_STORED)));
    } catch {
      // Private windows can refuse to store
    }
  }
}
