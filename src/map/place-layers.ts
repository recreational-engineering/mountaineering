import type { ExpressionSpecification, FillLayerSpecification, LayerSpecification, LineLayerSpecification } from 'maplibre-gl';
import { ZONE_COLORS } from '../config/scales';

const COLOR: ExpressionSpecification = [
  'match',
  ['get', 'rule'],
  'closed',
  ZONE_COLORS.closed,
  'avoid',
  ZONE_COLORS.avoid,
  ZONE_COLORS.paths,
];

/** Areas closed on the selected day. The map holds only those, see `setZones`. */
export const ZONE_LAYERS: [FillLayerSpecification, LineLayerSpecification] = [
  {
    id: 'layer-zones',
    type: 'fill',
    source: 'zones',
    paint: { 'fill-color': COLOR, 'fill-opacity': 0.36 },
  },
  {
    id: 'layer-zones-outline',
    type: 'line',
    source: 'zones',
    layout: { 'line-join': 'round' },
    paint: {
      'line-color': COLOR,
      'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.6, 14, 2.2],
    },
  },
];
export const ZONE_LAYER_IDS = ZONE_LAYERS.map((l) => l.id);

export const HUT_LAYER: LayerSpecification = {
  id: 'huts',
  type: 'symbol',
  source: 'huts',
  minzoom: 10,
  layout: {
    'icon-image': 'alpine-hut',
    'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.42, 13, 0.72],
    'text-field': ['step', ['zoom'], '', 12, ['get', 'name']],
    'text-font': ['Noto Sans Bold'],
    'text-size': 11,
    'text-offset': [0, 1.15],
    'text-anchor': 'top',
    'text-optional': true,
    // Staffed huts win over shelters where they would overlap
    'symbol-sort-key': ['match', ['get', 'kind'], 'hut', 0, 1],
  },
  paint: { 'text-color': '#ffd27a', 'text-halo-color': 'rgba(0, 0, 0, 0.85)', 'text-halo-width': 1.8 },
};
