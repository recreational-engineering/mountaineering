import type { ExpressionSpecification, FilterSpecification, LayerSpecification } from 'maplibre-gl';

/** Colours of the piste signs used in Europe. Black runs are light grey on the dark map. */
const PISTE_COLOR: ExpressionSpecification = [
  'match',
  ['get', 'kind'],
  'nordic',
  '#4fd1c5',
  'skitour',
  '#c792ea',
  'sled',
  '#f2a07b',
  [
    'match',
    ['get', 'diff'],
    'novice',
    '#3ecf6b',
    'easy',
    '#3d9bff',
    'intermediate',
    '#ff4d4d',
    ['advanced', 'expert', 'extreme'],
    '#0b0c0d',
    'freeride',
    '#ffb020',
    '#3d9bff',
  ],
];

const IS_BLACK: FilterSpecification = [
  'all',
  ['==', ['get', 'kind'], 'downhill'],
  ['match', ['get', 'diff'], ['advanced', 'expert', 'extreme'], true, false],
];
const DOWNHILL: FilterSpecification = ['==', ['get', 'kind'], 'downhill'];

const source = 'ski';
const lineWidth = (a: number, b: number, c: number): ExpressionSpecification => [
  'interpolate',
  ['linear'],
  ['zoom'],
  9,
  a,
  13,
  b,
  17,
  c,
];
const round = { 'line-cap': 'round', 'line-join': 'round' } as const;

/** Every piste and lift as lines on the ground. */
export const SKI_LINE_LAYERS: LayerSpecification[] = [
  {
    id: 'ski-piste-area',
    type: 'fill',
    source,
    'source-layer': 'piste_area',
    minzoom: 11,
    filter: DOWNHILL,
    paint: { 'fill-color': PISTE_COLOR, 'fill-opacity': 0.22 },
  },
  {
    id: 'ski-piste-other',
    type: 'line',
    source,
    'source-layer': 'piste',
    minzoom: 10,
    filter: ['!', DOWNHILL],
    layout: { 'line-join': 'round' },
    paint: {
      'line-color': PISTE_COLOR,
      'line-width': lineWidth(0.8, 1.5, 3),
      'line-dasharray': [3, 2],
      'line-opacity': 0.85,
    },
  },
  {
    id: 'ski-piste-casing',
    type: 'line',
    source,
    'source-layer': 'piste',
    filter: DOWNHILL,
    layout: round,
    paint: {
      'line-color': ['case', IS_BLACK as ExpressionSpecification, '#e8eaec', '#0b0c0d'],
      'line-width': lineWidth(1.6, 4.4, 8.5),
      'line-opacity': 0.8,
    },
  },
  {
    id: 'ski-piste',
    type: 'line',
    source,
    'source-layer': 'piste',
    filter: DOWNHILL,
    layout: round,
    paint: { 'line-color': PISTE_COLOR, 'line-width': lineWidth(1, 2.6, 5.5) },
  },
  {
    id: 'ski-lift-casing',
    type: 'line',
    source,
    'source-layer': 'lift',
    paint: { 'line-color': '#0b0c0d', 'line-width': lineWidth(1.6, 4, 6.5), 'line-opacity': 0.8 },
  },
  {
    id: 'ski-lift',
    type: 'line',
    source,
    'source-layer': 'lift',
    filter: ['!=', ['get', 'kind'], 'gondola'],
    paint: {
      'line-color': '#ffffff',
      'line-width': lineWidth(0.7, 1.6, 2.6),
      'line-dasharray': [4, 2],
    },
  },
  {
    id: 'ski-gondola',
    type: 'line',
    source,
    'source-layer': 'lift',
    filter: ['==', ['get', 'kind'], 'gondola'],
    paint: { 'line-color': '#ffffff', 'line-width': lineWidth(1, 2.4, 4) },
  },
  {
    id: 'ski-station',
    type: 'circle',
    source,
    'source-layer': 'station',
    minzoom: 12,
    paint: {
      'circle-color': '#ffffff',
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 12, 2, 16, 4.5],
      'circle-stroke-color': '#0b0c0d',
      'circle-stroke-width': 1.2,
      'circle-pitch-alignment': 'map',
    },
  },
];

/** Names and numbers, written along their own line and only when zoomed in. */
export const SKI_LABEL_LAYERS: LayerSpecification[] = [
  ['ski-piste-label', 'piste', 14] as const,
  ['ski-lift-label', 'lift', 13] as const,
].map(([id, layer, minzoom]) => ({
  id,
  type: 'symbol',
  source,
  'source-layer': layer,
  minzoom,
  filter: ['has', 'label'],
  layout: {
    'symbol-placement': 'line',
    'symbol-spacing': 380,
    'text-field': ['get', 'label'],
    'text-font': ['Noto Sans Bold'],
    'text-size': 10.5,
    'text-offset': [0, 0.9],
    'text-max-angle': 35,
  },
  paint: {
    'text-color': '#ffffff',
    'text-halo-color': 'rgba(0, 0, 0, 0.85)',
    'text-halo-width': 1.5,
  },
}));

export const SKI_LAYER_IDS = [...SKI_LINE_LAYERS, ...SKI_LABEL_LAYERS].map((l) => l.id);
