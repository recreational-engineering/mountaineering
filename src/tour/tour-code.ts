import { ALL_TOUR_ATTRIBUTES, ALPS_MAX_BOUNDS } from '../config/alps.ts';
import type { CatalogTour, CatalogWay, HutFacts } from './catalog.ts';

/**
 * Checks a tour from outside and packs it into a short code for links and GitHub issues.
 * Also run by scripts/save-tour.mjs, so nothing here may need a browser or a build.
 *
 * The code is `1.<facts as base64url JSON>.<packed line>.<checksum>`.
 */

type Line = NonNullable<CatalogTour['line']>;

const MAX_POINTS = 2000;
const MAX_CODE = 30_000;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** A picture that somebody dropped into a GitHub issue. */
export const ISSUE_PHOTO =
  /https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w-])/;
const BUNDLED_PHOTO = /^[a-z0-9-]{1,80}\.(jpg|jpeg|png|webp|avif)$/;

// === Checks ===

function readObject(raw: unknown, what: string, keys: string[]): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`${what} is missing`);
  if (Object.keys(raw).some((key) => !keys.includes(key))) throw new Error(`${what} has an unknown field`);
  // Without a prototype, so a missing field is never an inherited one
  return Object.assign(Object.create(null), raw);
}

function readText(raw: unknown, what: string, max: number): string {
  if (typeof raw !== 'string') throw new Error(`${what} is not a text`);
  const text = raw.trim();
  if (!text) throw new Error(`${what} is empty`);
  if (text.length > max) throw new Error(`${what} is longer than ${max} characters`);
  // \p{C} also holds the invisible characters that turn the reading direction around
  if (/[\p{C}\p{Zl}\p{Zp}<>]/u.test(text)) throw new Error(`${what} has characters that are not allowed`);
  return text;
}

function readNumber(raw: unknown, what: string, min: number, max: number, decimals = 0): number {
  if (typeof raw !== 'number' || !(raw >= min && raw <= max)) throw new Error(`${what} is not between ${min} and ${max}`);
  // "+ 0" turns -0 into 0
  return Number(raw.toFixed(decimals)) + 0;
}

const [[WEST, SOUTH], [EAST, NORTH]] = ALPS_MAX_BOUNDS;
const readLng = (raw: unknown, what: string) => readNumber(raw, `${what} longitude`, WEST, EAST, 5);
const readLat = (raw: unknown, what: string) => readNumber(raw, `${what} latitude`, SOUTH, NORTH, 5);
const readElevation = (raw: unknown, what: string) => readNumber(raw, `${what} elevation`, -50, 4900);

function readPhoto(raw: unknown): string {
  const isIssuePhoto = typeof raw === 'string' && ISSUE_PHOTO.exec(raw)?.[0] === raw;
  if (typeof raw === 'string' && (isIssuePhoto || BUNDLED_PHOTO.test(raw))) return raw;
  throw new Error('Photo is not a picture from GitHub');
}

