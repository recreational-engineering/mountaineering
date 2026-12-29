export interface SnowQualityInput {
  snowDepthCm: number;
  snowAgeHours: number;
  freshSnow24hCm: number;
  freshSnow72hCm: number;
  recentRainMm24h: number;
  maxTemp24hC: number;
}

export interface SnowQualityResult {
  score: number;
  label: string;
}

export interface DerivedSnowQualitySeries {
  snowQuality: Float32Array;
  snowAgeHours: Float32Array;
  freshSnow24hCm: Float32Array;
  freshSnow72hCm: Float32Array;
}

export function snowQualityLabel(score: number): string {
  if (!Number.isFinite(score) || score <= 0) return 'No Snow';
  if (score >= 78) return 'Fresh Powder';
  if (score >= 58) return 'Good Fresh';
  if (score >= 35) return 'Settled';
  return 'Aged / Crust';
}

export function computeSnowQuality(input: SnowQualityInput): SnowQualityResult {
  const depth = Number.isFinite(input.snowDepthCm) ? input.snowDepthCm : 0;
  if (depth < 2) {
    return { score: 0, label: 'No Snow' };
  }

  const ageHours = Number.isFinite(input.snowAgeHours) ? Math.max(0, input.snowAgeHours) : 96;
  const fresh24 = Number.isFinite(input.freshSnow24hCm) ? Math.max(0, input.freshSnow24hCm) : 0;
  const fresh72 = Number.isFinite(input.freshSnow72hCm) ? Math.max(0, input.freshSnow72hCm) : 0;
  const rain24 = Number.isFinite(input.recentRainMm24h) ? Math.max(0, input.recentRainMm24h) : 0;
  const maxTemp24 = Number.isFinite(input.maxTemp24hC) ? input.maxTemp24hC : 0;

  // Smooth exponential freshness decay with snow age (tau = 72 h)
  const ageBase = 100 * Math.exp(-ageHours / 72);

  // Boost from recent snowfall accumulation
  const freshBoost24 = Math.min(30, fresh24 * 1.2);
  const freshBoost72 = Math.min(15, fresh72 * 0.3);

  // Scale down slightly when base snowpack is very thin (< 15 cm)
  const depthScale = depth < 15 ? 0.65 + 0.35 * (depth / 15) : 1;

  // Cap pre-penalty freshness at 100 so rain and warm-temperature degradation always register
  const prePenalty = Math.min(100, (ageBase + freshBoost24 + freshBoost72) * depthScale);

  // Rain ruins powder and forms melt-freeze / rain crust
  const rainPenalty = Math.min(55, rain24 * 12);

  // Above-freezing max temperature causes wet snow / melt-freeze crust
  const warmPenalty = maxTemp24 > 0 ? Math.min(45, maxTemp24 * 5.5) : 0;

  const score = Math.round(Math.max(1, Math.min(100, prePenalty - rainPenalty - warmPenalty)));
  return {
    score,
    label: snowQualityLabel(score),
  };
}

export function deriveSnowQualitySeries(
  snowDepthCm: Float32Array,
  snowfallCm: Float32Array,
  rainMm: Float32Array,
  tempC: Float32Array
): DerivedSnowQualitySeries {
  const n = snowDepthCm.length;
  const snowQuality = new Float32Array(n);
  const snowAgeHours = new Float32Array(n);
  const freshSnow24hCm = new Float32Array(n);
  const freshSnow72hCm = new Float32Array(n);

  let hoursSinceSnow = 96;

  for (let i = 0; i < n; i++) {
    const sf = Math.max(0, snowfallCm[i] ?? 0);

    let sum6h = 0;
    const start6 = Math.max(0, i - 5);
    for (let k = start6; k <= i; k++) {
      sum6h += Math.max(0, snowfallCm[k] ?? 0);
    }

    if (sf >= 0.5 || (sf > 0 && sum6h >= 2)) {
      hoursSinceSnow = 0;
    } else {
      hoursSinceSnow = Math.min(240, hoursSinceSnow + 1);
    }

    let sum24 = 0;
    let rain24 = 0;
    let maxT24 = -Infinity;
    const start24 = Math.max(0, i - 23);
    for (let k = start24; k <= i; k++) {
      sum24 += Math.max(0, snowfallCm[k] ?? 0);
      rain24 += Math.max(0, rainMm[k] ?? 0);
      const t = tempC[k] ?? 0;
      if (t > maxT24) maxT24 = t;
    }
    if (!Number.isFinite(maxT24)) maxT24 = 0;

    let sum72 = 0;
    const start72 = Math.max(0, i - 71);
    for (let k = start72; k <= i; k++) {
      sum72 += Math.max(0, snowfallCm[k] ?? 0);
    }

    const depth = Math.max(0, snowDepthCm[i] ?? 0);
    freshSnow24hCm[i] = sum24;
    freshSnow72hCm[i] = sum72;
    snowAgeHours[i] = hoursSinceSnow;
    snowQuality[i] = computeSnowQuality({
      snowDepthCm: depth,
      snowAgeHours: hoursSinceSnow,
      freshSnow24hCm: sum24,
      freshSnow72hCm: sum72,
      recentRainMm24h: rain24,
      maxTemp24hC: maxT24,
    }).score;
  }

  return {
    snowQuality,
    snowAgeHours,
    freshSnow24hCm,
    freshSnow72hCm,
  };
}
