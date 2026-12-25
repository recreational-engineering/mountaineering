export type BasemapId = 'topo' | 'satellite';

export type LayerId = 'slope' | 'snow' | 'avalanche' | 'cloud' | 'wind';

export type CloudAltitude = 'total' | 'low' | 'mid' | 'high';

export type LayerStatus = 'idle' | 'loading' | 'live' | 'partial' | 'error';

export interface LayerState {
  visible: boolean;
  opacity: number;
  status: LayerStatus;
  detail?: string;
}

export interface MassifPreset {
  id: string;
  label: string;
  country: string;
  elevationM?: number;
  lng: number;
  lat: number;
  zoom: number;
  pitch: number;
  bearing: number;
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
  cloudTotal: Float32Array;
  cloudLow: Float32Array;
  cloudMid: Float32Array;
  cloudHigh: Float32Array;
  windSpeedKmh: Float32Array;
  windGustsKmh: Float32Array;
  windDirectionDeg: Float32Array;
  temperatureC: Float32Array;
  freezingLevelM: Float32Array;
}

export interface WeatherGrid {
  id: string;
  bbox: [number, number, number, number]; // [west, south, east, north]
  cols: number;
  rows: number;
  times: string[];
  points: WeatherGridPoint[]; // row-major: row 0 = south -> north, col 0 = west -> east
  fetchedAt: number;
}

export interface WeatherPointSample {
  time: string;
  snowDepthCm: number;
  cloudTotal: number;
  cloudLow: number;
  cloudMid: number;
  cloudHigh: number;
  windSpeedKmh: number;
  windGustsKmh: number;
  windDirectionDeg: number;
  temperatureC: number;
  freezingLevelM: number;
  source: 'point' | 'grid';
}

export interface AvalancheDangerRating {
  level: number; // 0 = no rating, 1..5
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
  dangerLabel: string;
  fillColor: string;
  ratings: AvalancheDangerRating[];
  problems: AvalancheProblem[];
  criticalAspects: string[];
  highlights?: string;
  activityComment?: string;
  validFrom?: string;
  validUntil?: string;
  providerName: string;
  providerUrl: string;
  bulletinDate?: string;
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

export interface PointInspection {
  dem: DemSample;
  weather: WeatherPointSample | null;
  avalanche: AvalancheRegionData | null;
  weatherLoading: boolean;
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

export interface AppUrlState {
  lng?: number;
  lat?: number;
  zoom?: number;
  pitch?: number;
  bearing?: number;
  basemap?: BasemapId;
  is3D?: boolean;
  layers?: LayerId[];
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

