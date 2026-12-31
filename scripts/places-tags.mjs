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
  const note = tags.description?.trim();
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

/** The same area can be closed for a time and have a duty to stay on the paths for the rest of the year. */
export function readZones(tags) {
  const zone = readZone(tags);
  const onPaths = zone?.rule === 'paths' && readConditional(tags['access:onroad:conditional']);
  if (!onPaths) return zone ? [zone] : [];
  const { season, periods, ...base } = zone;
  return [{ ...base, ...onPaths }, zone];
}

export function readHut(tags) {
  if (!/^(alpine_hut|wilderness_hut)$/.test(tags.tourism ?? '')) return null;
  const name = tags.name ?? tags['name:de'] ?? tags['name:it'] ?? tags['name:fr'];
  if (!name || tags.disused === 'yes' || tags.access === 'private' || tags.access === 'no') return null;
  const hut = { name, kind: tags.tourism === 'alpine_hut' ? 'hut' : 'shelter' };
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

/** Douglas-Peucker in metres, rounded to about a metre. Null when nothing is left of the area. */
export function simplifyRing(ring) {
  const mLng = 111_320 * Math.cos((ring[0][1] * Math.PI) / 180);
  const keep = new Uint8Array(ring.length);
  const far = ring.reduce((best, p, i) => {
    const d = Math.hypot((p[0] - ring[0][0]) * mLng, (p[1] - ring[0][1]) * 111_320);
    return d > best[0] ? [d, i] : best;
  }, [0, 0])[1];
  keep[0] = keep[far] = keep[ring.length - 1] = 1;
  const stack = [[0, far], [far, ring.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [dx, dy] = [(ring[b][0] - ring[a][0]) * mLng, (ring[b][1] - ring[a][1]) * 111_320];
    const len2 = dx * dx + dy * dy;
    let worst = TOLERANCE_M;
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
  const out = ring.filter((_, i) => keep[i]).map(([lng, lat]) => [+lng.toFixed(5), +lat.toFixed(5)]);
  return out.length >= 4 ? out : null;
}
