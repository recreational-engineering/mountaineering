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
  /** Classes side by side, for a layer that is not one continuous scale. */
  segments?: LegendSegment[];
}

export interface LegendSegment {
  label: string;
  stops: ColorStop[];
  /** Share of the bar relative to the other segments. */
  weight: number;
  /** Labels at both ends, for a segment that is a scale itself. */
  ends?: [string, string];
}

export function stopsToRgba(value: number, stops: ColorStop[]): Rgba {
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

const toHex = (c: Rgba): string =>
  `#${c.slice(0, 3).map((v) => v.toString(16).padStart(2, '0')).join('')}`;

/** Legend gradient built from the map's own color stops, so the two cannot drift apart. */
function stopsToGradientCss(stops: ColorStop[], spacing: 'value' | 'even'): string {
  const first = stops[0].value;
  const span = stops[stops.length - 1].value - first;
  const parts = stops.map((s, i) => {
    const t = spacing === 'value' ? (s.value - first) / span : i / (stops.length - 1);
    return `${toHex(s.color)} ${Math.round(t * 1000) / 10}%`;
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

export function segmentCss(segment: LegendSegment): string {
  const { stops } = segment;
  return stops.length === 1 ? toHex(stops[0].color) : stopsToGradientCss(stops, 'even');
}

/** One bar with all segments next to each other. */
function segmentsToGradientCss(segments: LegendSegment[]): string {
  const total = segments.reduce((sum, s) => sum + s.weight, 0);
  let from = 0;
  const parts = segments.flatMap(({ stops, weight }) => {
    const width = weight / total;
    const list = stops.length === 1 ? [stops[0], stops[0]] : stops;
    const out = list.map(
      (s, i) => `${toHex(s.color)} ${Math.round((from + (width * i) / (list.length - 1)) * 1000) / 10}%`
    );
    from += width;
    return out;
  });
  return `linear-gradient(90deg, ${parts.join(', ')})`;
}

// 1. Cloud Cover — Unified Single Mode:
// - Green draped overlay: open sky, i.e. no cloud vertically above that piece of ground
// - Translucent grey 3D cloud models (rendered separately): clouds between ground and 4000 m
// - Red draped overlay: a cloud vertically above, at any altitude
// Saturated and opaque on purpose: it must not be mistaken for forest or meadow on satellite images.
// `cloud-overlay.ts` shades it with the relief, which a flat color this strong would hide.
export const CLOUD_CLEAR_GREEN_RGBA: Rgba = [0, 230, 64, 255];
export const CLOUD_CLEAR_GREEN_HEX = '#00e640';
export const CLOUD_3D_GREY_HEX = '#94a3b8';
export const CLOUD_ABOVE_RED_RGBA: Rgba = [240, 38, 38, 255];
export const CLOUD_ABOVE_RED_HEX = '#f02626';

const CLOUD_GREY_STOPS: ColorStop[] = [
  { value: 0, color: [226, 232, 240, 0] },
  { value: 12, color: [203, 213, 225, 35] },
  { value: 35, color: [148, 163, 184, 120] },
  { value: 65, color: [100, 116, 139, 185] },
  { value: 100, color: [51, 65, 85, 228] },
];

export function cloudTotalToRgba(pct: number): Rgba {
  return stopsToRgba(Math.max(0, Math.min(100, pct)), CLOUD_GREY_STOPS);
}

// Backward-compatible alias
export const cloudCoverToRgba = cloudTotalToRgba;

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
  return stopsToRgba(Math.max(0, kmh), WIND_STOPS);
}

// 3. Ground Temperature (air 2 m above the ground) — one hue per 5 °C from violet over blue,
// cyan and white at 0 °C to green, yellow and red. Half of the scale lies below freezing, so a
// winter day shows as many colors as a summer day. It is fixed on purpose: a scale fitted to the
// view would recolor the same slope whenever the map moves.
export const TEMP_STOPS: ColorStop[] = [
  { value: -30, color: [66, 10, 80, 230] },
  { value: -25, color: [186, 30, 140, 225] },
  { value: -20, color: [116, 50, 204, 220] },
  { value: -15, color: [30, 70, 208, 218] },
  { value: -10, color: [30, 122, 240, 214] },
  { value: -5, color: [50, 196, 236, 210] },
  { value: -1, color: [186, 240, 246, 205] },
  { value: 0, color: [250, 250, 250, 205] },
  { value: 1, color: [214, 238, 160, 205] },
  { value: 5, color: [122, 196, 60, 205] },
  { value: 10, color: [250, 208, 40, 208] },
  { value: 15, color: [248, 140, 28, 212] },
  { value: 20, color: [234, 74, 28, 220] },
  { value: 30, color: [140, 14, 24, 230] },
];

export function groundTempToRgba(tempC: number): Rgba {
  return stopsToRgba(tempC, TEMP_STOPS);
}

// 4. Precipitation and sky — sun green, cloud orange, rain red, snow blue, possible lightning purple
// Dry ground shows the sky above it. Any rain or snow replaces it, darker with more water per hour.
export const SKY_STOPS: ColorStop[] = [
  { value: 0, color: [22, 163, 74, 200] },
  { value: 40, color: [22, 163, 74, 200] },
  { value: 60, color: [249, 140, 22, 205] },
  { value: 100, color: [249, 140, 22, 205] },
];
export const RAIN_STOPS: ColorStop[] = [
  { value: 0.1, color: [254, 178, 178, 215] },
  { value: 1, color: [248, 113, 113, 220] },
  { value: 2.5, color: [234, 50, 50, 228] },
  { value: 5, color: [196, 18, 28, 234] },
  { value: 10, color: [138, 8, 20, 240] },
  { value: 20, color: [78, 4, 14, 245] },
];
export const SNOW_STOPS: ColorStop[] = [
  { value: 0.1, color: [200, 230, 255, 215] },
  { value: 1, color: [125, 190, 250, 220] },
  { value: 2.5, color: [56, 140, 245, 228] },
  { value: 5, color: [28, 92, 215, 234] },
  { value: 10, color: [22, 56, 160, 240] },
  { value: 20, color: [16, 28, 98, 245] },
];
export const LIGHTNING_RGBA: Rgba = [168, 30, 235, 240];
/** The forecast's smallest amount; below it the sky color fades in, down to DRY_BELOW_MMH. */
export const WET_FROM_MMH = 0.1;
export const DRY_BELOW_MMH = 0.03;

export interface PrecipSky {
  /** Rain and snow together, as mm of water per hour. */
  mmh: number;
  /** Total cloud cover, 0 to 100. */
  cloudPct: number;
  /** The part of `mmh` that falls as snow. */
  snowMmh: number;
  /** 0 to 1: weight of the surrounding forecast points where lightning can occur. */
  lightning: number;
}

/**
 * Color of the precipitation layer. Blend the four values first and pick the color last:
 * blending colors would turn the line between rain and snow purple, which means lightning.
 */
export function precipSkyToRgba({ mmh, cloudPct, snowMmh, lightning }: PrecipSky): Rgba {
  if (!Number.isFinite(mmh)) return [0, 0, 0, 0];
  const sky = stopsToRgba(cloudPct, SKY_STOPS);
  if (mmh <= DRY_BELOW_MMH) return sky;
  const wet =
    lightning >= 0.5
      ? LIGHTNING_RGBA
      : stopsToRgba(mmh, snowMmh >= mmh / 2 ? SNOW_STOPS : RAIN_STOPS);
  if (mmh >= WET_FROM_MMH || sky[3] === 0) return wet;
  const t = (mmh - DRY_BELOW_MMH) / (WET_FROM_MMH - DRY_BELOW_MMH);
  return wet.map((c, i) => Math.round(sky[i] + (c - sky[i]) * t)) as Rgba;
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
  return stopsToRgba(deg, SLOPE_STOPS);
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
export const SNOW_HEIGHT_STOPS: ColorStop[] = [
  { value: 0, color: [239, 68, 68, 85] },
  { value: 15, color: [249, 115, 22, 145] },
  { value: 45, color: [250, 204, 21, 180] },
  { value: 100, color: [74, 222, 128, 200] },
  { value: 200, color: [21, 128, 61, 225] },
  { value: 320, color: [20, 83, 45, 238] },
];

export function snowHeightToRgba(cm: number): Rgba {
  return stopsToRgba(Math.max(0, cm), SNOW_HEIGHT_STOPS);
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
  return stopsToRgba(Math.max(0, Math.min(100, score)), SNOW_QUALITY_STOPS);
}

// New snow, blue -> violet -> magenta. Less than a centimetre stays clear.
export const NEW_SNOW_STOPS: ColorStop[] = [
  { value: 0, color: [125, 211, 252, 0] },
  { value: 1, color: [125, 211, 252, 60] },
  { value: 5, color: [125, 211, 252, 165] },
  { value: 15, color: [59, 130, 246, 205] },
  { value: 30, color: [55, 48, 190, 225] },
  { value: 60, color: [168, 40, 220, 235] },
  { value: 100, color: [255, 60, 172, 245] },
];

export function newSnowToRgba(cm: number): Rgba {
  return stopsToRgba(Math.max(0, cm), NEW_SNOW_STOPS);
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
  const [r, g, b, a] = stopsToRgba(Math.max(0, Math.min(1, exposure01)), SLABS_STOPS);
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

const PRECIP_SEGMENTS: LegendSegment[] = [
  { label: 'Sun', stops: [SKY_STOPS[0]], weight: 1 },
  { label: 'Cloud', stops: [SKY_STOPS[SKY_STOPS.length - 1]], weight: 1 },
  { label: 'Rain', stops: RAIN_STOPS, weight: 2, ends: ['0.1', '20+'] },
  { label: 'Snow', stops: SNOW_STOPS, weight: 2, ends: ['0.1', '20+'] },
  { label: 'Lightning', stops: [{ value: 0, color: LIGHTNING_RGBA }], weight: 1.4 },
];

const newSnowLegend = (id: 'new-snow-24' | 'new-snow-72', hours: number): LayerLegendSpec => ({
  id,
  title: `New Snow ${hours} h`,
  unit: 'cm',
  gradientCss: stopsToGradientCss(NEW_SNOW_STOPS.slice(1), 'even'),
  lowLabel: '1 cm',
  midLabel: '20 cm',
  highLabel: '100+ cm',
});

// Sunlit ground and the shadows of the mountains, for a clear sky
export const SHADOW_RGBA: Rgba = [10, 18, 52, 185];
export const SUN_RGBA: Rgba = [255, 196, 40, 80];

/** Snow and bare ground as the satellite saw them. */
export const SEEN_SNOW_RGBA: Rgba = [214, 240, 255, 255];
export const BARE_GROUND_RGBA: Rgba = [168, 98, 46, 255];

/** Closed areas by their rule: closed, please keep out, stay on the paths. */
export const ZONE_COLORS = { closed: '#ff3b3b', avoid: '#ff9d2e', paths: '#ffe05c', reserve: '#4ade80' } as const;

export const LAYER_LEGENDS: Record<LayerId, LayerLegendSpec> = {
  'satellite-snow': {
    id: 'satellite-snow',
    title: 'Satellite Snow',
    unit: '',
    gradientCss: `linear-gradient(90deg, ${toHex(BARE_GROUND_RGBA)} 0% 50%, ${toHex(SEEN_SNOW_RGBA)} 50% 100%)`,
    lowLabel: 'None seen',
    highLabel: 'Snow',
  },
  zones: {
    id: 'zones',
    title: 'Nature Protection',
    unit: '',
    gradientCss: `linear-gradient(90deg, ${ZONE_COLORS.closed} 0% 25%, ${ZONE_COLORS.avoid} 25% 50%, ${ZONE_COLORS.paths} 50% 75%, ${ZONE_COLORS.reserve} 75% 100%)`,
    lowLabel: 'Closed',
    midLabel: 'Keep out · On paths',
    highLabel: 'Reserve',
  },
  sun: {
    id: 'sun',
    title: 'Sun & Shadow',
    unit: '',
    gradientCss: `linear-gradient(90deg, ${toHex(SHADOW_RGBA)} 0% 50%, ${toHex(SUN_RGBA)} 50% 100%)`,
    lowLabel: 'Shadow',
    highLabel: 'Sun',
  },
  cloud: {
    id: 'cloud',
    title: 'Cloud Cover',
    unit: '',
    gradientCss: 'linear-gradient(90deg, #00e640 0% 33%, #f02626 33% 67%, #94a3b8 67% 100%)',
    lowLabel: 'No cloud above',
    midLabel: 'Cloud above',
    highLabel: '3D < 4 km',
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
    lowLabel: '-30°C',
    midLabel: '0°C',
    highLabel: '+30°C',
  },
  precip: {
    id: 'precip',
    title: 'Precipitation',
    unit: 'mm/h',
    gradientCss: segmentsToGradientCss(PRECIP_SEGMENTS),
    lowLabel: 'Sun',
    highLabel: 'Lightning',
    segments: PRECIP_SEGMENTS,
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
  'new-snow-24': newSnowLegend('new-snow-24', 24),
  'new-snow-72': newSnowLegend('new-snow-72', 72),
};
