/** Reads the OpenStreetMap tags of closed areas and huts, for scripts/build-places.mjs. */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const LAST_DAY = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * Yearly periods in "Dec 1 - Apr 30; Nov-Jan" as [[1201, 430], [1101, 131]], month × 100 + day.
 * Null when anything else is in there, such as an hour or a day of the week.
 */
export function readPeriods(text) {
  const periods = [];
  for (const part of text.replace(/[()]/g, '').split(/[,;]/)) {
    const m = /^\s*([a-z]{3})[a-z]*\.?\s*(\d{1,2})?\s*(?:[-–]\s*(?:([a-z]{3})[a-z]*\.?\s*)?(\d{1,2})?\s*)?$/i.exec(part);
    if (!m) return null;
    const from = MONTHS.indexOf(m[1].toLowerCase());
    const isRange = /[-–]/.test(part);
    const to = m[3] ? MONTHS.indexOf(m[3].toLowerCase()) : from;
    if (from < 0 || to < 0 || (isRange && !m[3] && !m[4])) return null;
    const first = Number(m[2] ?? 1);
    const last = Number(m[4] ?? (isRange || !m[2] ? LAST_DAY[to] : m[2]));
    if (first < 1 || first > 31 || last < 1 || last > 31) return null;
    periods.push([(from + 1) * 100 + first, (to + 1) * 100 + last]);
  }
  return periods.length > 0 ? periods : null;
}

const RULES = { no: 'closed', discouraged: 'avoid' };
const WINTER_TITLE = /wald[- ]?wild|wild(schutz|schon|ruhe|einstand)|ruhe(zone|bereich)|schongebiet|tranquil|quiétude|rispetto|mirn[ae] (cona|obm)/i;
const IS_WATER = /trockenfallen|seamark/i;

/** "no @ (Dec 1 - Apr 30)" as its rule and periods. Null if it is not about whole days. */
function readConditional(value) {
  const m = /^\s*(no|discouraged)\s*@\s*(.+)$/i.exec(value ?? '');
  const periods = m && readPeriods(m[2]);
  return periods ? { rule: RULES[m[1].toLowerCase()], periods } : null;
}

/**
 * An area where people on foot or on skis must or should not go: `rule` is "closed", "avoid"
 * (a request) or "paths" (stay on the paths), `periods` the time of the year, missing if all year.
 * Null for any other protected area.
 */
export function readZone(tags) {
  const isArea =
    /^(protected_area|national_park)$/.test(tags.boundary ?? '') || tags.leisure === 'nature_reserve' || tags.protection_title;
  if (!isArea || Object.entries(tags).some(([k, v]) => IS_WATER.test(k) || (k === 'description' && IS_WATER.test(v)))) return null;

  const title = [tags.name, tags.protection_title, tags.description].filter(Boolean).join(' ');
  const isWildlifeZone = WINTER_TITLE.test(title);
  const base = { name: tags.name ?? tags.protection_title };
  if (tags.website && /^https?:/.test(tags.website)) base.website = tags.website;

  // Such as a ski route that stays open. Requests only repeat what the rule says
  const note = (tags.description ?? tags['note:regulation'])?.trim();
  if (note && tags.access !== 'discouraged' && !/^discouraged/.test(tags['access:conditional'] ?? '')) base.note = note;

  for (const key of ['ski', 'foot', 'access']) {
    const found = readConditional(tags[`${key}:conditional`]);
    if (found) return { ...base, ...found };
  }
  const offroad = readConditional(tags['access:offroad:conditional'] ?? tags['foot:offroad:conditional']);
  if (offroad) return { ...base, rule: offroad.rule === 'closed' ? 'paths' : 'avoid', periods: offroad.periods };

  // These protect game in the snow, also where the map names no season
  const isWinterZone = tags.seasonal === 'winter' || /wald[- ]?wild|wild(ruhe|schon)/i.test(title);
  const winter = isWinterZone ? { season: 'winter' } : {};
  const foot = tags.foot ?? tags.hiking;
  // Whole reserves carry access=no for vehicles although paths lead through them
  if (foot === 'no' || (!foot && tags.access === 'no' && (isWildlifeZone || winter.season))) return { ...base, rule: 'closed', ...winter };
  if ((foot ?? tags.access) === 'discouraged') return { ...base, rule: 'avoid', ...winter };
  if (/^(no|discouraged)$/.test(tags['access:offroad'] ?? tags['foot:offroad'] ?? '') || /wegegebot/i.test(title)) {
    return { ...base, rule: 'paths', ...winter };
  }
  return isWildlifeZone && !/^(yes|designated|permissive)$/.test(foot ?? tags.access ?? '')
    ? { ...base, rule: 'avoid', ...winter }
    : null;
}

