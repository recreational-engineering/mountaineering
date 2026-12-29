import type { SavedTour, SeasonMode, TourAttribute, TourScore } from '../types';

export interface TourConditionInput {
  windKmh?: number;
  cloudPct?: number;
  cloudAltitudeM?: number | null;
  summitElevM: number;
  precipMm?: number;
  tempC?: number;
  snowDepthCm?: number;
  snowQuality?: number;
  dangerLevel?: number;
  slabsExposure?: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function scoreToGrade(score: number): TourScore['grade'] {
  if (score >= 78) return 'Excellent';
  if (score >= 60) return 'Good';
  if (score >= 40) return 'Fair';
  return 'Poor';
}

/**
 * Filters tours by required attributes (AND semantics).
 * Returns all tours if `selected` is empty.
 */
export function filterToursByAttributes(
  tours: SavedTour[],
  selected: TourAttribute[]
): SavedTour[] {
  if (selected.length === 0) return tours.slice();
  return tours.filter((tour) =>
    selected.every((attr) => tour.attributes.includes(attr))
  );
}

function evaluateSummer(tour: SavedTour, input: TourConditionInput): TourScore {
  const warnings: string[] = [];
  const highlights: string[] = [];

  const precipMm = input.precipMm ?? 0;
  const windKmh = input.windKmh ?? 12;
  const cloudPct = clamp(input.cloudPct ?? 30, 0, 100);
  const tempC = input.tempC ?? 12;

  // 1. Precipitation (max 30 pts)
  let precipScore: number;
  if (precipMm <= 0.1) {
    precipScore = 30;
    highlights.push('Dry');
  } else if (precipMm <= 1.0) {
    precipScore = 22 - ((precipMm - 0.1) / 0.9) * 6;
  } else if (precipMm <= 4.0) {
    precipScore = 16 - ((precipMm - 1.0) / 3.0) * 12;
    warnings.push(`Rain ${precipMm.toFixed(1)} mm/h`);
  } else {
    precipScore = 0;
    warnings.push('Heavy rain');
  }

  // 2. Wind strength (max 28 pts)
  let windScore: number;
  if (windKmh <= 15) {
    windScore = 28;
    highlights.push('Light wind');
  } else if (windKmh <= 30) {
    windScore = 28 - ((windKmh - 15) / 15) * 8;
  } else if (windKmh <= 50) {
    windScore = 20 - ((windKmh - 30) / 20) * 14;
    if (windKmh >= 40) {
      warnings.push(`Strong wind ${Math.round(windKmh)} km/h`);
    }
  } else {
    windScore = Math.max(0, 6 - ((windKmh - 50) / 25) * 6);
    warnings.push(`Strong wind ${Math.round(windKmh)} km/h`);
  }

  // 3. Cloud cover & altitude relative to summit (max 24 pts + inversion bonus)
  let cloudScore = 24 - (cloudPct / 100) * 20;
  if (
    input.cloudAltitudeM != null &&
    Number.isFinite(input.cloudAltitudeM) &&
    cloudPct >= 20
  ) {
    const diffM = input.summitElevM - input.cloudAltitudeM;
    if (diffM >= 100) {
      // Clouds sit below the summit — clear summit views above cloud sea
      const bonus = Math.min(14, 6 + (diffM / 500) * 8);
      cloudScore = Math.min(28, cloudScore + bonus);
      highlights.unshift('Above cloud deck');
    } else if (Math.abs(diffM) <= 200 && cloudPct >= 65) {
      cloudScore = Math.max(0, cloudScore - 4);
      warnings.push('Summit in clouds');
    }
  } else if (cloudPct <= 25) {
    highlights.push('Clear skies');
  }

  // 4. Ground temperature (max 18 pts, ideal 4..20 °C)
  let tempScore: number;
  if (tempC >= 4 && tempC <= 20) {
    tempScore = 18;
  } else if (tempC < 4) {
    if (tempC >= 0) {
      tempScore = 12 + (tempC / 4) * 6;
    } else {
      tempScore = Math.max(0, 12 + tempC * 1.2);
      warnings.push(`Freezing ${Math.round(tempC)}°C`);
    }
  } else {
    if (tempC <= 28) {
      tempScore = 18 - ((tempC - 20) / 8) * 8;
    } else {
      tempScore = Math.max(0, 10 - (tempC - 28) * 1.2);
      warnings.push(`Hot ${Math.round(tempC)}°C`);
    }
  }

  const rawScore = precipScore + windScore + cloudScore + tempScore;
  const score = Math.round(clamp(rawScore, 0, 100));
  const grade = scoreToGrade(score);

  const summary =
    warnings.length > 0
      ? `${grade} · ${warnings[0]}`
      : highlights.length > 0
        ? `${grade} · ${highlights.slice(0, 2).join(', ')}`
        : `${grade} summer conditions`;

  return {
    tourId: tour.id,
    score,
    grade,
    summary,
    warnings,
    metrics: {
      windKmh: input.windKmh,
      cloudPct: input.cloudPct,
      precipMm: input.precipMm,
      tempC: input.tempC,
    },
  };
}

function evaluateWinter(tour: SavedTour, input: TourConditionInput): TourScore {
  const warnings: string[] = [];
  const highlights: string[] = [];

  const dangerLevel = input.dangerLevel;
  const slabsExposure = input.slabsExposure;
  const snowDepthCm = input.snowDepthCm;
  const snowQuality = input.snowQuality;
  const windKmh = input.windKmh ?? 15;
  const precipMm = input.precipMm ?? 0;

  // 1. Avalanche danger level (max 35 pts)
  let avyScore: number;
  if (dangerLevel == null || dangerLevel <= 0) {
    avyScore = 22;
  } else if (dangerLevel <= 1.5) {
    avyScore = 35;
    highlights.push('Low avalanche DL 1');
  } else if (dangerLevel <= 2.5) {
    avyScore = 30;
    highlights.push('Moderate avalanche DL 2');
  } else if (dangerLevel <= 3.5) {
    avyScore = 16;
    warnings.push(`Avalanche DL ${Math.round(dangerLevel)}`);
  } else if (dangerLevel <= 4.5) {
    avyScore = 3;
    warnings.push(`Avalanche DL ${Math.round(dangerLevel)}`);
  } else {
    avyScore = 0;
    warnings.push('Avalanche DL 5 (Extreme)');
  }

  // 2. SLABS exposure (max 15 pts; 0..1 where lower is better)
  let slabsScore: number;
  if (slabsExposure == null) {
    slabsScore = 10;
  } else {
    const exp = clamp(slabsExposure, 0, 1);
    slabsScore = (1 - exp) * 15;
    if (exp >= 0.65) {
      warnings.push('High SLABS exposure');
    }
  }

  // 3. Snow depth (max 18 pts; >= 50 cm good, >= 80 cm optimal)
  let depthScore: number;
  if (snowDepthCm == null) {
    depthScore = 11;
  } else if (snowDepthCm >= 80) {
    depthScore = 18;
    highlights.push(`${Math.round(snowDepthCm)} cm snow`);
  } else if (snowDepthCm >= 50) {
    depthScore = 14 + ((snowDepthCm - 50) / 30) * 4;
    highlights.push(`${Math.round(snowDepthCm)} cm snow`);
  } else if (snowDepthCm >= 25) {
    depthScore = 7 + ((snowDepthCm - 25) / 25) * 7;
    if (snowDepthCm < 35) {
      warnings.push('Thin snowpack');
    }
  } else {
    depthScore = (Math.max(0, snowDepthCm) / 25) * 7;
    warnings.push('Thin snowpack');
  }

  // 4. Snow quality (max 12 pts; 0..100)
  let qualityScore: number;
  if (snowQuality == null) {
    qualityScore = 7;
  } else {
    const q = clamp(snowQuality, 0, 100);
    qualityScore = (q / 100) * 12;
    if (q >= 75) {
      highlights.push('Fresh snow');
    }
  }

  // 5. Wind strength (max 12 pts)
  let windScore: number;
  if (windKmh <= 15) {
    windScore = 12;
  } else if (windKmh <= 40) {
    windScore = 12 - ((windKmh - 15) / 25) * 8;
  } else {
    windScore = Math.max(0, 4 - ((windKmh - 40) / 30) * 4);
    warnings.push(`Strong wind ${Math.round(windKmh)} km/h`);
  }

  // 6. Precipitation (max 8 pts)
  let precipScore: number;
  if (precipMm <= 0.2) {
    precipScore = 8;
  } else if (precipMm <= 3.0) {
    precipScore = 8 - ((precipMm - 0.2) / 2.8) * 6;
  } else {
    precipScore = 0;
    warnings.push(`Heavy precip ${precipMm.toFixed(1)} mm/h`);
  }

  let rawScore =
    avyScore + slabsScore + depthScore + qualityScore + windScore + precipScore;

  // Hard cap on high/extreme avalanche danger so DL 4-5 never ranks as Fair/Good
  if (dangerLevel != null && dangerLevel >= 4.5) {
    rawScore = Math.min(rawScore, 18);
  } else if (dangerLevel != null && dangerLevel >= 3.5) {
    rawScore = Math.min(rawScore, 35);
  }

  const score = Math.round(clamp(rawScore, 0, 100));
  const grade = scoreToGrade(score);

  const summary =
    warnings.length > 0
      ? `${grade} · ${warnings[0]}`
      : highlights.length > 0
        ? `${grade} · ${highlights.slice(0, 2).join(', ')}`
        : `${grade} winter conditions`;

  return {
    tourId: tour.id,
    score,
    grade,
    summary,
    warnings,
    metrics: {
      windKmh: input.windKmh,
      cloudPct: input.cloudPct,
      precipMm: input.precipMm,
      tempC: input.tempC,
      snowDepthCm: input.snowDepthCm,
      snowQuality: input.snowQuality,
      dangerLevel: input.dangerLevel,
      slabsExposure: input.slabsExposure,
    },
  };
}

export function evaluateTourConditions(
  tour: SavedTour,
  season: SeasonMode,
  input: TourConditionInput
): TourScore {
  return season === 'winter'
    ? evaluateWinter(tour, input)
    : evaluateSummer(tour, input);
}

/**
 * Evaluates and ranks saved tours by attractiveness for the active season
 * using the provided per-tour condition sampler.
 */
export function rankToursByConditions(
  tours: SavedTour[],
  season: SeasonMode,
  getSample: (tour: SavedTour) => TourConditionInput
): Array<{ tour: SavedTour; evaluation: TourScore }> {
  const ranked = tours.map((tour) => ({
    tour,
    evaluation: evaluateTourConditions(tour, season, getSample(tour)),
  }));

  ranked.sort((a, b) => {
    if (b.evaluation.score !== a.evaluation.score) {
      return b.evaluation.score - a.evaluation.score;
    }
    return a.tour.name.localeCompare(b.tour.name);
  });

  return ranked;
}
