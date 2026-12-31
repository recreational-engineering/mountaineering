/**
 * All numbers behind the ranking of tours. Speeds match the times that tour
 * descriptions give, the avalanche limits follow the graphic reduction method. The rest are judgments that may be tuned.
 */
export const RULES = {
  /** Metres per hour, up, down or along. Skiing down takes a third of the time that going up takes. */
  pace: { hikeUp: 400, hikeDown: 600, skiUp: 400, skiDown: 1200, flat: 4000, skiDownFlat: 12_000, legM: 200 },
  breaks: { everyMin: 120, eachMin: 15, atTopMin: 30 },
  day: { leaveHomeHour: 5, getReadyMin: 15, reserveHours: { winter: 2, summer: 1 } },
  way: { loopWithinM: 500, topToleranceM: 30, topZoneM: 200 },

  /** [value with full marks, value with none] */
  scale: {
    hikeRainMm: [0, 10],
    hikeWindKmh: [20, 60],
    cloudPct: [20, 100],
    heatC: [22, 30],
    windChillC: [0, -28],
    pathSnowCm: [5, 30],
    exposure: [0, 0.65],
    snowQuality: [100, 0],
    startSnowCm: [40, 10],
    skiWindKmh: [15, 50],
    skiPrecipMm: [0, 8],
  },
  weight: {
    hike: { rain: 30, wind: 25, sky: 20, temperature: 15, pathSnow: 10 },
    ski: { snowQuality: 15, startSnow: 15, wind: 12, sky: 10, rain: 5, temperature: 3 },
    avalanche: 40,
  },
  /** [from this value on, highest score], the worst first */
  cap: {
    hikeRainMmh: [[4, 40]],
    hikeWindKmh: [[60, 20], [40, 55]],
    skiWindKmh: [[60, 20], [40, 59]],
    windChillC: [[-28, 25]],
    pathSnowCm: [[50, 25], [20, 45]],
    carrySkisM: [[300, 30], [100, 59]],
    /** Exposure and the score it leaves, blended in between, so that tours stay in order. */
    exposure: [[0.35, 69], [0.65, 39], [1, 15]],
    thunderstorm: 25,
    thunderPossible: 60,
    level5: 5,
    level4Steep: 20,
    level4: 39,
    tooSteepForLevel: 35,
    /** Such slopes ask for care at level 2, but are not ruled out. */
    steepAtModerate: 59,
    newSnowOrWarning: 59,
    noBulletinSteep: 49,
    noBulletin: 59,
    tooLong: 39,
  },
  thunder: { share: 0.3, rainMmh: 0.2, dryFromHour: 12 },
  /** A snow quality from `freshQuality` on means a fall in the last 12 hours, or a big one in the last 24. */
  snow: { carryBelowCm: 20, skiFromCm: 30, newSnowCm: 30, freshQuality: 85 },

  avalanche: {
    steepDeg: 30,
    /** Gentler ground does not count, in between it counts partly. */
    gentleDeg: 25,
    /** From this slope angle on a tour is too steep for the danger level. */
    maxDegAtLevel: { 2: 40, 3: 35, 4: 30, 5: 30 } as Record<number, number>,
    /** Steeper ground is rock, where no slab can lie. */
    rockDeg: 55,
    /** A slope must be passed for this long to count as too steep, or to count as steep at all. */
    minLengthM: 50,
    riskiestM: 250,
    /** Only orders the tours without a bulletin and is never shown. */
    assumedLevel: 3,
    besideM: 40,
    aboveM: 150,
    /** Slopes above can reach the route along a line at least this steep, when they face it. */
    runoutDeg: 25,
    facingDeg: 45,
    aboveLevelsMilder: 1,
  },
  grade: { best: 70, ok: 50, weak: 40 },
  /** Forecast points further apart than about 14 km say too little about one mountain. */
  minForecastLevel: 3,
};
