import { haversineMeters } from '../data/dem';
import type { TourProfilePoint, TourStats, TourWaypoint } from '../types';

const ELEVATION_SMOOTH_THRESHOLD_M = 3;

export function computeTourStats(
  waypoints: TourWaypoint[],
  profile: TourProfilePoint[]
): TourStats {
  if (waypoints.length === 0) {
    return {
      distanceKm: 0,
      ascentM: 0,
      descentM: 0,
      minElevationM: 0,
      maxElevationM: 0,
      maxSlopeDeg: 0,
      steepPercent30: 0,
      estimatedMinutes: 0,
    };
  }

  const pts =
    profile.length >= 2
      ? profile
      : waypoints.map((w, i) => ({
          distanceM:
            i === 0
              ? 0
              : waypoints
                  .slice(1, i + 1)
                  .reduce(
                    (sum, cur, idx) =>
                      sum +
                      haversineMeters(
                        waypoints[idx].lat,
                        waypoints[idx].lng,
                        cur.lat,
                        cur.lng
                      ),
                    0
                  ),
          lng: w.lng,
          lat: w.lat,
          elevation: w.elevation,
          slopeDeg: w.slopeDeg,
        }));

  const totalDistM = pts[pts.length - 1]?.distanceM ?? 0;
  let ascentM = 0;
  let descentM = 0;
  let anchorEle = pts[0].elevation;
  let minEle = pts[0].elevation;
  let maxEle = pts[0].elevation;
  let maxSlope = pts[0].slopeDeg;
  let steepDistM = 0;

  for (let i = 1; i < pts.length; i++) {
    const p = pts[i];
    const prev = pts[i - 1];
    const segDist = Math.max(0, p.distanceM - prev.distanceM);

    if (p.elevation < minEle) minEle = p.elevation;
    if (p.elevation > maxEle) maxEle = p.elevation;
    if (p.slopeDeg > maxSlope) maxSlope = p.slopeDeg;

    const delta = p.elevation - anchorEle;
    if (Math.abs(delta) >= ELEVATION_SMOOTH_THRESHOLD_M) {
      if (delta > 0) ascentM += delta;
      else descentM += -delta;
      anchorEle = p.elevation;
    }

    if (p.slopeDeg >= 30 || prev.slopeDeg >= 30) {
      steepDistM += segDist;
    }
  }

  // Final elevation residual against anchor
  const finalDelta = pts[pts.length - 1].elevation - anchorEle;
  if (finalDelta > 0) ascentM += finalDelta;
  else if (finalDelta < 0) descentM += -finalDelta;

  const distanceKm = totalDistM / 1000;
  const steepPercent30 = totalDistM > 0 ? Math.min(100, (steepDistM / totalDistM) * 100) : 0;

  // Classic alpine ski/mountaineering touring heuristic:
  // ~4 km/h horizontal + 350 m/h ascent + 600 m/h descent
  const estHours = distanceKm / 4 + ascentM / 350 + descentM / 600;

  return {
    distanceKm,
    ascentM: Math.round(ascentM),
    descentM: Math.round(descentM),
    minElevationM: Math.round(minEle),
    maxElevationM: Math.round(maxEle),
    maxSlopeDeg: Math.round(maxSlope * 10) / 10,
    steepPercent30: Math.round(steepPercent30),
    estimatedMinutes: Math.round(estHours * 60),
  };
}

export function formatDuration(minutes: number): string {
  if (minutes <= 0) return '0m';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m}m`;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}