const IS_RESERVE = /natur(schutz|wald|reserv)|réserve|riserva|biotop|rezervat|parc national|parco nazionale|nationalpark|bannwald|sonderschutz|(flach|hoch)moor|\boasi\b/i;
const IS_NO_RESERVE = new RegExp(
  [
    'landschafts(schutz|teil)|natur(denkmal|gebilde)|monument|geomorph|spomenik|wasserschutz|local|örtliches',
    "adhésion|parc naturel|parco (?!(nazionale|naturale))|parco locale|\\bplis\\b|park prirode|national forest|landscape|tájvédelmi|chráněná krajinná|chránená krajinná|maritim",
    'biosphären(?!.*kernzone)|réserve de biosphère(?!.*centrale)',
  ].join('|'),
  'i'
);

/** Nature reserves and national parks, not the wide landscape protection areas and nature parks. */
export function isReserve(tags) {
  if (tags.lfu_id) return true;
  const isNatureReserve = tags.leisure === 'nature_reserve';
  if (!isNatureReserve && !/^(protected_area|national_park)$/.test(tags.boundary ?? '')) return false;
  const title = [tags.name, tags.protection_title, tags.designation].filter(Boolean).join(' ');
  // Tirol calls some of its large reserves "Ruhegebiet"
  if (/naturschutzgebiet|ruhegebiet|réserve naturelle|riserva naturale/i.test(title)) return true;
  // Game parks, and the small numbered biotopes of single towns
  if (/wildpark|gehege/i.test(title) || /^biotope?( \d+\w?)?$/i.test(tags.name ?? '')) return false;
  if (IS_NO_RESERVE.test(title) || Object.keys(tags).some((k) => IS_WATER.test(k))) return false;
  const isStrict = /^(1[ab]?|2|3|4)$/.test(tags.protect_class ?? '');
  // The nature park Karwendel is a reserve for the most part, and says so with its class. Most others are not
  if (/natur-?park/i.test(title)) return isStrict;
  return isNatureReserve || tags.boundary === 'national_park' || isStrict || IS_RESERVE.test(title);
}

/** The same area can be closed for a time and have a duty to stay on the paths for the rest of the year. */
export function readZones(tags) {
  // Snow sports are forbidden away from marked pistes and routes
  if (tags.bafu_rule === 'R170') {
    const note = 'Snow sports only on marked pistes and routes. Dogs on a leash.';
    return [{ name: tags.name, website: tags.website, note, rule: 'paths', season: 'winter' }];
  }
  const zone = readZone(tags);
  const website = /^https?:/.test(tags.website ?? '') ? { website: tags.website } : {};
  const reserve = isReserve(tags) ? [{ name: tags.name ?? tags.protection_title, ...website, rule: 'reserve' }] : [];
  if (!zone) return reserve;
  // A rule for a part of the year does not end the reserve
  const isSeasonal = zone.periods || zone.season;
  const isOnlyForGame = WINTER_TITLE.test([tags.name, tags.protection_title].join(' ')) || /empfehlung/i.test(tags.protection_title ?? '');
  const rest = isSeasonal && !isOnlyForGame ? reserve : [];
  const onPaths = zone.rule === 'paths' && readConditional(tags['access:onroad:conditional']);
  if (!onPaths) return [zone, ...rest];
  const { season, periods, ...base } = zone;
  return [{ ...base, ...onPaths }, zone, ...rest];
}

const plainName = (name) => (name ?? '').toLowerCase().replace(/naturschutzgebiet|\bnsg\b|[^\p{L}]/gu, '');

