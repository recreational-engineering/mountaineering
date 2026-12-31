/**
 * Reads what weather stations measured, for scripts/build-stations.mjs. Every reader returns stations
 * with the newest reading of each value: `snow` and `change24` (of the snow height) and `new24` in cm,
 * `temp` in °C, `wind` and `gust` in km/h, `dir` in degrees, `at` in UTC.
 */

const HOUR = 3_600_000;
const MAX_AGE = 6 * HOUR;
/** Observers read these stakes once in the morning. */
const MAX_AGE_BY_HAND = 30 * HOUR;

/** Outside of these a sensor is broken. */
const LIMITS = { snow: [0, 1000], change24: [-200, 200], new24: [0, 200], temp: [-50, 45], wind: [0, 250], gust: [0, 350], dir: [0, 360] };

const kmh = (metresPerSecond) => (typeof metresPerSecond === 'number' ? metresPerSecond * 3.6 : null);

/** The station with rounded values that can be true. Null without any. */
function finish(place, values, time) {
  const kept = {};
  for (const [key, [min, max]] of Object.entries(LIMITS)) {
    const v = values[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) continue;
    kept[key] = key === 'temp' ? Math.round(v * 10) / 10 + 0 : Math.round(v) + 0;
  }
  if (kept.wind === undefined) delete kept.dir;
  if (kept.snow === undefined && kept.temp === undefined && kept.wind === undefined) return null;
  const { lng, lat, ele } = place;
  return { ...place, lng: +lng.toFixed(5), lat: +lat.toFixed(5), ele: Math.round(ele), at: new Date(time).toISOString(), ...kept };
}

const isFresh = (time, now, maxAge) => now - time <= maxAge && time - now < HOUR;

/** Automatic stations of the SLF: a value every 30 minutes for the last 24 hours. */
export function readSlf(stations, measurements, now) {
  const rows = new Map();
  for (const m of measurements) {
    if (!rows.has(m.station_code)) rows.set(m.station_code, []);
    rows.get(m.station_code).push({ ...m, time: Date.parse(m.measure_date) });
  }
  return stations.flatMap((s) => {
    const all = (rows.get(s.code) ?? []).sort((a, b) => b.time - a.time);
    const fresh = all.filter((r) => isFresh(r.time, now, MAX_AGE));
    const last = (key) => fresh.find((r) => typeof r[key] === 'number');
    const snow = last('HS');
    const wind = last('VW_30MIN_MEAN');
    const time = (snow ?? wind ?? last('TA_30MIN_MEAN'))?.time;
    if (!time) return [];
    // The service covers a little less than 24 hours
    const before = snow && all.filter((r) => typeof r.HS === 'number' && snow.time - r.time >= 22.5 * HOUR).at(-1);
    const station = finish(
      { id: `slf-${s.code}`, source: 'slf', name: s.label, lng: s.lon, lat: s.lat, ele: s.elevation },
      {
        snow: snow && Math.max(0, snow.HS),
        change24: before && snow.HS - before.HS,
        temp: last('TA_30MIN_MEAN')?.TA_30MIN_MEAN,
        wind: kmh(wind?.VW_30MIN_MEAN),
        gust: kmh(wind?.VW_30MIN_MAX),
        dir: wind?.DW_30MIN_MEAN,
      },
      time
    );
    return station ? [station] : [];
  });
}

/** Snow stakes that observers of the SLF read by hand. */
export function readSlfByHand(stations, measurements, now) {
  const byCode = new Map(measurements.map((m) => [m.station_code, m]));
  return stations.flatMap((s) => {
    const m = byCode.get(s.code);
    const time = m && Date.parse(m.measure_date);
    if (!m || !isFresh(time, now, MAX_AGE_BY_HAND)) return [];
    const place = { id: `slf-${s.code}`, source: 'slf', name: s.label, lng: s.lon, lat: s.lat, ele: s.elevation };
    const station = finish(place, { snow: m.HS, new24: m.HN_1D }, time);
    return station ? [station] : [];
  });
}

/** "ST.ANTON/ARLBERG" as "St.Anton/Arlberg". */
const readable = (name) => name.toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_, before, letter) => before + letter.toUpperCase());

/** Stations of the Austrian weather service: `data` holds one value for each of the timestamps. */
export function readGeosphere(meta, current, now) {
  const times = current.timestamps.map((t) => Date.parse(t.replace(/\+00:00$/, 'Z')));
  const places = new Map(meta.stations.map((s) => [s.id, s]));
  return current.features.flatMap(({ properties: { station: id, parameters } }) => {
    const s = places.get(id);
    if (!s) return [];
    const last = (key) => {
      const data = parameters[key]?.data ?? [];
      for (let i = data.length - 1; i >= 0; i--) {
        if (typeof data[i] === 'number' && isFresh(times[i], now, MAX_AGE)) return { value: data[i], time: times[i] };
      }
      return null;
    };
    const [snow, wind, temp] = [last('SCHNEE'), last('FF'), last('TL')];
    const time = (wind ?? temp ?? snow)?.time;
    if (!time) return [];
    const station = finish(
      { id: `geosphere-${id}`, source: 'geosphere', name: readable(s.name), lng: s.lon, lat: s.lat, ele: s.altitude },
      { snow: snow?.value, temp: temp?.value, wind: kmh(wind?.value), gust: kmh(last('FFX')?.value), dir: last('DD')?.value },
      time
    );
    return station ? [station] : [];
  });
}

/** Stations of the avalanche and water services of Tirol, wind already in km/h. */
export function readEuregio(geojson, now) {
  return geojson.features.flatMap(({ id, geometry, properties: p }) => {
    const time = Date.parse(p.date);
    if (!isFresh(time, now, MAX_AGE)) return [];
    const [lng, lat, ele] = geometry.coordinates;
    const station = finish(
      { id: `euregio-${id}`, source: 'euregio', operator: p.operator, name: p.name, lng, lat, ele },
      { snow: p.HS, change24: p.HSD24, temp: p.LT, wind: p.WG, gust: p.WG_BOE, dir: p.WR },
      time
    );
    return station ? [station] : [];
  });
}

/** Services share some stations. The one that also measures snow stays. */
export function withoutDoubles(stations) {
  const kept = [];
  const value = (s) => (s.snow !== undefined ? 2 : 0) + (s.wind !== undefined ? 1 : 0);
  for (const s of [...stations].sort((a, b) => value(b) - value(a))) {
    const isDouble = kept.some(
      (k) => k.source !== s.source && Math.hypot((k.lng - s.lng) * 76_000, (k.lat - s.lat) * 111_320) < 120 && Math.abs(k.ele - s.ele) < 40
    );
    if (!isDouble) kept.push(s);
  }
  return kept.sort((a, b) => a.lng - b.lng);
}
