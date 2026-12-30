import type { LayerId } from '../types';

export type Rgba = [number, number, number, number];

export interface ColorStop {
  value: number;
  color: Rgba;
}

export interface LayerLegendSpec {
  id: LayerId;
  title: string;
  unit: string;
  gradientCss: string;
  lowLabel: string;
  midLabel?: string;
  highLabel: string;
}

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

/** Legend gradient built from the map's own color stops, so the two cannot drift apart. */
function stopsToGradientCss(stops: ColorStop[], spacing: 'value' | 'even'): string {
  const first = stops[0].value;
  const span = stops[stops.length - 1].value - first;
  const parts = stops.map((s, i) => {
    const t = spacing === 'value' ? (s.value - first) / span : i / (stops.length - 1);
    const hex = s.color.slice(0, 3).map((c) => c.toString(16).padStart(2, '0')).join('');
    return `#${hex} ${Math.round(t * 1000) / 10}%`;
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

// 1. Cloud Cover — Unified Single Mode:
// - Green draped overlay: no clouds at any height
// - Translucent grey 3D cloud models (rendered separately): clouds between ground and 4000 m
// - Red draped overlay: clouds above 4000 m
export const CLOUD_CLEAR_GREEN_RGBA: Rgba = [34, 197, 94, 118]; // #22c55e clear sky
export const CLOUD_CLEAR_GREEN_HEX = '#22c55e';
export const CLOUD_3D_GREY_HEX = '#94a3b8';
export const CLOUD_HIGH_RED_HEX = '#ef4444';

const CLOUD_GREY_STOPS: ColorStop[] = [
  { value: 0, color: [226, 232, 240, 0] },
  { value: 12, color: [203, 213, 225, 35] },
  { value: 35, color: [148, 163, 184, 120] },
  { value: 65, color: [100, 116, 139, 185] },
  { value: 100, color: [51, 65, 85, 228] },
];

export function cloudTotalToRgba(pct: number): Rgba {
  return interpolateStops(Math.max(0, Math.min(100, pct)), CLOUD_GREY_STOPS);
}

// Backward-compatible alias
export const cloudCoverToRgba = cloudTotalToRgba;

/**
 * Unified 2D draped cloud overlay color:
 * - High clouds (> 4000 m ASL) >= 8% -> RED overlay
 * - No clouds at any height (<= 5%, feathered to 12%) -> GREEN overlay
 * - Clouds only between ground and 4000 m -> transparent (rendered as 3D grey cloud models)
 */
export function cloudOverlayToRgba(
  totalPct: number,
  highAbove4000Pct: number,
  lowMidBelow4000Pct: number
): Rgba {
  const total = Number.isFinite(totalPct) ? Math.max(0, Math.min(100, totalPct)) : 0;
  const high = Number.isFinite(highAbove4000Pct) ? Math.max(0, Math.min(100, highAbove4000Pct)) : 0;
  const lowMid = Number.isFinite(lowMidBelow4000Pct)
    ? Math.max(0, Math.min(100, lowMidBelow4000Pct))
    : 0;

  if (high >= 8) {
    const colorT = Math.min(1, Math.max(0, (high - 40) / 60));
    const r = Math.round(239 + (220 - 239) * colorT);
    const g = Math.round(68 + (38 - 68) * colorT);
    const b = Math.round(68 + (38 - 68) * colorT);
    const alpha =
      high < 25
        ? Math.round(((high - 8) / 17) * 95)
        : Math.round(95 + ((high - 25) / 75) * 90);
    return [r, g, b, alpha];
  }

  const effectiveCloud = Math.max(total, high, lowMid);
  if (effectiveCloud <= 5) {
    return CLOUD_CLEAR_GREEN_RGBA;
  }
  if (effectiveCloud < 12) {
    const t = (effectiveCloud - 5) / 7;
    const alpha = Math.round(CLOUD_CLEAR_GREEN_RGBA[3] * (1 - t));
    return [CLOUD_CLEAR_GREEN_RGBA[0], CLOUD_CLEAR_GREEN_RGBA[1], CLOUD_CLEAR_GREEN_RGBA[2], alpha];
  }

  return [0, 0, 0, 0];
}

// 2. Wind Strength — green (weak) -> yellow -> orange -> red (strong)
// Stops are closest together below 50 km/h, where most tour decisions are made.
export const WIND_STOPS: ColorStop[] = [
  { value: 0, color: [22, 163, 74, 190] },
  { value: 10, color: [132, 204, 22, 195] },
  { value: 20, color: [250, 204, 21, 205] },
  { value: 35, color: [249, 115, 22, 215] },
  { value: 55, color: [239, 68, 68, 225] },
  { value: 80, color: [185, 28, 28, 235] },
  { value: 100, color: [127, 29, 29, 240] },
];

export function windSpeedToRgba(kmh: number): Rgba {
  return interpolateStops(Math.max(0, kmh), WIND_STOPS);
}

// 3. Ground Temperature — blue (cold) -> red (hot), with a clear break at 0 °C
export const TEMP_STOPS: ColorStop[] = [
  { value: -20, color: [30, 27, 110, 225] },
  { value: -14, color: [30, 64, 175, 220] },
  { value: -9, color: [37, 99, 235, 215] },
  { value: -5, color: [56, 160, 248, 210] },
  { value: -2, color: [125, 211, 252, 205] },
  { value: 0, color: [224, 242, 254, 200] },
  { value: 1, color: [254, 243, 199, 200] },
  { value: 5, color: [253, 200, 90, 205] },
  { value: 10, color: [251, 146, 60, 210] },
  { value: 18, color: [234, 88, 12, 220] },
  { value: 30, color: [185, 28, 28, 230] },
];

export function groundTempToRgba(tempC: number): Rgba {
  return interpolateStops(tempC, TEMP_STOPS);
}

// 4. Precipitation — green (none) -> yellow -> orange -> red (strong)
// Dry terrain stays visibly green; light rain and snow already leave the green range.
export const PRECIP_STOPS: ColorStop[] = [
  { value: 0, color: [22, 163, 74, 150] },
  { value: 0.1, color: [101, 200, 60, 175] },
  { value: 0.5, color: [190, 215, 30, 195] },
  { value: 1, color: [250, 204, 21, 205] },
  { value: 2.5, color: [249, 115, 22, 215] },
  { value: 5, color: [239, 68, 68, 225] },
  { value: 10, color: [185, 28, 28, 235] },
  { value: 20, color: [127, 29, 29, 242] },
];

export function precipitationToRgba(mmh: number): Rgba {
  return interpolateStops(Math.max(0, mmh), PRECIP_STOPS);
}

// 5. Slope Angle — green (flat) -> yellow -> orange -> red (steep)
const SLOPE_STOPS: ColorStop[] = [
  { value: 0, color: [34, 197, 94, 52] },
  { value: 18, color: [74, 222, 128, 95] },
  { value: 28, color: [250, 204, 21, 175] },
  { value: 35, color: [249, 115, 22, 210] },
  { value: 42, color: [239, 68, 68, 230] },
  { value: 55, color: [153, 27, 27, 242] },
];

export function slopeAngleToRgba(deg: number): Rgba {
  if (!Number.isFinite(deg) || deg < 0) return [0, 0, 0, 0];
  return interpolateStops(deg, SLOPE_STOPS);
}

export function slopeAngleToHex(deg: number): string {
  if (!Number.isFinite(deg) || deg < 25) return '#16A34A';
  if (deg < 32) return '#CA8A04';
  if (deg < 38) return '#EA580C';
  if (deg < 45) return '#DC2626';
  return '#991B1B';
}

export function slopeSteepnessLabel(deg: number): string {
  if (deg < 20) return 'Gentle';
  if (deg < 28) return 'Moderate';
  if (deg < 35) return 'Steep (28–35°)';
  if (deg < 40) return 'Very Steep (35–40°)';
  if (deg < 45) return 'Extreme (40–45°)';
  return 'Severe / Cliff (≥45°)';
}

// 6. Snow Height — red (none) -> orange -> yellow -> green (most)
const SNOW_HEIGHT_STOPS: ColorStop[] = [
  { value: 0, color: [239, 68, 68, 85] },
  { value: 15, color: [249, 115, 22, 145] },
  { value: 45, color: [250, 204, 21, 180] },
  { value: 100, color: [74, 222, 128, 200] },
  { value: 200, color: [21, 128, 61, 225] },
  { value: 320, color: [20, 83, 45, 238] },
];

export function snowHeightToRgba(cm: number): Rgba {
  return interpolateStops(Math.max(0, cm), SNOW_HEIGHT_STOPS);
}

// 7. Snow Quality — red (oldest 0) -> orange -> yellow -> green (freshest 100)
const SNOW_QUALITY_STOPS: ColorStop[] = [
  { value: 0, color: [220, 38, 38, 170] },
  { value: 30, color: [249, 115, 22, 185] },
  { value: 60, color: [250, 204, 21, 195] },
  { value: 82, color: [74, 222, 128, 210] },
  { value: 100, color: [21, 128, 61, 230] },
];

export function snowQualityToRgba(score: number): Rgba {
  return interpolateStops(Math.max(0, Math.min(100, score)), SNOW_QUALITY_STOPS);
}

// 8. SLABS-1LR Avalanche Risk Detail — fuzzy green (lower exposure) -> yellow/orange -> red (high exposure)
const SLABS_STOPS: ColorStop[] = [
  { value: 0.0, color: [34, 197, 94, 155] },
  { value: 0.35, color: [250, 204, 21, 190] },
  { value: 0.62, color: [249, 115, 22, 215] },
  { value: 0.85, color: [220, 38, 38, 232] },
  { value: 1.0, color: [153, 27, 27, 242] },
];

/**
 * Maps SLABS-1LR exposure score (0..1) to RGBA:
 * - Unavailable bulletin -> transparent
 * - Low-angle terrain (MSA40 < 26°) -> transparent
 * - Danger Level 5 -> uniform extreme red (no green)
 * - Soft snowline mask modulates alpha conservatively
 */
export function slabsExposureToRgba(
  exposure01: number,
  msa40Deg: number,
  dangerLevel: number,
  available: boolean,
  snowlineMaskFactor = 1
): Rgba {
  if (!available || !Number.isFinite(msa40Deg)) return [0, 0, 0, 0];
  const mask = Math.max(0, Math.min(1, snowlineMaskFactor));
  if (mask <= 0.02) return [0, 0, 0, 0];

  if (dangerLevel >= 5) {
    // Uniform extreme hazard at DL 5 (no green anywhere on avalanche terrain)
    if (msa40Deg < 22) return [0, 0, 0, 0];
    return [185, 28, 28, Math.round(230 * mask)];
  }

  if (msa40Deg < 26) return [0, 0, 0, 0];

  // Smooth fade-in between 26° and 28° to avoid harsh jagged stair-stepping
  const angleFade = msa40Deg < 28 ? (msa40Deg - 26) / 2 : 1;
  const [r, g, b, a] = interpolateStops(Math.max(0, Math.min(1, exposure01)), SLABS_STOPS);
  return [r, g, b, Math.round(a * angleFade * mask)];
}

// 9. EAWS Official Avalanche Danger Scale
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

export const LAYER_LEGENDS: Record<LayerId, LayerLegendSpec> = {
  cloud: {
    id: 'cloud',
    title: 'Cloud Cover',
    unit: '',
    gradientCss: 'linear-gradient(90deg, #22c55e 0% 33%, #94a3b8 33% 67%, #ef4444 67% 100%)',
    lowLabel: 'No clouds',
    midLabel: '3D < 4 km',
    highLabel: '> 4000 m',
  },
  wind: {
    id: 'wind',
    title: 'Wind',
    unit: 'km/h',
    gradientCss: stopsToGradientCss(WIND_STOPS, 'value'),
    lowLabel: '0',
    midLabel: '50',
    highLabel: '100+ km/h',
  },
  temp: {
    id: 'temp',
    title: 'Ground Temp',
    unit: '°C',
    gradientCss: stopsToGradientCss(TEMP_STOPS, 'value'),
    lowLabel: '-20°C',
    midLabel: '+5°C',
    highLabel: '+30°C',
  },
  precip: {
    id: 'precip',
    title: 'Precipitation',
    unit: 'mm/h',
    gradientCss: stopsToGradientCss(PRECIP_STOPS, 'even'),
    lowLabel: '0',
    midLabel: '1–2.5',
    highLabel: '20+ mm/h',
  },
  'avalanche-detail': {
    id: 'avalanche-detail',
    title: 'SLABS Exposure Aid',
    unit: '',
    gradientCss:
      'linear-gradient(90deg, #22c55e 0%, #facc15 35%, #f97316 62%, #dc2626 85%, #991b1b 100%)',
    lowLabel: 'Lower',
    midLabel: 'Elevated',
    highLabel: 'High',
  },
  'avalanche-official': {
    id: 'avalanche-official',
    title: 'Official Bulletin',
    unit: 'DL',
    gradientCss:
      'linear-gradient(90deg, #ccff66 0% 20%, #ffff00 20% 40%, #ff9900 40% 60%, #ff0000 60% 80%, #8b0000 80% 100%)',
    lowLabel: '1 Low',
    midLabel: '3 Consid.',
    highLabel: '5 V.High',
  },
  slope: {
    id: 'slope',
    title: 'Slope Angle',
    unit: '°',
    gradientCss:
      'linear-gradient(90deg, #22c55e 0%, #4ade80 33%, #facc15 51%, #f97316 64%, #ef4444 76%, #991b1b 100%)',
    lowLabel: '0°',
    midLabel: '28°',
    highLabel: '55°+',
  },
  'snow-height': {
    id: 'snow-height',
    title: 'Snow Height',
    unit: 'cm',
    gradientCss:
      'linear-gradient(90deg, #ef4444 0%, #f97316 10%, #facc15 25%, #4ade80 50%, #15803d 78%, #14532d 100%)',
    lowLabel: '0 cm',
    midLabel: '100 cm',
    highLabel: '320+ cm',
  },
  'snow-quality': {
    id: 'snow-quality',
    title: 'Snow Quality',
    unit: '/100',
    gradientCss:
      'linear-gradient(90deg, #dc2626 0%, #f97316 30%, #facc15 60%, #4ade80 82%, #15803d 100%)',
    lowLabel: '0 Old',
    midLabel: '50',
    highLabel: '100 Fresh',
  },
};
