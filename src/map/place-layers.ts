import type {
  CircleLayerSpecification,
  ExpressionSpecification,
  FillLayerSpecification,
  LayerSpecification,
  LineLayerSpecification,
  SymbolLayerSpecification,
} from 'maplibre-gl';
import { ZONE_COLORS } from '../config/scales';

const COLOR: ExpressionSpecification = [
  'match',
  ['get', 'rule'],
  'closed',
  ZONE_COLORS.closed,
  'avoid',
  ZONE_COLORS.avoid,
  'paths',
  ZONE_COLORS.paths,
  ZONE_COLORS.reserve,
];

/** Reserves without a rule are paler, so that closures stand out. */
export const zoneFillOpacity = (opacity: number): ExpressionSpecification => [
  'match',
  ['get', 'rule'],
  'reserve',
  opacity * 0.33,
  opacity * 0.6,
];

/** Areas closed on the selected day. The map holds only those, see `setZones`. */
export const ZONE_LAYERS: [FillLayerSpecification, ...LineLayerSpecification[]] = [
  {
    id: 'layer-zones',
    type: 'fill',
    source: 'zones',
    paint: { 'fill-color': COLOR, 'fill-opacity': zoneFillOpacity(0.6) },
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
  // Winter routes on which the Swiss wildlife areas may be crossed
  {
    id: 'layer-zones-routes',
    type: 'line',
    source: 'zone-routes',
    minzoom: 10,
    layout: { 'line-join': 'round' },
    paint: { 'line-color': '#ffffff', 'line-width': 1.6, 'line-dasharray': [3, 2] },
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

const HAS_SNOW: ExpressionSpecification = ['in', 'cm', ['get', 'label']];

/** Weather stations: a dot, and above it the measured snow height and wind. Only on request. */
export const STATION_LAYERS: [CircleLayerSpecification, SymbolLayerSpecification] = [
  {
    id: 'stations',
    type: 'circle',
    source: 'stations',
    layout: { visibility: 'none' },
    paint: {
      'circle-radius': ['interpolate', ['linear'], ['zoom'], 7, 2, 12, 5],
      'circle-color': ['case', HAS_SNOW, '#7dd3fc', '#c4b5fd'],
      'circle-stroke-color': '#0b0c0d',
      'circle-stroke-width': 1.5,
    },
  },
  {
    id: 'stations-labels',
    type: 'symbol',
    source: 'stations',
    minzoom: 9,
    layout: {
      visibility: 'none',
      'text-field': ['get', 'label'],
      'text-font': ['Noto Sans Bold'],
      'text-size': 11,
      'text-offset': [0, -0.7],
      'text-anchor': 'bottom',
      // High stations win where labels would overlap
      'symbol-sort-key': ['-', 0, ['get', 'ele']],
    },
    paint: {
      'text-color': ['case', HAS_SNOW, '#bae6fd', '#ddd6fe'],
      'text-halo-color': 'rgba(0, 0, 0, 0.85)',
      'text-halo-width': 1.6,
    },
  },
];
