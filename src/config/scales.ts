export type Rgba = [number, number, number, number];

export interface ColorStop {
  value: number;
  color: Rgba;
}

export const SLOPE_BANDS = [
  { min: 30, max: 35, hex: '#FDE047', label: '30–35°', risk: 'Moderately steep' },
  { min: 35, max: 40, hex: '#FB923C', label: '35–40°', risk: 'Prime slab zone' },
  { min: 40, max: 45, hex: '#EF4444', label: '40–45°', risk: 'Very steep' },
  { min: 45, max: 90, hex: '#9333EA', label: '≥45°', risk: 'Extreme / cliff' },
] as const;

export function slopeAngleToRgba(deg: number): Rgba {
  if (!Number.isFinite(deg) || deg < 30) return [0, 0, 0, 0];
  if (deg < 35) return [253, 224, 71, 210];
  if (deg < 40) return [251, 146, 60, 220];
  if (deg < 45) return [239, 68, 68, 230];
  return [147, 51, 234, 235];
}

export function slopeAngleToHex(deg: number): string {
  if (!Number.isFinite(deg) || deg < 30) return '#0369A1';
  if (deg < 35) return '#EAB308';
  if (deg < 40) return '#EA580C';
  if (deg < 45) return '#DC2626';
  return '#7E22CE';
}

export function slopeSteepnessLabel(deg: number): string {
  if (deg < 20) return 'Gentle';
  if (deg < 30) return 'Moderate';
  if (deg < 35) return 'Steep (30–35°)';
  if (deg < 40) return 'Very Steep (35–40°)';
  if (deg < 45) return 'Extreme (40–45°)';
  return 'Severe / Cliff (≥45°)';
}

export const EAWS_DANGER_SCALE: Record<number, { label: string; color: string; text: string }> = {
  0: { label: 'No rating', color: '#94A3B8', text: '#0F172A' },
  1: { label: '1 · Low', color: '#CCFF66', text: '#1A2E05' },
  2: { label: '2 · Moderate', color: '#FFFF00', text: '#422006' },
  3: { label: '3 · Considerable', color: '#FF9900', text: '#431407' },
  4: { label: '4 · High', color: '#FF0000', text: '#FFFFFF' },
  5: { label: '5 · Very High', color: '#8B0000', text: '#FFFFFF' },
};

export function dangerStringToLevel(value?: string): number {
  switch ((value ?? '').toLowerCase()) {
    case 'low':
      return 1;
    case 'moderate':
      return 2;
    case 'considerable':
      return 3;
    case 'high':
      return 4;
    case 'very_high':
    case 'very-high':
      return 5;
    default:
      return 0;
  }
}

export const AVALANCHE_PROBLEM_LABELS: Record<string, string> = {
  new_snow: 'New snow',
  wind_slab: 'Wind slab',
  persistent_weak_layers: 'Persistent weak layer',
  wet_snow: 'Wet snow',
  gliding_snow: 'Gliding snow',
  cornices: 'Cornices',
  no_distinct_avalanche_problem: 'No distinct problem',
};

const SNOW_STOPS: ColorStop[] = [
  { value: 0, color: [255, 255, 255, 0] },
  { value: 5, color: [224, 242, 254, 40] },
  { value: 15, color: [186, 230, 253, 130] },
  { value: 35, color: [125, 211, 252, 175] },
  { value: 70, color: [56, 189, 248, 200] },
  { value: 110, color: [2, 132, 199, 215] },
  { value: 170, color: [30, 64, 175, 225] },
  { value: 260, color: [49, 46, 129, 235] },
  { value: 360, color: [15, 23, 42, 240] },
];

const CLOUD_STOPS: ColorStop[] = [
  { value: 0, color: [241, 245, 249, 0] },
  { value: 15, color: [226, 232, 240, 25] },
  { value: 40, color: [203, 213, 225, 110] },
  { value: 70, color: [148, 163, 184, 175] },
  { value: 100, color: [51, 65, 85, 225] },
];

const WIND_STOPS: ColorStop[] = [
  { value: 0, color: [167, 243, 208, 35] },
  { value: 12, color: [52, 211, 153, 130] },
  { value: 25, color: [250, 204, 21, 180] },
  { value: 40, color: [249, 115, 22, 205] },
  { value: 60, color: [239, 68, 68, 220] },
  { value: 85, color: [185, 28, 28, 235] },
  { value: 110, color: [127, 29, 29, 245] },
];

function interpolateStops(value: number, stops: ColorStop[]): Rgba {
  if (!Number.isFinite(value)) return [0, 0, 0, 0];
  if (value <= stops[0].value) return stops[0].color;
  const last = stops[stops.length - 1];
  if (value >= last.value) return last.color;

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    if (value >= a.value && value <= b.value) {
      const t = (value - a.value) / (b.value - a.value);
      return [
        Math.round(a.color[0] + (b.color[0] - a.color[0]) * t),
        Math.round(a.color[1] + (b.color[1] - a.color[1]) * t),
        Math.round(a.color[2] + (b.color[2] - a.color[2]) * t),
        Math.round(a.color[3] + (b.color[3] - a.color[3]) * t),
      ];
    }
  }
  return last.color;
}

export function snowHeightToRgba(cm: number): Rgba {
  return interpolateStops(cm, SNOW_STOPS);
}

export function cloudCoverToRgba(pct: number): Rgba {
  return interpolateStops(Math.max(0, Math.min(100, pct)), CLOUD_STOPS);
}

export function windSpeedToRgba(kmh: number): Rgba {
  return interpolateStops(Math.max(0, kmh), WIND_STOPS);
}
