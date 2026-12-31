/** Where the sun stands, after the formulas of NOAA's solar calculator (Meeus, Astronomical Algorithms). */

const RAD = Math.PI / 180;
/** The whole map lies in this time zone, and the time slider shows it. */
const TIME_ZONE = 'Europe/Zurich';

/** The place on earth that has the sun straight above it, in radians. */
export interface SunPoint {
  lng: number;
  lat: number;
}

export function sunPointAt(utcMs: number): SunPoint {
  const t = (utcMs / 86_400_000 - 10_957.5) / 36_525;
  const meanLng = (280.46646 + t * (36_000.76983 + t * 0.0003032)) * RAD;
  const anomaly = (357.52911 + t * (35_999.05029 - t * 0.0001537)) * RAD;
  const ecc = 0.016708634 - t * 0.000042037;
  const center =
    ((1.914602 - t * 0.004817) * Math.sin(anomaly) +
      0.019993 * Math.sin(2 * anomaly) +
      0.000289 * Math.sin(3 * anomaly)) *
    RAD;
  const node = (125.04 - 1934.136 * t) * RAD;
  const lambda = meanLng + center - (0.00569 + 0.00478 * Math.sin(node)) * RAD;
  const tilt = (23.439291 - 0.0130042 * t + 0.00256 * Math.cos(node)) * RAD;
  const lat = Math.asin(Math.sin(tilt) * Math.sin(lambda));
  // Difference between the time on a sundial and on a clock
  const y = Math.tan(tilt / 2) ** 2;
  const equation =
    y * Math.sin(2 * meanLng) -
    2 * ecc * Math.sin(anomaly) +
    4 * ecc * y * Math.sin(anomaly) * Math.cos(2 * meanLng) -
    0.5 * y * y * Math.sin(4 * meanLng) -
    1.25 * ecc * ecc * Math.sin(2 * anomaly);
  const dayShare = (((utcMs / 86_400_000) % 1) + 1) % 1;
  return { lng: Math.PI - dayShare * 2 * Math.PI - equation, lat };
}

/** Direction to the sun: its horizontal part as east and north of length 1, and the tangent of its height. */
export interface SunDirection {
  east: number;
  north: number;
  tanHeight: number;
}

/** `lng` and `lat` in radians. Includes the bending of light in the air. The shader has the same formula. */
export function sunDirection(sun: SunPoint, lng: number, lat: number): SunDirection {
  const h = lng - sun.lng;
  const up = Math.sin(lat) * Math.sin(sun.lat) + Math.cos(lat) * Math.cos(sun.lat) * Math.cos(h);
  const east = -Math.cos(sun.lat) * Math.sin(h);
  const north = Math.cos(lat) * Math.sin(sun.lat) - Math.sin(lat) * Math.cos(sun.lat) * Math.cos(h);
  const flat = Math.max(1e-6, Math.hypot(east, north));
  const height = Math.atan2(up, flat);
  return { east: east / flat, north: north / flat, tanHeight: Math.tan(height + refraction(height)) };
}

/** Sæmundsson's formula, in radians. */
function refraction(height: number): number {
  const deg = Math.max(-1, height / RAD);
  return (0.017 * RAD) / Math.tan((deg + 10.3 / (deg + 5.11)) * RAD);
}

let zoneParts: Intl.DateTimeFormat | null = null;

/** The moment of an hour (also between full ones) of a day on the time slider. */
export function sliderTimeToUtc(date: string, hour: number): number {
  const asUtc = Date.parse(`${date}T00:00:00Z`) + hour * 3_600_000;
  zoneParts ??= new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', hourCycle: 'h23' });
  // One or two hours ahead of UTC. Around the change at 01:00 UTC the sun is far below the horizon.
  const guess = new Date(asUtc - 3_600_000);
  const ahead = (Number(zoneParts.format(guess)) - guess.getUTCHours() + 24) % 24;
  return asUtc - ahead * 3_600_000;
}