/** The official reserve that an area of OpenStreetMap stands for, by its number or by name and place. */
export function matchOfficial(official, tags, geometry) {
  if (!isReserve(tags) || !/Polygon$/.test(geometry.type)) return undefined;
  const byNumber = official.find((o) => o.tags.lfu_id === tags['ref:DE-BY']);
  if (byNumber) return byNumber;
  const name = plainName(tags.name);
  return official.find((o) => name && plainName(o.tags.name) === name && sharedBox(o.geometry, geometry) > 0.5);
}

/** How much of the box around `b` lies in the box around `a`. A reserve can go on across the border under the same name. */
function sharedBox(a, b) {
  const [p, q] = [a, b].map(({ type, coordinates }) => {
    const points = coordinates.flat(type === 'Polygon' ? 1 : 2);
    return [0, 1].map((axis) => points.map((c) => c[axis])).map((v) => [v.reduce((m, x) => Math.min(m, x)), v.reduce((m, x) => Math.max(m, x))]);
  });
  const [w, h] = [0, 1].map((i) => Math.max(0, Math.min(p[i][1], q[i][1]) - Math.max(p[i][0], q[i][0])));
  return (w * h) / ((q[0][1] - q[0][0]) * (q[1][1] - q[1][0]));
}

function isInArea(polygons, [lng, lat]) {
  let isInside = false;
  // Holes turn it back
  for (const ring of polygons.flat()) {
    for (let i = 1; i < ring.length; i++) {
      const [[x1, y1], [x2, y2]] = [ring[i - 1], ring[i]];
      if (y1 > lat !== y2 > lat && lng < ((x2 - x1) * (lat - y1)) / (y2 - y1) + x1) isInside = !isInside;
    }
  }
  return isInside;
}

/** Marks restricted areas that lie within others that hold all year. They would only darken the map. */
export function markInside(zones) {
  const items = zones
    .filter((zone) => zone.rule !== 'closed')
    .map((zone) => {
      const points = zone.polygons.flat(2);
      const [xs, ys] = [0, 1].map((axis) => points.map((p) => p[axis]));
      const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const isAllYear = !zone.periods && !zone.season;
      return { zone, box, isAllYear, size: (box[2] - box[0]) * (box[3] - box[1]) };
    })
    .sort((a, b) => Number(b.isAllYear) - Number(a.isAllYear) || b.size - a.size);
  const drawn = [];
  for (const { zone, box: [w, s, e, n], isAllYear } of items) {
    const others = drawn.filter((o) => o.box[0] < e && o.box[2] > w && o.box[1] < n && o.box[3] > s);
    const spots = Array.from({ length: 900 }, (_, i) => [w + ((e - w) * ((i % 30) + 0.5)) / 30, s + ((n - s) * (Math.floor(i / 30) + 0.5)) / 30]);
    const own = others.length > 0 ? spots.filter((spot) => isInArea(zone.polygons, spot)) : [];
    const covered = own.filter((spot) => others.some((o) => isInArea(o.zone.polygons, spot)));
    if (own.length > 0 && covered.length >= 0.97 * own.length) zone.inside = true;
    else if (isAllYear) drawn.push({ zone, box: [w, s, e, n] });
  }
}

