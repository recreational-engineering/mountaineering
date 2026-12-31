/**
 * Writes public/huts/catalog.json from huts-source.json, with places and routes from the trail network
 * that comes with the app. Run it from the root of the repository:
 *   node scripts/build-hut-catalog/build.mjs
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'vite';

/** Huts whose usual route is not the one that the rules below would take, by name of the start. */
const STARTS = {
  // The numbers of the source fit only a detour from Griesen. Its distance looks like there and back.
  Höllentalangerhütte: 'Hammersbach',
  // Without the grade 5 path from Bayerwald
  'Tegernseer Hütte': 'Kreuth-Glashütte, Forsthaus',
};
/** Huts without a line, because the network does not know their usual route. */
const NO_LINE = {
  Seethalerhütte: 'from the cable car',
  Simonyhütte: 'from the cable car',
  Muttseehütte: 'from the cable car',
  'Monte Rosa Hütte': 'from the mountain railway',
  'Oberwalder Hütte': 'only a via ferrata with 340 m of descent, that ends 120 m from the hut',
};
const MAX_CLIMB_ERROR = 0.25;
const MAX_DISTANCE_ERROR = 0.4;
const TOLERANCE_M = 8;

const MUNICH = { name: 'Munich', lng: 11.5755, lat: 48.1374 };

const buffer = (path) => {
  const data = readFileSync(path);
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
};

const slug = (name) =>
  name
    .toLowerCase()
    .replace(/[äöü]/g, (c) => ({ ä: 'ae', ö: 'oe', ü: 'ue' })[c])
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Douglas-Peucker with the elevation as third dimension, so that the climb stays. */
function simplify(line) {
  const k = 111_320 * Math.cos((line[0][1] * Math.PI) / 180);
  const points = line.map(([lng, lat, ele]) => [lng * k, lat * 111_320, ele]);
  const gap = (p, a, b) => {
    const d = b.map((v, i) => v - a[i]);
    const l2 = d.reduce((sum, v) => sum + v * v, 0);
    const t = l2 && Math.min(1, Math.max(0, d.reduce((sum, v, i) => sum + v * (p[i] - a[i]), 0) / l2));
    return Math.hypot(...p.map((v, i) => v - a[i] - t * d[i]));
  };
  const keep = new Set([0, line.length - 1]);
  const split = (from, to) => {
    let far = 0;
    let at = -1;
    for (let i = from + 1; i < to; i++) {
      const d = gap(points[i], points[from], points[to]);
      if (d > far) [far, at] = [d, i];
    }
    if (far <= TOLERANCE_M) return;
    keep.add(at);
    split(from, at);
    split(at, to);
  };
  split(0, line.length - 1);
  return line
    .filter((_, i) => keep.has(i))
    .map(([lng, lat, ele]) => [+lng.toFixed(5), +lat.toFixed(5), Math.round(ele)]);
}

/** The route that fits the numbers of the source best, else the best one of the app. */
function choose(name, plans, climbM, distanceKm) {
  if (STARTS[name]) {
    const plan = plans.find((p) => p.start.name === STARTS[name]);
    if (!plan) throw new Error(`${name}: no route from ${STARTS[name]} any more`);
    return { plan, why: 'set by hand' };
  }
  if (!climbM || !distanceKm) return { plan: plans[0], why: 'no numbers' };
  const [best] = plans
    .map((plan) => ({
      plan,
      climb: Math.abs(plan.ascentM / climbM - 1),
      distance: Math.abs(plan.distanceM / 1000 / distanceKm - 1),
    }))
    .filter((r) => r.climb <= MAX_CLIMB_ERROR && r.distance <= MAX_DISTANCE_ERROR)
    // Routes over another ridge lose
    .map((r) => ({ ...r, error: r.climb + r.distance + r.plan.descentM / r.plan.ascentM / 2 }))
    .sort((a, b) => a.error - b.error);
  return best ? { plan: best.plan, why: 'fits' } : { plan: plans[0], why: 'NO FIT, best of the app' };
}

const vite = await createServer({
  server: { middlewareMode: true, watch: null, ws: false },
  appType: 'custom',
  logLevel: 'error',
});
try {
  const { loadGoals, searchGoals } = await vite.ssrLoadModule('/src/data/goal-search.ts');
  const { TrailNetwork } = await vite.ssrLoadModule('/src/tour/trail-network.ts');
  const { DriveTimes } = await vite.ssrLoadModule('/src/tour/drive-time.ts');
  await loadGoals(async () => buffer('public/trails/goals.bin'));
  const drives = new DriveTimes(async () => buffer('public/drive/roads.bin'));
  drives.setHome(MUNICH);
  await drives.prepare('2027-07-03');
  const network = new TrailNetwork(async (x, y) => {
    const path = `public/trails/${x}/${y}.bin`;
    return existsSync(path) ? buffer(path) : null;
  });

  const { columns, rows } = JSON.parse(readFileSync(new URL('huts-source.json', import.meta.url), 'utf8'));
  const tours = [];
  for (const row of rows) {
    const { name, altitudeM, photo, photoCredit, ...facts } = Object.fromEntries(columns.map((c, i) => [c, row[i]]));
    const [goal] = (await searchGoals(name)).filter(
      (g) => g.kind === 'hut' && (altitudeM === null || Math.abs(g.elevationM - altitudeM) <= 60)
    );
    if (!goal) throw new Error(`${name}: not in the goal list`);
    const tour = {
      id: slug(name),
      name,
      attributes: ['hike', 'hut', ...(facts.perks.includes('Lake') ? ['lake'] : [])],
      goal: { lng: +goal.lng.toFixed(5), lat: +goal.lat.toFixed(5), elevationM: goal.elevationM },
      hut: { ...facts, altitudeM: altitudeM ?? goal.elevationM, ...(photo && { photo }), ...(photoCredit && { photoCredit }) },
    };
    const found = [name, `${goal.name} (${goal.subtitle}, ${goal.elevationM})`];
    if (NO_LINE[name]) {
      found.push('-', `${facts.climbM} / ${facts.distanceKm}`, '-', NO_LINE[name]);
    } else {
      const plans = await network.routesTo(goal, {
        season: 'summer',
        max: 12,
        driveMinutes: (lng, lat) => drives.minutes(lng, lat),
      });
      const { plan, why } = choose(name, plans, facts.climbM, facts.distanceKm);
      tour.line = simplify(plan.line);
      if (plan.start.name) tour.startName = plan.start.name;
      tour.isOutAndBack = plan.isOutAndBack;
      tour.way = { sacGrade: plan.sacGrade, hasGlacier: plan.hasGlacier, hasFerrata: plan.hasFerrata };
      const { start } = plan;
      found.push(
        `${start.name} (${start.elevationM}; ${start.lat.toFixed(4)}, ${start.lng.toFixed(4)})`,
        `${facts.climbM} / ${facts.distanceKm}`,
        `${Math.round(plan.ascentM)} / ${(plan.distanceM / 1000).toFixed(1)}`,
        why
      );
    }
    console.log(found.join(' | '));
    tours.push(tour);
  }
  const lines = tours.map((t) => JSON.stringify(t)).join(',\n');
  writeFileSync('public/huts/catalog.json', `{"version":1,"tours":[\n${lines}\n]}\n`);
} finally {
  await vite.close();
}
