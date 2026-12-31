import { haversineMeters } from './dem';
import type { TourWaypoint } from '../types';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function exportTourToGpx(
  waypoints: TourWaypoint[],
  name = 'Alps Mountaineering Tour'
): string {
  const safeName = escapeXml(name);
  const created = new Date().toISOString();
  const trkpts = waypoints
    .map(
      (pt) =>
        `      <trkpt lat="${pt.lat.toFixed(6)}" lon="${pt.lng.toFixed(6)}">\n` +
        `        <ele>${pt.elevation.toFixed(1)}</ele>\n` +
        `      </trkpt>`
    )
    .join('\n');

  const wpts = waypoints
    .filter((pt) => pt.label)
    .map(
      (pt) =>
        `  <wpt lat="${pt.lat.toFixed(6)}" lon="${pt.lng.toFixed(6)}">\n` +
        `    <ele>${pt.elevation.toFixed(1)}</ele>\n` +
        `    <name>${escapeXml(pt.label!)}</name>\n` +
        `  </wpt>`
    )
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="recreational-engineering/mountaineering" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <metadata>',
    `    <name>${safeName}</name>`,
    `    <time>${created}</time>`,
    '  </metadata>',
    wpts,
    '  <trk>',
    `    <name>${safeName}</name>`,
    '    <trkseg>',
    trkpts,
    '    </trkseg>',
    '  </trk>',
    '</gpx>',
    '',
  ].join('\n');
}

export interface ParsedGpxPoint {
  lat: number;
  lng: number;
  elevation?: number;
}

export interface GpxTrack {
  points: ParsedGpxPoint[];
  /** Tracks of the file that lie apart from this one. */
  leftOut: number;
}

/** Tracks that go on within this distance belong together, such as the way up and the way down. */
const SAME_WAY_M = 500;

const metersBetween = (a: ParsedGpxPoint, b: ParsedGpxPoint) => haversineMeters(a.lat, a.lng, b.lat, b.lng);

function pointsIn(xml: string, tag: string): ParsedGpxPoint[] {
  const out: ParsedGpxPoint[] = [];
  // Some programs write a prefix, as in <gpx:trkpt>
  const blockRe = new RegExp(`<((?:[\\w.-]+:)?)${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</\\1${tag}>)`, 'gi');
  for (const [, , attrs, body = ''] of xml.matchAll(blockRe)) {
    const lat = Number(attrs.match(/\blat\s*=\s*["']([^"']+)["']/i)?.[1] ?? NaN);
    const lng = Number(attrs.match(/\blon\s*=\s*["']([^"']+)["']/i)?.[1] ?? NaN);
    // Devices write 0, 0 before they know where they are
    if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
      const elevation = Number(body.match(/<(?:[\w.-]+:)?ele>\s*([^<]+?)\s*</i)?.[1] ?? NaN);
      out.push({ lat, lng, elevation: Number.isFinite(elevation) ? elevation : undefined });
    }
    // Routes of Garmin hold the way between two of their points inside the first one
    if (tag === 'rtept') out.push(...pointsIn(body, 'rpt'));
  }
  return out;
}

/** The tracks of a GPX 1.0 or 1.1 file, else its routes, else its waypoints as one line. */
function linesIn(xml: string): ParsedGpxPoint[][] {
  for (const [parent, tag] of [['trk', 'trkpt'], ['rte', 'rtept']]) {
    const blocks = xml.match(new RegExp(`<((?:[\\w.-]+:)?)${parent}\\b[^>]*>[\\s\\S]*?</\\1${parent}>`, 'gi')) ?? [];
    const lines = blocks.map((block) => pointsIn(block, tag)).filter((points) => points.length > 0);
    if (lines.length > 0) return lines;
  }
  const waypoints = pointsIn(xml, 'wpt');
  return waypoints.length > 0 ? [waypoints] : [];
}

/** The longest way in a GPX file. Works the same in tests and browsers. */
export function parseGpxTrack(xml: string): GpxTrack {
  const ways: Array<{ points: ParsedGpxPoint[]; lengthM: number; tracks: number }> = [];
  const lines = linesIn(xml);
  for (const line of lines) {
    let lengthM = 0;
    for (let i = 1; i < line.length; i++) lengthM += metersBetween(line[i - 1], line[i]);
    const last = ways.at(-1);
    if (last && metersBetween(last.points[last.points.length - 1], line[0]) <= SAME_WAY_M) {
      last.points = last.points.concat(line);
      last.lengthM += lengthM;
      last.tracks++;
    } else ways.push({ points: line, lengthM, tracks: 1 });
  }
  if (ways.length === 0) return { points: [], leftOut: 0 };
  const longest = ways.reduce((a, b) => (b.lengthM > a.lengthM ? b : a));
  // Without a barometer some programs write a height of 0 everywhere
  const hasHeights = longest.points.some((p) => p.elevation);
  return {
    points: hasHeights ? longest.points : longest.points.map((p) => ({ ...p, elevation: undefined })),
    leftOut: lines.length - longest.tracks,
  };
}

const M_PER_DEG = 111_195;

/**
 * Leaves out points that lie on the line between others (Douglas-Peucker), up to `toleranceM` beside,
 * above or below it. When too many are left, the tolerance grows.
 */
export function thinTrack(points: ParsedGpxPoint[], maxPoints = 1000, toleranceM = 3): ParsedGpxPoint[] {
  if (points.length < 3) return points;
  const perLng = M_PER_DEG * Math.cos((points[0].lat * Math.PI) / 180);
  const at = points.map((p) => [p.lng * perLng, p.lat * M_PER_DEG, p.elevation ?? 0]);
  /** Tolerance from which on a point is left out. */
  const needed = new Float64Array(points.length);
  needed[0] = needed[points.length - 1] = Infinity;
  const open: Array<[number, number, number]> = [[0, points.length - 1, Infinity]];
  while (open.length > 0) {
    const [from, to, limit] = open.pop()!;
    const [a, b] = [at[from], at[to]];
    const d = b.map((v, k) => v - a[k]);
    const length2 = d[0] ** 2 + d[1] ** 2 + d[2] ** 2;
    let far = -1;
    let most = -1;
    for (let i = from + 1; i < to; i++) {
      const p = at[i];
      const along = (p[0] - a[0]) * d[0] + (p[1] - a[1]) * d[1] + (p[2] - a[2]) * d[2];
      const t = length2 > 0 ? Math.min(1, Math.max(0, along / length2)) : 0;
      const off = Math.hypot(p[0] - a[0] - t * d[0], p[1] - a[1] - t * d[1], p[2] - a[2] - t * d[2]);
      if (off > most) [far, most] = [i, off];
    }
    if (far < 0) continue;
    needed[far] = Math.min(limit, most);
    open.push([from, far, needed[far]], [far, to, needed[far]]);
  }
  const atMost = [...needed].sort((a, b) => b - a)[maxPoints] ?? 0;
  const tolerance = Math.max(toleranceM, atMost);
  return points.filter((_, i) => needed[i] > tolerance);
}
