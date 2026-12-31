import type { SeasonMode } from '../types';
import { RULES } from './tour-rules';

/** Time zone of the hours in the forecast files. */
const TIME_ZONE = 'Europe/Zurich';
const RAD = Math.PI / 180;

/** Local time of a moment as "YYYY-MM-DD" and hours. */
function localTime(moment: Date): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(moment);
  const get = (type: string) => parts.find((p) => p.type === type)!.value;
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')) + Number(get('minute')) / 60,
  };
}

/** Sunrise and sunset in local hours, after the solar equations of NOAA. Within about a minute in the Alps. */
export function sunHours(date: string, lng: number, lat: number): { rise: number; set: number } {
  const noon = new Date(`${date}T12:00:00Z`);
  const century = (noon.getTime() / 86_400_000 + 2440587.5 - 2451545) / 36525;
  const meanLng = (280.46646 + century * (36000.76983 + century * 0.0003032)) % 360;
  const anomaly = (357.52911 + century * (35999.05029 - 0.0001537 * century)) * RAD;
  const eccentricity = 0.016708634 - century * (0.000042037 + 0.0000001267 * century);
  const centre =
    Math.sin(anomaly) * (1.914602 - century * (0.004817 + 0.000014 * century)) +
    Math.sin(2 * anomaly) * (0.019993 - 0.000101 * century) +
    Math.sin(3 * anomaly) * 0.000289;
  const node = (125.04 - 1934.136 * century) * RAD;
  const sunLng = (meanLng + centre - 0.00569 - 0.00478 * Math.sin(node)) * RAD;
  const tilt =
    (23 + (26 + (21.448 - century * (46.815 + century * (0.00059 - century * 0.001813))) / 60) / 60 +
      0.00256 * Math.cos(node)) * RAD;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(sunLng));
  const y = Math.tan(tilt / 2) ** 2;
  const l = meanLng * RAD;
  const equationMin =
    (4 / RAD) *
    (y * Math.sin(2 * l) -
      2 * eccentricity * Math.sin(anomaly) +
      4 * eccentricity * y * Math.sin(anomaly) * Math.cos(2 * l) -
      0.5 * y * y * Math.sin(4 * l) -
      1.25 * eccentricity * eccentricity * Math.sin(2 * anomaly));
  // The upper edge of the sun, with the bending of its light
  const angle =
    Math.acos(Math.cos(90.833 * RAD) / (Math.cos(lat * RAD) * Math.cos(declination)) - Math.tan(lat * RAD) * Math.tan(declination)) / RAD;
  const noonHour = 12 - lng / 15 - equationMin / 60;
  const offset = localTime(noon).hour - 12;
  return { rise: noonHour - angle / 15 + offset, set: noonHour + angle / 15 + offset };
}

export interface DayLimits {
  earliestStart: number;
  latestEnd: number;
}

/** Hours between which a tour has to take place. `driveMin` is 0 where the drive is not known. */
export function dayLimits(
  date: string,
  start: { lng: number; lat: number },
  driveMin: number,
  season: SeasonMode,
  now = new Date()
): DayLimits {
  const { rise, set } = sunHours(date, start.lng, start.lat);
  const { leaveHomeHour, getReadyMin, reserveHours } = RULES.day;
  const today = localTime(now);
  // On the day itself nobody can leave in the past
  const leave = today.date === date ? Math.max(leaveHomeHour, today.hour) : leaveHomeHour;
  return {
    earliestStart: Math.max(rise, leave + (driveMin + getReadyMin) / 60),
    latestEnd: set - reserveHours[season],
  };
}

/** The earliest start, rounded up to a quarter of an hour, and every full hour after it that leaves enough time. */
export function startHours({ earliestStart, latestEnd }: DayLimits, durationMin: number): number[] {
  const first = Math.ceil(earliestStart * 4 - 1e-6) / 4;
  const last = latestEnd - durationMin / 60;
  const out: number[] = [];
  for (let start = first; start <= last; start = Math.floor(start) + 1) out.push(start);
  return out;
}
