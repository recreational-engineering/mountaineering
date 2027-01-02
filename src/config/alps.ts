import type { FavoriteLocation, LayerId, SeasonMode, TourAttribute } from '../types';

export const ALPS_MAX_BOUNDS: [[number, number], [number, number]] = [
  [3.5, 42.8],
  [18.5, 49.2],
];

export const ALPS_WEATHER_BBOX: [number, number, number, number] = [4.5, 43.5, 17.5, 48.5];

export const ALPS_GEO_BBOX: [number, number, number, number] = [4.5, 43.5, 17.5, 48.5];

export const ALPINE_COUNTRIES = new Set(['CH', 'AT', 'FR', 'IT', 'DE', 'SI', 'LI']);

export const DEFAULT_VIEW = {
  lng: 11.4041,
  lat: 47.2692,
  zoom: 10.8,
  pitch: 44,
  bearing: 0,
  is3D: true,
};

export const DEFAULT_FAVORITES: FavoriteLocation[] = [
  {
    id: 'fav-innsbruck',
    name: 'Innsbruck',
    lat: 47.2692,
    lng: 11.4041,
    zoom: 11.5,
    country: 'AT',
    elevationM: 574,
    category: 'city',
    isDefault: true,
  },
  {
    id: 'fav-zugspitze',
    name: 'Zugspitze',
    lat: 47.4211,
    lng: 10.9854,
    zoom: 12.6,
    country: 'DE/AT',
    elevationM: 2962,
    category: 'peak',
    isDefault: true,
  },
  {
    id: 'fav-aachensee',
    name: 'Aachensee',
    lat: 47.4567,
    lng: 11.7072,
    zoom: 12.0,
    country: 'AT',
    elevationM: 929,
    category: 'region',
    isDefault: true,
  },
  {
    id: 'fav-zillertal',
    name: 'Zillertal',
    lat: 47.1667,
    lng: 11.8639,
    zoom: 11.4,
    country: 'AT',
    elevationM: 630,
    category: 'region',
    isDefault: true,
  },
  {
    id: 'fav-kitzsteinhorn',
    name: 'Kitzsteinhorn',
    lat: 47.1881,
    lng: 12.6875,
    zoom: 12.8,
    country: 'AT',
    elevationM: 3203,
    category: 'peak',
    isDefault: true,
  },
];

export const WEATHER_LAYERS: LayerId[] = ['cloud', 'wind', 'temp', 'precip'];

/** Listed under Terrain. Those that are also winter only are left out in summer. */
export const TERRAIN_LAYERS: LayerId[] = ['zones', 'slope', 'sun'];

export const WINTER_ONLY_LAYERS: LayerId[] = [
  'avalanche-detail',
  'avalanche-official',
  'slope',
  'snow-height',
  'new-snow-24',
  'new-snow-72',
  'snow-quality',
  'satellite-snow',
];

/** Listed only when switched on in the settings. */
export const NEW_SNOW_LAYERS: LayerId[] = ['new-snow-24', 'new-snow-72'];

export const ALL_TOUR_ATTRIBUTES: TourAttribute[] = ['hike', 'ski', 'bivy', 'hut', 'lake'];

export function getDefaultSeason(date = new Date()): SeasonMode {
  const month = date.getMonth(); // 0=Jan..11=Dec
  return month >= 4 && month <= 9 ? 'summer' : 'winter';
}

export function formatLocalDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Days that the forecast covers, for the date bar until the forecast itself is there. */
export function getForecastDays(now = new Date(), count = 5): string[] {
  return Array.from({ length: count }, (_, d) =>
    formatLocalDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + d, 12))
  );
}

/** For example "Thu 31 Dec". */
export function formatShortDay(day: string): string {
  const date = new Date(`${day}T12:00:00`);
  const part = (options: Intl.DateTimeFormatOptions) => date.toLocaleDateString('en-GB', options);
  return `${part({ weekday: 'short' })} ${date.getDate()} ${part({ month: 'short' })}`;
}

