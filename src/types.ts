import type { Hut, Zone } from './data/places';
import type { Station } from './data/stations';
import type { SeenSnow } from './data/snow-map';

export type SeasonMode = 'winter' | 'summer';

export type AppMode = 'location' | 'list' | 'tour';

export type BasemapId = 'topo' | 'satellite';

export type LayerId =
  | 'sun'
  | 'cloud'
  | 'wind'
  | 'temp'
  | 'precip'
  | 'avalanche-detail'
  | 'avalanche-official'
  | 'slope'
  | 'snow-height'
  | 'snow-quality'
  | 'new-snow-24'
  | 'new-snow-72'
  | 'zones'
  | 'satellite-snow';

export type WeatherLayerId =
  | 'cloud'
  | 'wind'
  | 'temp'
  | 'precip'
  | 'snow-height'
  | 'snow-quality'
  | 'new-snow-24'
  | 'new-snow-72';

export type TourAttribute = 'hike' | 'ski' | 'bivy' | 'hut' | 'lake';

export type LayerStatus = 'idle' | 'loading' | 'live' | 'partial' | 'cached' | 'unavailable' | 'error';

export interface LayerState {
  visible: boolean;
  status: LayerStatus;
  detail?: string;
}

export interface FavoriteLocation {
  id: string;
  name: string;
  lat: number;
  lng: number;
  zoom: number;
  country?: string;
  elevationM?: number;
  category?: 'peak' | 'hut' | 'city' | 'region';
  isDefault?: boolean;
}

export interface PinLocation {
  lng: number;
  lat: number;
  elevationM: number;
  name?: string;
  category?: 'peak' | 'hut' | 'city' | 'point';
}

export interface ViewportRange {
  min: number;
  max: number;
  unit: string;
  label: string;
  mode?: string;
  subLabel?: string;
}

export interface DemSample {
  lng: number;
  lat: number;
  elevation: number;
  slopeDeg: number;
  aspectDeg: number;
  aspectCardinal: string;
}

export interface WeatherGridPoint {
  lng: number;
  lat: number;
  elevation: number;
  times: string[];
  snowDepthCm: Float32Array;
  snowfallCm: Float32Array;
  cloudTotal: Float32Array;
  cloudLow: Float32Array;
  cloudMid: Float32Array;
  cloudHigh: Float32Array;
  cloud925: Float32Array;
  cloud850: Float32Array;
  cloud750: Float32Array;
  cloud700: Float32Array;
  cloud600: Float32Array;
  cloud500: Float32Array;
  gh925: Float32Array;
  gh850: Float32Array;
  gh750: Float32Array;
  gh700: Float32Array;
  gh600: Float32Array;
  gh500: Float32Array;
  windSpeedKmh: Float32Array;
  windGustsKmh: Float32Array;
  windDirectionDeg: Float32Array;
  temperatureC: Float32Array;
  precipMm: Float32Array;
  rainMm: Float32Array;
  freezingLevelM: Float32Array;
  snowQuality: Float32Array;
  snowAgeHours: Float32Array;
  freshSnow24hCm: Float32Array;
  freshSnow72hCm: Float32Array;
}

export interface WeatherGrid {
  id: string;
  bbox: [number, number, number, number]; // [west, south, east, north]
  cols: number;
  rows: number;
  times: string[];
  points: WeatherGridPoint[]; // row-major: row 0 = south -> north, col 0 = west -> east
  fetchedAt: number;
  isCached?: boolean;
}

export interface WeatherPointSample {
  time: string;
  snowDepthCm: number;
  snowfallCm: number;
  cloudTotal: number;
  cloudLow: number;
  cloudMid: number;
  cloudHigh: number;
  cloudAltitudeM: number | null;
  cloudOffsetFromPinM: number | null;
  windSpeedKmh: number;
  windGustsKmh: number;
  windDirectionDeg: number;
  temperatureC: number;
  precipMm: number;
  rainMm: number;
  freezingLevelM: number;
  snowQuality: number;
  snowAgeHours: number;
  freshSnow24hCm: number;
  freshSnow72hCm: number;
  snowQualityLabel: string;
  source: 'point' | 'grid' | 'cache';
}

