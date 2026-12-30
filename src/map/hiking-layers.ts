import type { ExpressionSpecification, LayerSpecification } from 'maplibre-gl';

/** Long-distance, regional and local routes. */
const COLOR: ExpressionSpecification = [
  'match',
  ['get', 'kind'],
  'far',
  '#ff6b5e',
  'regional',
  '#ffb020',
  '#ffe08a',
];

const source = 'hiking';
const round = { 'line-cap': 'round', 'line-join': 'round' } as const;
const width = (far: number, near: number): ExpressionSpecification => [
  'interpolate',
  ['linear'],
  ['zoom'],
  9,
  far,
  16,
  near,
];

/** Local routes first, so the more important ones are drawn on top. */
const LINES = [
  { suffix: '-local', layer: 'route_local', minzoom: 11, core: width(0.6, 2.6), casing: width(1.2, 4.6) },
  { suffix: '', layer: 'route', minzoom: 8, core: width(1, 3.4), casing: width(2, 5.8) },
];

export const HIKING_LINE_LAYERS: LayerSpecification[] = LINES.flatMap(
  ({ suffix, layer, minzoom, core, casing }): LayerSpecification[] => [
    {
      id: `hiking${suffix}-casing`,
      type: 'line',
      source,
      'source-layer': layer,
      minzoom,
      layout: round,
      paint: { 'line-color': '#0b0c0d', 'line-width': casing, 'line-opacity': 0.7 },
    },
    {
      id: `hiking${suffix}`,
      type: 'line',
      source,
      'source-layer': layer,
      minzoom,
      layout: round,
      paint: { 'line-color': COLOR, 'line-width': core },
    },
  ]
);

/** Route numbers and names, written along their own line and only when zoomed in. */
export const HIKING_LABEL_LAYERS: LayerSpecification[] = LINES.map(({ suffix, layer }) => ({
  id: `hiking${suffix}-label`,
  type: 'symbol',
  source,
  'source-layer': layer,
  minzoom: suffix ? 14 : 12.5,
  filter: ['has', 'label'],
  layout: {
    'symbol-placement': 'line',
    'symbol-spacing': 420,
    'text-field': ['get', 'label'],
    'text-font': ['Noto Sans Bold'],
    'text-size': 10.5,
    'text-offset': [0, 0.9],
    'text-max-angle': 35,
  },
  paint: { 'text-color': COLOR, 'text-halo-color': 'rgba(0, 0, 0, 0.85)', 'text-halo-width': 1.5 },
}));

export const HIKING_LAYER_IDS = [...HIKING_LINE_LAYERS, ...HIKING_LABEL_LAYERS].map((l) => l.id);