export function getDefaultTomorrowNoon(now = new Date()): { dateStr: string; hour: number } {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 12, 0, 0);
  return {
    dateStr: formatLocalDate(tomorrow),
    hour: 12,
  };
}

export const DEM_PRIMARY_TILES = ['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'];
export const DEM_FALLBACK_TILES = [
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
];

/** The server answers any version name with its newest map, so "latest" keeps offline copies valid. */
export const OPENFREEMAP_TILES = 'https://tiles.openfreemap.org/planet/latest/{z}/{x}/{y}.pbf';
/** Bundled, so names also show offline and a slow font server never holds up the map. */
export const GLYPHS_PATH = 'fonts/{fontstack}/{range}.pbf';


export const BASEMAP_SOURCES = {
  esriSatellite: [
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  ],
  swisstopoAerial: [
    'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg',
  ],
};

export const SWISS_BOUNDS: [number, number, number, number] = [5.85, 45.75, 10.6, 47.85];

export const EAWS_REGION_GROUPS = [
  'CH',
  'AT-02',
  'AT-03',
  'AT-04',
  'AT-05',
  'AT-06',
  'AT-07',
  'AT-08',
  'DE-BY',
  'FR',
  'IT-21',
  'IT-23',
  'IT-25',
  'IT-32-BZ',
  'IT-32-TN',
  'IT-34',
  'IT-36',
  'IT-57',
  'SI',
] as const;

export const AVALANCHE_PROVIDERS: Record<string, { name: string; url: string }> = {
  CH: { name: 'WSL Institute SLF', url: 'https://www.slf.ch/en/avalanche-bulletin-and-snow-situation/' },
  'AT-02': { name: 'Lawinenwarndienst Kärnten', url: 'https://avalanche.report/' },
  'AT-03': { name: 'Lawinenwarndienst Niederösterreich', url: 'https://www.lawinenwarndienst-niederoesterreich.at/' },
  'AT-04': { name: 'Lawinenwarndienst Oberösterreich', url: 'https://www.land-oberoesterreich.gv.at/lawinenwarndienst.htm' },
  'AT-05': { name: 'Lawinenwarndienst Salzburg', url: 'https://lawine.salzburg.at/' },
  'AT-06': { name: 'Lawinenwarndienst Steiermark', url: 'https://www.lawine-steiermark.at/' },
  'AT-07': { name: 'Lawinenwarndienst Tirol (Euregio)', url: 'https://avalanche.report/' },
  'AT-08': { name: 'Lawinenwarndienst Vorarlberg', url: 'https://warndienste.cnv.at/dibos/lawinen/' },
  'DE-BY': { name: 'Lawinenwarndienst Bayern', url: 'https://www.lawinenwarndienst-bayern.de/' },
  FR: { name: 'Météo-France (BRA)', url: 'https://meteofrance.com/meteo-montagne' },
  'IT-21': { name: 'ARPA Piemonte / AINEVA', url: 'https://bollettini.aineva.it/' },
  'IT-23': { name: 'Valle d’Aosta Avalanche Service', url: 'https://bollettinovalanghe.regione.vda.it/' },
  'IT-25': { name: 'ARPA Lombardia / AINEVA', url: 'https://bollettini.aineva.it/' },
  'IT-32-BZ': { name: 'South Tyrol (Euregio)', url: 'https://avalanche.report/' },
  'IT-32-TN': { name: 'Trentino (Euregio)', url: 'https://avalanche.report/' },
  'IT-34': { name: 'ARPAV Veneto / AINEVA', url: 'https://bollettini.aineva.it/' },
  'IT-36': { name: 'Friuli-Venezia Giulia / AINEVA', url: 'https://bollettini.aineva.it/' },
  'IT-57': { name: 'AINEVA', url: 'https://bollettini.aineva.it/' },
  SI: { name: 'ARSO Slovenia', url: 'https://meteo.arso.gov.si/met/sl/weather/bulletin/avalanche/' },
};

/** Matches the breakpoint in layout.css where the side panel becomes a bottom sheet. */
export const SHEET_LAYOUT_QUERY = 
  '(max-width: 820px) and (orientation: portrait), (max-width: 560px)';
