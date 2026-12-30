import type { LayerSpecification } from 'maplibre-gl';

const HALO = { 'text-halo-color': 'rgba(0, 0, 0, 0.85)', 'text-halo-width': 1.8 };

/**
 * Peak names. The bundled peaks leave out knolls in the valley (see scripts/build-ski-map.mjs), so
 * a peak name always stands on a real mountain.
 */
export const PEAK_LABEL_LAYER: LayerSpecification = {
  id: 'alps-peak-labels',
  type: 'symbol',
  source: 'ski',
  'source-layer': 'peak',
  minzoom: 10,
  layout: {
    'text-field': [
      'case',
      ['has', 'ele'],
      ['concat', '▲ ', ['get', 'name'], '\n', ['to-string', ['get', 'ele']], ' m'],
      ['concat', '▲ ', ['get', 'name']],
    ],
    'text-font': ['Noto Sans Bold'],
    'text-size': ['interpolate', ['linear'], ['zoom'], 10, 10, 13, 12.5],
    'text-padding': 4,
    // The peak that rises highest above its surroundings wins where names would overlap
    'symbol-sort-key': ['-', 0, ['get', 'rise']],
  },
  paint: { 'text-color': '#ffffff', ...HALO },
};

/** Towns and villages. Placed before peaks, so a peak name never pushes a town name away. */
export const TOWN_LABEL_LAYER: LayerSpecification = {
  id: 'alps-town-labels',
  type: 'symbol',
  source: 'openfreemap',
  'source-layer': 'place',
  minzoom: 6,
  filter: [
    'match',
    ['get', 'class'],
    'city',
    true,
    'town',
    ['>=', ['zoom'], 9],
    'village',
    ['>=', ['zoom'], 11],
    'hamlet',
    ['>=', ['zoom'], 13.5],
    false,
  ],
  layout: {
    'text-field': ['coalesce', ['get', 'name'], ['get', 'name_en']],
    'text-font': ['Noto Sans Bold'],
    'text-size': [
      'interpolate',
      ['linear'],
      ['zoom'],
      6,
      ['match', ['get', 'class'], 'city', 11, 10],
      13,
      ['match', ['get', 'class'], 'city', 18, 'town', 15, 'village', 12.5, 11],
    ],
    'text-max-width': 8,
    'text-padding': 6,
    'symbol-sort-key': ['get', 'rank'],
  },
  paint: { 'text-color': '#e3e8ec', ...HALO },
};
