import type { MassifPreset } from '../types';

export const ALPS_MAX_BOUNDS: [[number, number], [number, number]] = [
  [3.5, 42.8],
  [18.5, 49.2],
];

export const ALPS_WEATHER_BBOX: [number, number, number, number] = [5.5, 44.0, 16.5, 48.0];

export const ALPS_GEO_BBOX: [number, number, number, number] = [4.5, 43.5, 17.5, 48.5];

export const ALPINE_COUNTRIES = new Set(['CH', 'AT', 'FR', 'IT', 'DE', 'SI', 'LI']);

export const DEFAULT_VIEW = {
  lng: 7.705,
  lat: 45.978,
  zoom: 12.1,
  pitch: 46,
  bearing: -24,
  is3D: true,
};

export const MASSIF_PRESETS: MassifPreset[] = [
  {
    id: 'alps',
    label: 'Entire Alps',
    country: 'EU',
    lng: 10.6,
    lat: 46.5,
    zoom: 7.0,
    pitch: 0,
    bearing: 0,
  },
  {
    id: 'matterhorn',
    label: 'Matterhorn',
    country: 'CH/IT',
    elevationM: 4478,
    lng: 7.6586,
    lat: 45.9766,
    zoom: 12.8,
    pitch: 54,
    bearing: -32,
  },
  {
    id: 'mont-blanc',
    label: 'Mont Blanc',
    country: 'FR/IT',
    elevationM: 4805,
    lng: 6.8652,
    lat: 45.8326,
    zoom: 12.4,
    pitch: 52,
    bearing: 18,
  },
  {
    id: 'eiger',
    label: 'Eiger',
    country: 'CH',
    elevationM: 3967,
    lng: 8.0054,
    lat: 46.5776,
    zoom: 13.0,
    pitch: 56,
    bearing: 145,
  },
  {
    id: 'stubai',
    label: 'Stubai',
    country: 'AT',
    elevationM: 3507,
    lng: 11.161,
    lat: 47.001,
    zoom: 12.2,
    pitch: 48,
    bearing: -20,
  },
  {
    id: 'ortler',
    label: 'Ortler',
    country: 'IT',
    elevationM: 3905,
    lng: 10.545,
    lat: 46.509,
    zoom: 12.5,
    pitch: 50,
    bearing: -40,
  },
  {
    id: 'grossglockner',
    label: 'Grossglockner',
    country: 'AT',
    elevationM: 3798,
    lng: 12.6947,
    lat: 47.0742,
    zoom: 12.6,
    pitch: 52,
    bearing: 28,
  },
  {
    id: 'bernina',
    label: 'Piz Bernina',
    country: 'CH/IT',
    elevationM: 4049,
    lng: 9.9081,
    lat: 46.3823,
    zoom: 12.6,
    pitch: 52,
    bearing: -15,
  },
  {
    id: 'zugspitze',
    label: 'Zugspitze',
    country: 'DE/AT',
    elevationM: 2962,
    lng: 10.9854,
    lat: 47.4211,
    zoom: 12.9,
    pitch: 50,
    bearing: 160,
  },
];

export const DEM_PRIMARY_TILES = ['https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'];
export const DEM_FALLBACK_TILES = [
  'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
];

export const BASEMAP_SOURCES = {
  opentopomap: [
    'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
    'https://b.tile.opentopomap.org/{z}/{x}/{y}.png',
    'https://c.tile.opentopomap.org/{z}/{x}/{y}.png',
  ],
  swisstopoTopo: [
    'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg',
  ],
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