export interface AvalancheDangerRating {
  level: number; // 0 = no rating, 1..5
  numericLevel: number; // supports sub-levels e.g. 2.67, 3.0, 3.33
  subdivision?: 'minus' | 'neutral' | 'plus';
  label: string;
  mainValue: string;
  lowerBound?: string;
  upperBound?: string;
  validTimePeriod?: string;
  aspects?: string[];
}

export interface AvalancheProblem {
  problemType: string;
  label: string;
  aspects: string[];
  lowerBound?: string;
  upperBound?: string;
  dangerRatingValue?: string;
  avalancheSize?: number;
  snowpackStability?: string;
  frequency?: string;
  comment?: string;
}

export interface AvalancheRegionData {
  regionId: string;
  regionGroup: string;
  regionName: string;
  maxLevel: number; // 0 = no rating, 1..5
  numericDL: number; // continuous DL with sub-level
  subdivision?: 'minus' | 'neutral' | 'plus';
  amLevel?: number;
  pmLevel?: number;
  criticalElevationM: number | null;
  elevationDirection: 'above' | 'below' | 'all';
  dangerLabel: string;
  fillColor: string;
  ratings: AvalancheDangerRating[];
  problems: AvalancheProblem[];
  criticalAspects: string[];
  highlights?: string;
  activityComment?: string;
  validFrom?: string;
  validUntil?: string;
  publicationTime?: string;
  providerName: string;
  providerUrl: string;
  bulletinDate?: string;
  /** The selected day has no bulletin yet, this is the newest one before or the saved one. */
  isForOtherDay?: boolean;
  centroid?: [number, number];
  bbox?: [number, number, number, number];
}

export interface WarningFlag {
  code: 'fresh_snow' | 'wind_loading' | 'rain_on_snow' | 'wet_snow';
  label: string;
  detail: string;
  severity: 'warn' | 'high';
}

export interface SlabsBreakdown {
  available: boolean;
  msa40Deg: number;
  localSlopeDeg: number;
  aspectDeg: number;
  aspectCardinal: string;
  elevationM: number;
  dangerLevel: number;
  dangerSubLevel?: 'minus' | 'neutral' | 'plus';
  effectiveDL: number;
  criticalElevationM: number | null;
  elevationDirection: 'above' | 'below' | 'all';
  dceM: number;
  aof: number;
  relativeRisk: number;
  exposureScore: number; // 0..1 continuous fuzzy scale
  tier: 'lower' | 'elevated' | 'high' | 'extreme' | 'unavailable';
  snowlineMaskFactor: number; // 0..1
  snowDepthCm: number | null;
  warningFlags: WarningFlag[];
  demResolutionM: number;
  regionId: string | null;
  regionName: string | null;
  providerName: string | null;
  providerUrl: string | null;
  problems: AvalancheProblem[];
  bulletinDate?: string;
  validPeriod?: 'am' | 'pm' | 'all_day';
}

export interface SlabsRegionSummary {
  id: string;
  regionName: string;
  bbox: [number, number, number, number];
  centroid: [number, number];
  rings: number[][][];
  numericDL: number;
  amLevel?: number;
  pmLevel?: number;
  criticalElevationM: number | null;
  elevationDirection: 'above' | 'below' | 'all';
  criticalAspectsMask: number; // 8-bit bitmask: N=1, NE=2, E=4, SE=8, S=16, SW=32, W=64, NW=128
}

export interface WorkerSnowGrid {
  bbox: [number, number, number, number];
  cols: number;
  rows: number;
  snowDepthCm: Float32Array;
}

export interface EawsRegionProperties {
  id: string;
  regionGroup: string;
  bbox: [number, number, number, number];
  name?: string;
  dangerLevel?: number;
  dangerLabel?: string;
  fillColor?: string;
  regionName?: string;
  hasBulletin?: boolean;
}

export interface TourWaypoint {
  id: string;
  lng: number;
  lat: number;
  elevation: number;
  slopeDeg: number;
  label?: string;
}

export interface TourProfilePoint {
  distanceM: number;
  lng: number;
  lat: number;
  elevation: number;
  slopeDeg: number;
}

