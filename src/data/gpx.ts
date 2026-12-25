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
    .map(
      (pt, i) =>
        `  <wpt lat="${pt.lat.toFixed(6)}" lon="${pt.lng.toFixed(6)}">\n` +
        `    <ele>${pt.elevation.toFixed(1)}</ele>\n` +
        `    <name>${escapeXml(pt.label ?? `WP ${i + 1}`)}</name>\n` +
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

/**
 * Dependency-free GPX 1.1 parser that works identically in Node tests and browsers.
 * Reads <trkpt>, falling back to <rtept>, then <wpt>.
 */
export function parseGpxWaypoints(xml: string): ParsedGpxPoint[] {
  const extract = (tag: string): ParsedGpxPoint[] => {
    const out: ParsedGpxPoint[] = [];
    const blockRe = new RegExp(
      `<${tag}\\b([^>]*?)(?:>([\\s\\S]*?)<\\/${tag}>|\\/>)`,
      'gi'
    );
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(xml)) !== null) {
      const attrs = m[1];
      const body = m[2] ?? '';
      const latM = attrs.match(/\blat\s*=\s*["']([^"']+)["']/i);
      const lonM = attrs.match(/\blon\s*=\s*["']([^"']+)["']/i);
      if (!latM || !lonM) continue;
      const lat = Number(latM[1]);
      const lng = Number(lonM[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

      let elevation: number | undefined;
      const eleM = body.match(/<ele>\s*([^<]+?)\s*<\/ele>/i);
      if (eleM) {
        const eleVal = Number(eleM[1]);
        if (Number.isFinite(eleVal)) elevation = eleVal;
      }

      out.push({ lat, lng, elevation });
    }
    return out;
  };

  const trk = extract('trkpt');
  if (trk.length > 0) return trk;
  const rte = extract('rtept');
  if (rte.length > 0) return rte;
  return extract('wpt');
}
