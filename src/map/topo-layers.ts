import type { ExpressionSpecification, LayerSpecification } from 'maplibre-gl';

/**
 * The topo base map, drawn from vector data. Nothing is printed into an image, so every line and
 * every name turns and tilts with the map.
 */

const is = (...classes: string[]): ExpressionSpecification => [
  'match',
  ['get', 'class'],
  classes,
  true,
  false,
];

const width = (...stops: number[]): ExpressionSpecification =>
  ['interpolate', ['exponential', 1.4], ['zoom'], ...stops] as unknown as ExpressionSpecification;

/** Ground colours, below the hillshade. */
export const TOPO_GROUND_LAYERS: LayerSpecification[] = [
  {
    id: 'topo-land',
    type: 'background',
    paint: { 'background-color': '#24282b' },
  },
  {
    id: 'topo-wood',
    type: 'fill',
    source: 'openfreemap',
    'source-layer': 'landcover',
    filter: is('wood'),
    paint: { 'fill-color': '#1b2a22', 'fill-antialias': false },
  },
  {
    id: 'topo-rock',
    type: 'fill',
    source: 'openfreemap',
    'source-layer': 'landcover',
    filter: is('rock', 'sand'),
    paint: { 'fill-color': '#33373b', 'fill-antialias': false },
  },
  {
    id: 'topo-ice',
    type: 'fill',
    source: 'openfreemap',
    'source-layer': 'landcover',
    filter: is('ice'),
    paint: { 'fill-color': '#4b5b68' },
  },
  {
    id: 'topo-settlement',
    type: 'fill',
    source: 'openfreemap',
    'source-layer': 'landuse',
    filter: is('residential', 'suburb', 'neighbourhood', 'commercial', 'industrial', 'retail'),
    paint: { 'fill-color': '#3a3b3d' },
  },
  {
    id: 'topo-water',
    type: 'fill',
    source: 'openfreemap',
    'source-layer': 'water',
    filter: ['!=', ['get', 'brunnel'], 'tunnel'],
    paint: { 'fill-color': '#0f2b40' },
  },
];

/** Lines, above the hillshade and below the data overlays. */
export const TOPO_LINE_LAYERS: LayerSpecification[] = [
  {
    id: 'topo-contour',
    type: 'line',
    source: 'contours',
    'source-layer': 'contours',
    paint: {
      'line-color': '#b9a58a',
      'line-opacity': ['match', ['get', 'level'], 1, 0.42, 0.2],
      'line-width': ['match', ['get', 'level'], 1, 1, 0.6],
    },
  },
  {
    id: 'topo-stream',
    type: 'line',
    source: 'openfreemap',
    'source-layer': 'waterway',
    filter: ['!=', ['get', 'brunnel'], 'tunnel'],
    paint: { 'line-color': '#2f5f82', 'line-width': width(8, 0.6, 14, 1.6, 17, 4) },
  },
  {
    id: 'topo-building',
    type: 'fill',
    source: 'openfreemap',
    'source-layer': 'building',
    minzoom: 13,
    paint: { 'fill-color': '#55585b' },
  },
  {
    id: 'topo-path',
    type: 'line',
    source: 'openfreemap',
    'source-layer': 'transportation',
    minzoom: 13,
    filter: ['all', is('path', 'track'), ['!=', ['get', 'brunnel'], 'tunnel']],
    paint: {
      'line-color': '#8d8f91',
      'line-opacity': 0.75,
      'line-width': width(13, 0.7, 17, 1.8),
      'line-dasharray': [3, 2],
    },
  },
  {
    id: 'topo-road-minor',
    type: 'line',
    source: 'openfreemap',
    'source-layer': 'transportation',
    minzoom: 12,
    filter: ['all', is('minor', 'service'), ['!=', ['get', 'brunnel'], 'tunnel']],
    layout: { 'line-join': 'round' },
    paint: { 'line-color': '#6c6f72', 'line-width': width(12, 0.6, 17, 5) },
  },
  {
    id: 'topo-road',
    type: 'line',
    source: 'openfreemap',
    'source-layer': 'transportation',
    minzoom: 8,
    filter: ['all', is('primary', 'secondary', 'tertiary', 'trunk'), ['!=', ['get', 'brunnel'], 'tunnel']],
    layout: { 'line-join': 'round' },
    paint: { 'line-color': '#85888b', 'line-width': width(8, 0.6, 12, 1.4, 17, 8) },
  },
  {
    id: 'topo-motorway',
    type: 'line',
    source: 'openfreemap',
    'source-layer': 'transportation',
    minzoom: 6,
    filter: ['all', is('motorway'), ['!=', ['get', 'brunnel'], 'tunnel']],
    layout: { 'line-join': 'round' },
    paint: { 'line-color': '#a08a62', 'line-width': width(6, 0.7, 12, 2.2, 17, 11) },
  },
  {
    id: 'topo-rail',
    type: 'line',
    source: 'openfreemap',
    'source-layer': 'transportation',
    minzoom: 10,
    filter: ['all', is('rail'), ['!=', ['get', 'brunnel'], 'tunnel']],
    paint: { 'line-color': '#70757a', 'line-width': 1, 'line-dasharray': [4, 2] },
  },
  {
    id: 'topo-border',
    type: 'line',
    source: 'openfreemap',
    'source-layer': 'boundary',
    filter: ['all', ['==', ['get', 'admin_level'], 2], ['!=', ['get', 'maritime'], 1]],
    paint: { 'line-color': '#9a9da0', 'line-width': 1.2, 'line-dasharray': [6, 3], 'line-opacity': 0.7 },
  },
];

export const TOPO_LABEL_LAYERS: LayerSpecification[] = [
  {
    id: 'topo-contour-label',
    type: 'symbol',
    source: 'contours',
    'source-layer': 'contours',
    minzoom: 13,
    filter: ['==', ['get', 'level'], 1],
    layout: {
      'symbol-placement': 'line',
      'symbol-spacing': 420,
      'text-field': ['to-string', ['get', 'ele']],
      'text-font': ['Noto Sans Regular'],
      'text-size': 9.5,
    },
    paint: {
      'text-color': '#c9b79c',
      'text-halo-color': 'rgba(0, 0, 0, 0.7)',
      'text-halo-width': 1.2,
    },
  },
];

export const TOPO_LAYER_IDS = [...TOPO_GROUND_LAYERS, ...TOPO_LINE_LAYERS, ...TOPO_LABEL_LAYERS].map(
  (l) => l.id
);