export interface TourStats {
  distanceKm: number;
  ascentM: number;
  descentM: number;
  minElevationM: number;
  maxElevationM: number;
  maxSlopeDeg: number;
  steepPercent30: number;
  estimatedMinutes: number;
}

/** A place that a tour can lead to. */
export interface TourGoal {
  name: string;
  kind: 'peak' | 'hut' | 'bivy' | 'saddle' | 'lake' | 'point';
  lng: number;
  lat: number;
  elevationM: number;
}

export interface TourStart {
  /** Name of the parking place or of the place next to it. */
  name: string;
  lng: number;
  lat: number;
  elevationM: number;
}

/** What the trail network knows about a route that it found. */
/** What a route leads over. */
export interface TourWay {
  hasFerrata: boolean;
  hasGlacier: boolean;
  /** Metres that follow no mapped trail. */
  offTrailM: number;
  /** Share of the route on mapped ski tour lines, pistes and roads, 0 to 1. */
  skiShare: number;
}

export interface TourRoute extends TourWay {
  start: TourStart;
  goal: TourGoal;
  /** The same way back. False for loops, which already end at the start, and for one-way routes. */
  isOutAndBack: boolean;
  /** Highest grade on the SAC hiking scale, 1 to 6, or 0 where no part has a grade. */
  sacGrade: number;
}

export interface RoutePlan extends TourRoute {
  /** From start to goal, or the whole way of a loop. [lng, lat, elevation in m] */
  line: Array<[number, number, number]>;
  distanceM: number;
  ascentM: number;
  descentM: number;
}

/** Speeds behind the time estimate of a tour. */
export interface PaceSettings {
  /** Metres of climb per hour on foot. */
  hikeUp: number;
  /** Metres of descent per hour on foot. */
  hikeDown: number;
  /** Metres of climb per hour on skis. */
  skiUp: number;
  /** Metres of descent per hour on skis. */
  skiDown: number;
  /** Metres per hour along the way. */
  flat: number;
  /** Minutes of rest after every two hours. */
  breakMin: number;
  /** Minutes of rest at the highest point. */
  topBreakMin: number;
}

export interface HomeLocation {
  name: string;
  lng: number;
  lat: number;
}

export interface SavedTour {
  id: string;
  name: string;
  region?: string;
  attributes: TourAttribute[];
  waypoints: TourWaypoint[];
  gpxXml?: string;
  createdAt: number;
  isSeed?: boolean;
  /** Missing on tours that were drawn freely or imported. */
  route?: TourRoute;
  /** Of tours that were tapped along the trails. */
  way?: TourWay;
}

/** Tours of a later group are always listed below those of an earlier one. */
export type TourGroup = 'Rated' | 'No bulletin' | 'Too long today' | 'No forecast';

export interface TourChip {
  text: string;
  tone: 'good' | 'warn' | 'bad' | 'plain';
}

export interface TourScore {
  tourId: string;
  score: number; // 0..100
  grade: 'Best fit' | 'OK' | 'Weak' | 'Poor';
  group: TourGroup;
  /** At most 3, the one that limits the score first. */
  chips: TourChip[];
  /** Best time on tour in local hours, 7.25 is 07:15. Null where no time fits or without a forecast. */
  window: { startHour: number; endHour: number } | null;
  /** With breaks and the way back. */
  durationMin: number;
  metrics: {
    /** Strongest wind at the top, with the effect of the terrain as on the map. */
    windKmh?: number;
    /** Mean at the top. */
    cloudPct?: number;
    /** Sum during the tour. */
    precipMm?: number;
    /** Highest air temperature on the way up. */
    tempC?: number;
    windChillC?: number;
    /** At the start of a ski tour, the most on the way of a hike. */
    snowDepthCm?: number;
    snowQuality?: number;
    newSnow24hCm?: number;
    /** Climb without enough snow to ski. */
    carrySkisM?: number;
    /** Of the official bulletin, missing where there is none. */
    dangerLevel?: number;
    /** 0 to 1 on the riskiest part, missing without a bulletin. */
    slabsExposure?: number;
    /** Steepest slope on or next to the route. */
    steepestDeg?: number;
  };
}

