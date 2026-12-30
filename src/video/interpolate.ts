import type { WeatherGrid, WeatherGridPoint } from '../types';

function mixAngleDeg(a: number, b: number, t: number): number {
  const turn = ((((b - a) % 360) + 540) % 360) - 180;
  return (a + turn * t + 360) % 360;
}

/**
 * The forecast at a moment between two of its hours, as a grid with that single time.
 * Values change linearly, wind direction along the shorter turn. At t = 0 and t = 1 the
 * result holds exactly the forecast values.
 */
export function interpolateGrid(
  grid: WeatherGrid,
  fromIdx: number,
  toIdx: number,
  t: number
): WeatherGrid {
  const mixSeries = (key: string, series: Float32Array): Float32Array => {
    if (series.length === 0) return series;
    const a = series[Math.min(series.length - 1, fromIdx)];
    const b = series[Math.min(series.length - 1, toIdx)];
    if (t <= 0 || a === b) return Float32Array.of(a);
    if (t >= 1) return Float32Array.of(b);
    return Float32Array.of(key === 'windDirectionDeg' ? mixAngleDeg(a, b, t) : a + (b - a) * t);
  };

  const times = [grid.times[t < 1 ? fromIdx : toIdx]];
  return {
    ...grid,
    times,
    points: grid.points.map((pt) => {
      const out: Record<string, unknown> = { ...pt, times };
      for (const [key, value] of Object.entries(pt)) {
        if (value instanceof Float32Array) out[key] = mixSeries(key, value);
      }
      return out as unknown as WeatherGridPoint;
    }),
  };
}
