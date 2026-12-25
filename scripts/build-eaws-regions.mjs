import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = resolve(__dirname, '../src/data/eaws-alps-regions.json');

const REGION_CODES = [
  'CH',
  'AT-02',
  'AT-03',
  'AT-04',
  'AT-05',
  'AT-06',
  'AT-07',
  'AT-08',
  'DE-BY',
  'FR',
  'IT-21',
  'IT-23',
  'IT-25',
  'IT-25-SO-LI',
  'IT-32-BZ',
  'IT-32-TN',
  'IT-34',
  'IT-36',
  'SI',
];

// Alpine arc bounding box: [minLng, minLat, maxLng, maxLat]
const ALPS_BBOX = [4.5, 43.5, 17.5, 48.5];
const SIMPLIFY_TOLERANCE = 0.0015;
const COORD_PRECISION = 10000; // 4 decimals (~11m)

function roundCoord(val) {
  return Math.round(val * COORD_PRECISION) / COORD_PRECISION;
}

function perpDistSq(p, a, b) {
  let x = a[0];
  let y = a[1];
  let dx = b[0] - x;
  let dy = b[1] - y;

  if (dx !== 0 || dy !== 0) {
    const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) {
      x = b[0];
      y = b[1];
    } else if (t > 0) {
      x += dx * t;
      y += dy * t;
    }
  }

  dx = p[0] - x;
  dy = p[1] - y;
  return dx * dx + dy * dy;
}

function simplifyDP(points, sqTolerance) {
  if (points.length <= 2) return points;

  const stack = [[0, points.length - 1]];
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  while (stack.length > 0) {
    const [first, last] = stack.pop();
    let maxDist = 0;
    let index = -1;

    for (let i = first + 1; i < last; i++) {
      const dist = perpDistSq(points[i], points[first], points[last]);
      if (dist > maxDist) {
        maxDist = dist;
        index = i;
      }
    }

    if (maxDist > sqTolerance && index !== -1) {
      keep[index] = 1;
      if (index - first > 1) stack.push([first, index]);
      if (last - index > 1) stack.push([index, last]);
    }
  }

  const out = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

function simplifyRing(ring, sqTolerance) {
  if (!Array.isArray(ring) || ring.length < 4) return null;

  const simplified = simplifyDP(ring, sqTolerance).map(([lng, lat]) => [
    roundCoord(lng),
    roundCoord(lat),
  ]);

  // Deduplicate consecutive identical points
  const deduped = [];
  for (const pt of simplified) {
    const prev = deduped[deduped.length - 1];
    if (!prev || prev[0] !== pt[0] || prev[1] !== pt[1]) {
      deduped.push(pt);
    }
  }

  if (deduped.length < 3) return null;

  const first = deduped[0];
  const last = deduped[deduped.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    deduped.push([first[0], first[1]]);
  }

  return deduped.length >= 4 ? deduped : null;
}

function computeGeometryBbox(geometry) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const visitRing = (ring) => {
    for (const [x, y] of ring) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  };

  if (geometry.type === 'Polygon') {
    for (const ring of geometry.coordinates) visitRing(ring);
  } else if (geometry.type === 'MultiPolygon') {
    for (const poly of geometry.coordinates) {
      for (const ring of poly) visitRing(ring);
    }
  }

  return [minX, minY, maxX, maxY];
}

function bboxesIntersect(a, b) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function simplifyGeometry(geometry, sqTolerance) {
  if (!geometry) return null;

  if (geometry.type === 'Polygon') {
    const rings = geometry.coordinates
      .map((r) => simplifyRing(r, sqTolerance))
      .filter(Boolean);
    if (rings.length === 0) return null;
    return { type: 'Polygon', coordinates: rings };
  }

  if (geometry.type === 'MultiPolygon') {
    const polys = geometry.coordinates
      .map((poly) => poly.map((r) => simplifyRing(r, sqTolerance)).filter(Boolean))
      .filter((rings) => rings.length > 0);
    if (polys.length === 0) return null;
    return { type: 'MultiPolygon', coordinates: polys };
  }

  return null;
}

async function fetchRegion(code) {
  const url = `https://gitlab.com/eaws/eaws-regions/-/raw/master/public/micro-regions/${code}_micro-regions.geojson.json`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'mountaineering-alps-map/0.1 (build-eaws-regions)' },
  });
  if (!res.ok) {
    throw new Error(`${code}: HTTP ${res.status}`);
  }
  return res.json();
}

async function main() {
  const sqTolerance = SIMPLIFY_TOLERANCE * SIMPLIFY_TOLERANCE;
  const seenIds = new Set();
  const outputFeatures = [];
  const counts = {};

  const results = await Promise.allSettled(REGION_CODES.map((code) => fetchRegion(code).then((data) => ({ code, data }))));

  for (const result of results) {
    if (result.status !== 'fulfilled') {
      console.warn(`Skipped region: ${result.reason}`);
      continue;
    }

    const { code, data } = result.value;
    let kept = 0;

    for (const feature of data.features ?? []) {
      const props = feature.properties ?? {};
      if (props.end_date) continue;

      const id = props.id ?? props.regionID;
      if (!id || seenIds.has(id)) continue;

      const rawBbox = computeGeometryBbox(feature.geometry);
      if (!bboxesIntersect(rawBbox, ALPS_BBOX)) continue;

      const geometry = simplifyGeometry(feature.geometry, sqTolerance);
      if (!geometry) continue;

      const bbox = computeGeometryBbox(geometry).map(roundCoord);
      seenIds.add(id);

      const outProps = {
        id,
        regionGroup: code === 'IT-25-SO-LI' ? 'IT-25' : code,
        bbox,
      };
      if (typeof props.name === 'string' && props.name.trim()) {
        outProps.name = props.name.trim();
      }

      outputFeatures.push({
        type: 'Feature',
        properties: outProps,
        geometry,
      });
      kept++;
    }

    counts[code] = kept;
  }

  const fc = {
    type: 'FeatureCollection',
    name: 'eaws-alps-regions',
    license: 'CC0-1.0',
    source: 'https://gitlab.com/eaws/eaws-regions',
    features: outputFeatures,
  };

  await mkdir(dirname(OUTPUT_PATH), { recursive: true });
  const json = JSON.stringify(fc);
  await writeFile(OUTPUT_PATH, json, 'utf8');

  const sizeKb = (Buffer.byteLength(json, 'utf8') / 1024).toFixed(1);
  console.log(`Wrote ${outputFeatures.length} active Alpine micro-regions to ${OUTPUT_PATH} (${sizeKb} KB)`);
  console.log('Counts per region:', counts);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