export interface SearchSuggestion {
  id: string;
  name: string;
  subtitle: string;
  kind: 'tour' | 'peak' | 'hut' | 'city';
  lat?: number;
  lng?: number;
  elevationM?: number;
  tourId?: string;
  score: number;
}

export interface PointInspection {
  dem: DemSample;
  weather: WeatherPointSample | null;
  /** All hours of the selected day, empty while unknown. */
  day?: WeatherPointSample[];
  /** Minutes with sun in each hour of the selected day past the mountains around, for a clear sky. */
  sunMinutes?: number[];
  /** Closed areas around the place. */
  zones?: Zone[];
  hut?: Hut | null;
  /** Weather station at the pin, with the forecast for the time of its reading. */
  station?: { reading: Station; forecast: WeatherPointSample | null } | null;
  /** What the newest clear satellite image shows. Undefined while loading, null if it is hidden. */
  seenSnow?: SeenSnow | null;
  avalanche: AvalancheRegionData | null;
  slabs: SlabsBreakdown | null;
  weatherLoading: boolean;
  placeName?: string;
  category?: 'peak' | 'hut' | 'city' | 'point';
}

export interface GeocodeResult {
  name: string;
  admin1?: string;
  countryCode: string;
  elevation?: number;
  lng: number;
  lat: number;
  featureCode?: string;
}

export interface AppSettings {
  seasonOverride: SeasonMode | null;
  is3D: boolean;
  hillshade: boolean;
  snowlineMask: boolean;
  windArrows: boolean;
  /** Distance bar on the map. Not `showScale`: that also stood for the legend in stored settings. */
  distanceScale: boolean;
  /** Marker at the device position. */
  showLocation: boolean;
  /** Measured snow and wind of weather stations on the map. */
  showStations: boolean;
  /** The new snow layers in the layer menu. */
  showNewSnow: boolean;
  /** Where drives to a tour begin. */
  home: HomeLocation;
  /** How fast tours are walked. */
  pace: PaceSettings;
}

export interface AppUrlState {
  lng?: number;
  lat?: number;
  zoom?: number;
  pitch?: number;
  bearing?: number;
  basemap?: BasemapId;
  is3D?: boolean;
  season?: SeasonMode;
  mode?: AppMode;
  date?: string;
  hour?: number;
  layers?: LayerId[];
  pin?: { lng: number; lat: number; name?: string };
}

export type GeoJsonGeometry =
  | { type: 'Point'; coordinates: [number, number] | number[] }
  | { type: 'LineString'; coordinates: number[][] }
  | { type: 'Polygon'; coordinates: number[][][] }
  | { type: 'MultiPolygon'; coordinates: number[][][][] };

export interface GeoJsonFeature<
  G extends GeoJsonGeometry = GeoJsonGeometry,
  P = Record<string, unknown>,
> {
  type: 'Feature';
  geometry: G;
  properties: P;
}

export interface GeoJsonFeatureCollection<
  G extends GeoJsonGeometry = GeoJsonGeometry,
  P = Record<string, unknown>,
> {
  type: 'FeatureCollection';
  features: Array<GeoJsonFeature<G, P>>;
}

export interface OfflineMapPack {
  id: string;
  name: string;
  kind: 'tour' | 'area';
  tourId?: string;
  bbox: [number, number, number, number];
  basemap: BasemapId;
  includeBothBasemaps?: boolean;
  season: SeasonMode;
  zooms: number[];
  format?: number;
  tileCount: number;
  bytesTotal: number;
  hasWeather: boolean;
  hasAvalanche: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface OfflineStorageStats {
  supported: boolean;
  totalTiles: number;
  downloadedTiles: number;
  passiveTiles: number;
  totalBytes: number;
  downloadedBytes: number;
  packCount: number;
  packs: OfflineMapPack[];
}

export interface OfflineDownloadProgress {
  packId: string;
  phase: 'tiles' | 'weather' | 'avalanche' | 'done';
  done: number;
  total: number;
  cached: number;
  failed: number;
  bytesDownloaded: number;
  message: string;
}