function readWebsite(raw: unknown): string {
  const text = readText(raw, 'Website', 300);
  if (!/^https:\/\/[^\s"'`\\@]+$/i.test(text) || !URL.canParse(text)) throw new Error('Website is not a web address');
  return text;
}

function readHut(raw: unknown): HutFacts {
  const hut = readObject(raw, 'Hut', [
    'food', 'pano', 'perks', 'altitudeM', 'climbM', 'distanceKm', 'driveH', 'photo', 'photoCredit', 'website',
  ]);
  const orNull = (key: string, what: string, max: number, decimals: number) =>
    hut[key] === null ? null : readNumber(hut[key], what, 0, max, decimals);
  if (!Array.isArray(hut.perks) || hut.perks.length > 12) throw new Error('Perks are not a list of up to 12');
  return {
    food: orNull('food', 'Food', 3, 2),
    pano: orNull('pano', 'View', 3, 2),
    perks: [...new Set(hut.perks.map((perk) => readText(perk, 'Perk', 40)))],
    altitudeM: readElevation(hut.altitudeM, 'Hut'),
    climbM: orNull('climbM', 'Climb', 6000, 0),
    distanceKm: orNull('distanceKm', 'Distance', 300, 2),
    driveH: orNull('driveH', 'Drive', 24, 2),
    ...(hut.photo !== undefined && { photo: readPhoto(hut.photo) }),
    ...(hut.photoCredit !== undefined && { photoCredit: readText(hut.photoCredit, 'Photo credit', 120) }),
    ...(hut.website !== undefined && { website: readWebsite(hut.website) }),
  };
}

function readWay(raw: unknown): CatalogWay {
  const { sacGrade, hasGlacier, hasFerrata } = readObject(raw, 'Way', ['sacGrade', 'hasGlacier', 'hasFerrata']);
  if (typeof hasGlacier !== 'boolean' || typeof hasFerrata !== 'boolean') throw new Error('Way is not yes or no');
  return { sacGrade: readNumber(sacGrade, 'Grade', 0, 6), hasGlacier, hasFerrata };
}

function readLine(raw: unknown, maxPoints: number): Line {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > maxPoints) {
    throw new Error(`Line does not have 2 to ${maxPoints} points`);
  }
  return raw.map((point) => {
    if (!Array.isArray(point) || point.length !== 3) throw new Error('Line has a broken point');
    return [readLng(point[0], 'Line'), readLat(point[1], 'Line'), readElevation(point[2], 'Line')];
  });
}

/** A new object with only what belongs in a tour, always in the same order. Throws what is wrong. */
export function checkTour(raw: unknown, maxPoints = MAX_POINTS): CatalogTour {
  const tour = readObject(raw, 'Tour', [
    'id', 'name', 'attributes', 'goal', 'hut', 'line', 'startName', 'isOutAndBack', 'way',
  ]);
  if (typeof tour.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(tour.id)) {
    throw new Error('Id is not made of up to 80 lower case letters, digits and dashes');
  }
  const { attributes, isOutAndBack } = tour;
  if (!Array.isArray(attributes) || attributes.some((a) => !ALL_TOUR_ATTRIBUTES.includes(a))) {
    throw new Error('Attributes are not known');
  }
  if (isOutAndBack !== undefined && typeof isOutAndBack !== 'boolean') throw new Error('Out and back is not yes or no');
  const goal = readObject(tour.goal, 'Goal', ['lng', 'lat', 'elevationM']);
  return {
    id: tour.id,
    name: readText(tour.name, 'Name', 80),
    attributes: ALL_TOUR_ATTRIBUTES.filter((a) => attributes.includes(a)),
    goal: {
      lng: readLng(goal.lng, 'Goal'),
      lat: readLat(goal.lat, 'Goal'),
      elevationM: readElevation(goal.elevationM, 'Goal'),
    },
    ...(tour.hut !== undefined && { hut: readHut(tour.hut) }),
    ...(tour.line !== undefined && { line: readLine(tour.line, maxPoints) }),
    ...(tour.startName !== undefined && { startName: readText(tour.startName, 'Start', 80) }),
    ...(isOutAndBack !== undefined && { isOutAndBack }),
    ...(tour.way !== undefined && { way: readWay(tour.way) }),
  };
}

// === Code ===

/** Notices a code that was cut off or changed by accident. It is no protection against intent. */
function checksum(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(36);
}

/** Differences between the points, 5 bits a character, the 6th says that more follow. */
function packLine(line: Line): string {
  let out = '';
  const last = [0, 0, 0];
  for (const point of line) {
    [Math.round(point[0] * 1e5), Math.round(point[1] * 1e5), point[2]].forEach((value, i) => {
      const step = value - last[i];
      last[i] = value;
      let rest = step < 0 ? -step * 2 - 1 : step * 2;
      for (; rest > 31; rest >>>= 5) out += ALPHABET[(rest & 31) | 32];
      out += ALPHABET[rest];
    });
  }
  return out;
}

function unpackLine(packed: string): Line {
  const values: number[] = [];
  const last = [0, 0, 0];
  let rest = 0;
  let factor = 1;
  for (const char of packed) {
    const bits = ALPHABET.indexOf(char);
    rest += (bits & 31) * factor;
    factor *= 32;
    if (bits & 32) continue;
    const i = values.length % 3;
    last[i] += rest % 2 ? -(rest + 1) / 2 : rest / 2;
    values.push(i < 2 ? last[i] / 1e5 : last[i]);
    rest = 0;
    factor = 1;
  }
  if (factor !== 1 || values.length % 3) throw new Error('Line is cut off');
  return Array.from({ length: values.length / 3 }, (_, i) => values.slice(i * 3, i * 3 + 3) as Line[number]);
}

export function encodeTour(raw: CatalogTour): string {
  const { line, ...facts } = checkTour(raw);
  const bytes = new TextEncoder().encode(JSON.stringify(facts));
  const json = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const code = `1.${json}.${line ? packLine(line) : ''}`;
  return `${code}.${checksum(code)}`;
}

/** Throws when the code is damaged or holds anything that does not belong in a tour. */
export function decodeTour(code: string): CatalogTour {
  if (code.length > MAX_CODE) throw new Error('Tour code is too long');
  const [, body, json, packed, sum] = /^(1\.([\w-]+)\.([\w-]*))\.([0-9a-z]+)$/.exec(code) ?? [];
  if (!body || checksum(body) !== sum) throw new Error('Tour code is damaged');
  let facts: unknown;
  try {
    const bytes = Uint8Array.from(atob(json.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    facts = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Tour code is damaged');
  }
  const tour = checkTour(facts);
  if (tour.line) throw new Error('Tour code is damaged');
  return packed ? checkTour({ ...tour, line: unpackLine(packed) }) : tour;
}

// === Shorter lines ===

/** Metres from a point to the straight piece between two others, height included. */
function distanceToPiece(p: number[], a: number[], b: number[]): number {
  const mLng = 111_320 * Math.cos((a[1] * Math.PI) / 180);
  const toMetres = (q: number[]) => [(q[0] - a[0]) * mLng, (q[1] - a[1]) * 111_320, q[2] - a[2]];
  const v = toMetres(p);
  const d = toMetres(b);
  const length2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
  const t = length2 ? Math.max(0, Math.min(1, (v[0] * d[0] + v[1] * d[1] + v[2] * d[2]) / length2)) : 0;
  return Math.hypot(v[0] - t * d[0], v[1] - t * d[1], v[2] - t * d[2]);
}

/** Douglas-Peucker: leaves out points that are less than the tolerance off the line. */
function simplify(line: Line, toleranceM: number): Line {
  const keep = new Set([0, line.length - 1]);
  const pieces = [[0, line.length - 1]];
  for (let piece = pieces.pop(); piece; piece = pieces.pop()) {
    const [from, to] = piece;
    let far = 0;
    let index = -1;
    for (let i = from + 1; i < to; i++) {
      const d = distanceToPiece(line[i], line[from], line[to]);
      if (d > far) [far, index] = [d, i];
    }
    if (far <= toleranceM) continue;
    keep.add(index);
    pieces.push([from, index], [index, to]);
  }
  return line.filter((_, i) => keep.has(i));
}

/** The tour with as much of its line as `fits` accepts. Throws when it is too long even without detail. */
export function fitTour(raw: CatalogTour, fits: (tour: CatalogTour) => boolean): CatalogTour {
  const tour = checkTour(raw, 100_000);
  if (!tour.line) {
    if (fits(tour)) return tour;
  } else {
    if (tour.line.length <= MAX_POINTS && fits(tour)) return tour;
    for (let toleranceM = 1; toleranceM < 1000; toleranceM *= 1.4) {
      const line = simplify(tour.line, toleranceM);
      if (line.length <= MAX_POINTS && fits({ ...tour, line })) return { ...tour, line };
    }
  }
  throw new Error('Texts are too long to be saved');
}

// === GitHub issue ===

export const ISSUE_MARKER = '<!-- tour-data';

export function issueBlock(code: string): string {
  return `${ISSUE_MARKER}\n${code}\n-->`;
}

export const wayFacts = ({ sacGrade, hasGlacier, hasFerrata }: CatalogWay): string[] =>
  [sacGrade > 0 && `T${sacGrade}`, hasGlacier && 'Glacier', hasFerrata && 'Via ferrata'].filter((text) => text !== false);

/** The facts for a person to read, one a line. */
export function describeTour(tour: CatalogTour): string[] {
  const { goal, hut, line } = tour;
  const facts: Array<[string, unknown, string?]> = [
    ['Name', tour.name],
    ['Type', tour.attributes.join(', ')],
    ['Goal', `${goal.lat}, ${goal.lng}, ${goal.elevationM} m`],
    ['Start', tour.startName],
    ['Line', line && `${line.length} points`],
    ['Way', tour.way && wayFacts(tour.way).join(', ')],
    ['Climb', hut?.climbM, ' m'],
    ['Distance', hut?.distanceKm, ' km'],
    ['Drive', hut?.driveH, ' h'],
    ['View', hut?.pano, ' of 3'],
    ['Food', hut?.food, ' of 3'],
    ['Perks', hut?.perks.join(', ')],
    ['Website', hut?.website],
    ['Photo', hut?.photo],
    ['Photo credit', hut?.photoCredit],
  ];
  return facts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([label, value, unit = '']) => `${label}: ${value}${unit}`);
}