/** Huts with a host, and simple ones to sleep in. Many bivouacs only carry shelter_type=basic_hut. */
export function readHut(tags) {
  const isShelter = tags.tourism === 'wilderness_hut' || (!tags.tourism && tags.shelter_type === 'basic_hut');
  if (tags.tourism !== 'alpine_hut' && !isShelter) return null;
  const name = tags.name ?? tags['name:de'] ?? tags['name:it'] ?? tags['name:fr'];
  if (!name || tags.disused === 'yes' || tags.access === 'private' || tags.access === 'no') return null;
  const hut = { name, kind: isShelter ? 'shelter' : 'hut' };
  const ele = Math.round(parseFloat(tags.ele));
  if (ele > 0) hut.ele = ele;
  const beds = parseInt(tags['capacity:beds'] ?? tags.beds ?? tags.capacity, 10);
  if (beds > 0) hut.beds = beds;
  const winter = tags.winter_room ?? tags['alpine_hut:winter_room'] ?? tags.winterroom;
  if (winter) hut.winterRoom = winter === 'no' ? 'no' : 'yes';
  const winterBeds = parseInt(tags['winter_room:capacity'] ?? tags['capacity:winter_room'], 10);
  if (winterBeds > 0) Object.assign(hut, { winterRoom: 'yes', winterBeds });
  const hours = tags.opening_hours ?? tags['opening_hours:seasonal'];
  if (hours) hut.hours = hours;
  const phone = tags.phone ?? tags['contact:phone'] ?? tags['contact:mobile'];
  if (phone) hut.phone = phone.split(';')[0].trim();
  const website = tags.website ?? tags['contact:website'] ?? tags.url;
  if (website && /^https?:\/\//.test(website)) hut.website = website;
  return hut;
}

const TOLERANCE_M = 8;

/** Null when nothing is left of the area. */
export function simplifyRing(ring, toleranceM = TOLERANCE_M) {
  const mLng = 111_320 * Math.cos((ring[0][1] * Math.PI) / 180);
  const far = ring.reduce((best, p, i) => {
    const d = Math.hypot((p[0] - ring[0][0]) * mLng, (p[1] - ring[0][1]) * 111_320);
    return d > best[0] ? [d, i] : best;
  }, [0, 0])[1];
  const out = simplify(ring, [0, far, ring.length - 1], toleranceM);
  return out.length >= 4 ? out : null;
}

export const simplifyLine = (line) => simplify(line, [0, line.length - 1], TOLERANCE_M);

/** Douglas-Peucker in metres between points that stay, rounded to about a metre. */
function simplify(ring, fixed, toleranceM) {
  const mLng = 111_320 * Math.cos((ring[0][1] * Math.PI) / 180);
  const keep = new Uint8Array(ring.length);
  for (const i of fixed) keep[i] = 1;
  const stack = fixed.slice(1).map((to, i) => [fixed[i], to]);
  while (stack.length) {
    const [a, b] = stack.pop();
    const [dx, dy] = [(ring[b][0] - ring[a][0]) * mLng, (ring[b][1] - ring[a][1]) * 111_320];
    const len2 = dx * dx + dy * dy;
    let worst = toleranceM;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = [(ring[i][0] - ring[a][0]) * mLng, (ring[i][1] - ring[a][1]) * 111_320];
      const t = len2 ? Math.max(0, Math.min(1, (px * dx + py * dy) / len2)) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > worst) [worst, at] = [d, i];
    }
    if (at < 0) continue;
    keep[at] = 1;
    stack.push([a, at], [at, b]);
  }
  return ring.filter((_, i) => keep[i]).map(([lng, lat]) => [+lng.toFixed(5), +lat.toFixed(5)]);
}

/** Winter rooms with an entry of their own belong to the hut beside them. */
const WINTER_ROOM = /winter(raum|lager)|biwakraum|local d'hiver|refuge d'hiver|locale invernale/i;
const metresApart = (a, b) => Math.hypot((a.lng - b.lng) * 76_000, (a.lat - b.lat) * 111_320);

/** One entry per hut. It is often mapped twice, as a building and as a point: the one with more details stays. */
export function mergeHuts(entries) {
  const details = (hut) => Object.keys(hut).length;
  const kept = [];
  const cells = new Map();
  for (const hut of entries.map((h) => ({ ...h })).sort((a, b) => details(b) - details(a) || a.lng - b.lng)) {
    const [cx, cy] = [Math.floor(hut.lng / 0.002), Math.floor(hut.lat / 0.002)];
    const near = [-1, 0, 1].flatMap((dx) => [-1, 0, 1].flatMap((dy) => cells.get(`${cx + dx},${cy + dy}`) ?? []));
    if (near.some((h) => h.name === hut.name)) continue;
    kept.push(hut);
    const key = `${cx},${cy}`;
    cells.set(key, [...(cells.get(key) ?? []), hut]);
  }
  for (const room of kept.filter((h) => WINTER_ROOM.test(h.name))) {
    const hut = kept.find((h) => h.kind === 'hut' && !WINTER_ROOM.test(h.name) && metresApart(h, room) < 150);
    if (!hut) continue;
    hut.winterRoom = 'yes';
    if (room.beds) hut.winterBeds ??= room.beds;
    kept.splice(kept.indexOf(room), 1);
  }
  return kept.sort((a, b) => a.lng - b.lng || a.lat - b.lat);
}
