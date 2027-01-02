import {
  Map as MapLibreMap,
  Marker,
  ScaleControl,
  setWorkerUrl,
  type CustomLayerInterface,
  type GeoJSONSource,
  type LayerSpecification,
  type RasterTileSource,
  type StyleSpecification,
} from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import {
  ALPS_GEO_BBOX,
  ALPS_MAX_BOUNDS,
  BASEMAP_SOURCES,
  DEFAULT_VIEW,
  DEM_PRIMARY_TILES,
  GLYPHS_PATH,
  OPENFREEMAP_TILES,
  SHEET_LAYOUT_QUERY,
  SWISS_BOUNDS,
} from '../config/alps';
import type { CloudField } from '../data/cloud-field';
import { CONTOUR_MAX_ZOOM, CONTOUR_MIN_ZOOM, registerContourProtocol } from '../data/contour-protocol';
import { registerCachedTileProtocol } from '../data/offline-cache';
import { toCachedTileUrl } from '../data/offline-store';
import {
  BUNDLED_MAX_ZOOM,
  BUNDLED_MIN_ZOOM,
  registerBundledTileProtocol,
} from '../data/bundled-tiles';
import type { PlaceStore } from '../data/places';
import type { StationStore } from '../data/stations';
import { SNOW_MAP_MAX_ZOOM, SNOW_MAP_MIN_ZOOM, SNOW_TILE_SIZE, snowMap } from '../data/snow-map';
import { SLOPE_MAX_ZOOM } from '../data/slope-field';
import { isSurfaceLayer, SURFACE_LAYERS, type SurfaceLayerId } from '../data/surface-weather';
import { TerrainProtocolManager } from '../data/terrain-protocol';
import { isDeviceOnline } from '../platform/ios';
import type {
  BasemapId,
  EawsRegionProperties,
  GeoJsonFeatureCollection,
  GeoJsonGeometry,
  LayerId,
  SeasonMode,
  TourWaypoint,
} from '../types';
import type { SquareCrop } from '../video/composer';
import { Cloud3DLayer } from './cloud-3d-layer';
import { CloudGroundLayer } from './cloud-ground-layer';
import { HUT_LAYER, STATION_LAYERS, ZONE_LAYER_IDS, ZONE_LAYERS, zoneFillOpacity } from './place-layers';
import { HIKING_LABEL_LAYERS, HIKING_LAYER_IDS, HIKING_LINE_LAYERS } from './hiking-layers';
import { PEAK_LABEL_LAYER, TOWN_LABEL_LAYER } from './place-labels';
import { SKI_LABEL_LAYERS, SKI_LAYER_IDS, SKI_LINE_LAYERS } from './ski-layers';
import { SunGroundLayer } from './sun-ground-layer';
import { ShadowTerrainLoader } from '../data/sun-shadow';
import { SurfaceGroundLayer, type SurfaceSources } from './surface-ground-layer';
import {
  TOPO_GROUND_LAYERS,
  TOPO_LABEL_LAYERS,
  TOPO_LAYER_IDS,
  TOPO_LINE_LAYERS,
} from './topo-layers';

/**
 * Draws nothing. MapLibre drapes each run of flat layers over the terrain as one image, and a layer
 * like this ends the run. Moving overlays then leave the finished image of the base map untouched.
 */
const DRAPE_SPLIT: CustomLayerInterface = {
  id: 'overlay-drape-split',
  type: 'custom',
  render: () => {},
};

export interface MapControllerCallbacks {
  /** With the hut or the weather station when one was tapped. */
  onMapClick: (lng: number, lat: number, place?: { name: string; kind: 'hut' | 'point' }) => void;
  onViewChange: () => void;
  onViewportSettle?: (bbox: [number, number, number, number], zoom: number) => void;
  onIdle?: () => void;
}

const EMPTY_FC: GeoJsonFeatureCollection = { type: 'FeatureCollection', features: [] };

/** MapLibre's own values for `setSourceTileLodParams` (`covering_tiles.ts`), which it does not export. */
const DEFAULT_TILE_LOD = [9.314, 3] as const;

function createWindArrowCanvas(): HTMLCanvasElement {
  const size = 44;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);
  ctx.save();
  ctx.translate(size / 2, size / 2);

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.lineWidth = 4.6;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(0, 12);
  ctx.lineTo(0, -12);
  ctx.moveTo(-7, -4);
  ctx.lineTo(0, -12);
  ctx.lineTo(7, -4);
  ctx.stroke();

  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.4;
  ctx.beginPath();
  ctx.moveTo(0, 12);
  ctx.lineTo(0, -12);
  ctx.moveTo(-7, -4);
  ctx.lineTo(0, -12);
  ctx.lineTo(7, -4);
  ctx.stroke();

  ctx.restore();
  return c;
}

/** Diagonal lines that repeat without a seam. */
function createHatchCanvas(): HTMLCanvasElement {
  const size = 16;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.strokeStyle = 'rgba(195, 200, 207, 0.6)';
  ctx.lineWidth = 1.5;
  for (const x of [-size, 0, size]) {
    ctx.beginPath();
    ctx.moveTo(x - 2, size + 2);
    ctx.lineTo(x + size + 2, -2);
    ctx.stroke();
  }
  return c;
}

function createHutIconCanvas(): HTMLCanvasElement {
  const size = 28;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(14, 14, 11, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#b45309';
  ctx.lineWidth = 1.8;
  ctx.stroke();

  // Simple alpine hut roof & cabin
  ctx.fillStyle = '#b45309';
  ctx.beginPath();
  ctx.moveTo(14, 6);
  ctx.lineTo(21, 13);
  ctx.lineTo(19, 13);
  ctx.lineTo(19, 20);
  ctx.lineTo(9, 20);
  ctx.lineTo(9, 13);
  ctx.lineTo(7, 13);
  ctx.closePath();
  ctx.fill();

  return c;
}

function glyphsUrl(): string {
  const page = typeof location === 'undefined' ? 'http://localhost/' : location.href;
  // Added after the URL is resolved, because that would encode the braces
  return new URL(import.meta.env.BASE_URL, page).href + GLYPHS_PATH;
}

function withVisibility(layers: LayerSpecification[], visible: boolean): LayerSpecification[] {
  return layers.map(
    (l) => ({ ...l, layout: { ...l.layout, visibility: visible ? 'visible' : 'none' } }) as LayerSpecification
  );
}

const MAX_PITCH = 75;

export class MapController {
  readonly map: MapLibreMap;
  private is3D = DEFAULT_VIEW.is3D;
  private season: SeasonMode;
  private pinMarker: Marker | null = null;
  private gpsMarker: Marker | null = null;
  private waypointMarkers: Marker[] = [];
  private settleTimer: number | null = null;
  private ready = false;
  private readyQueue: Array<() => void> = [];
  private readonly cloud3DLayer = new Cloud3DLayer();
  private isDrapeSplit = false;
  private overlaysStopTimer: number | null = null;
  private readonly cloudGroundLayer: CloudGroundLayer;
  /** Also for the shadows at the pin. */
  readonly shadowTerrain: ShadowTerrainLoader;
  private readonly sunLayer: SunGroundLayer;
  private sunVisible = false;
  private readonly surfaceLayers: Record<SurfaceLayerId, SurfaceGroundLayer>;
  private readonly surfaceVisible = new Set<SurfaceLayerId>();
  private readonly avalancheVisible = new Set<LayerId>();
  private cloudField: CloudField | null = null;
  private cloudVisible = false;
  private slabsVersion = 1;
  private appliedSlabsVersion = 1;

  constructor(
    container: HTMLElement,
    terrainProtocol: TerrainProtocolManager,
    surface: SurfaceSources,
    initial: {
      lng: number;
      lat: number;
      zoom: number;
      pitch: number;
      bearing: number;
      is3D: boolean;
      basemap: BasemapId;
      season: SeasonMode;
      hillshade: boolean;
    },
    callbacks: MapControllerCallbacks
  ) {
    setWorkerUrl(workerUrl);
    terrainProtocol.register();
    registerCachedTileProtocol();
    registerBundledTileProtocol();
    snowMap.registerProtocol();
    registerContourProtocol();
    this.is3D = initial.is3D;
    this.season = initial.season;
    this.cloudGroundLayer = new CloudGroundLayer(surface.loadDem);
    this.shadowTerrain = new ShadowTerrainLoader(surface.loadDem);
    this.sunLayer = new SunGroundLayer(this.shadowTerrain);
    this.surfaceLayers = {
      temp: new SurfaceGroundLayer('temp', surface),
      precip: new SurfaceGroundLayer('precip', surface),
      wind: new SurfaceGroundLayer('wind', surface),
      'snow-height': new SurfaceGroundLayer('snow-height', surface),
      'snow-quality': new SurfaceGroundLayer('snow-quality', surface),
      'new-snow-24': new SurfaceGroundLayer('new-snow-24', surface),
      'new-snow-72': new SurfaceGroundLayer('new-snow-72', surface),
    };
    this.slabsVersion = terrainProtocol.getSlabsVersion();
    this.appliedSlabsVersion = this.slabsVersion;

    const style: StyleSpecification = {
      version: 8,
      // An opacity slider sets the value itself. Fading to each one would only draw more pictures
      transition: { duration: 0, delay: 0 },
      name: 'MOUNTAINEERING Alps',
      glyphs: glyphsUrl(),
      sources: {
        dem: {
          type: 'raster-dem',
          tiles: DEM_PRIMARY_TILES.map(toCachedTileUrl),
          tileSize: 512,
          maxzoom: 14,
          encoding: 'terrarium',
          attribution:
            '<a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener">© Mapterhorn</a>',
        },
        'dem-hillshade': {
          type: 'raster-dem',
          tiles: DEM_PRIMARY_TILES.map(toCachedTileUrl),
          tileSize: 512,
          maxzoom: 12,
          encoding: 'terrarium',
        },
        'esri-satellite': {
          type: 'raster',
          tiles: BASEMAP_SOURCES.esriSatellite.map(toCachedTileUrl),
          tileSize: 256,
          maxzoom: 18,
          attribution: '© Esri World Imagery',
        },
        'swisstopo-aerial': {
          type: 'raster',
          tiles: BASEMAP_SOURCES.swisstopoAerial.map(toCachedTileUrl),
          tileSize: 256,
          maxzoom: 19,
          bounds: SWISS_BOUNDS,
          attribution:
            '© <a href="https://www.swisstopo.admin.ch" target="_blank" rel="noopener">swisstopo SWISSIMAGE</a>',
        },
        openfreemap: {
          type: 'vector',
          tiles: [toCachedTileUrl(OPENFREEMAP_TILES)],
          maxzoom: 14,
          attribution:
            '© <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a> © <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener">OpenMapTiles</a> © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
        },
        contours: {
          type: 'vector',
          tiles: ['contour://{z}/{x}/{y}'],
          minzoom: CONTOUR_MIN_ZOOM,
          maxzoom: CONTOUR_MAX_ZOOM,
        },
        ski: {
          type: 'vector',
          tiles: ['bundled://ski/{z}/{x}/{y}'],
          minzoom: BUNDLED_MIN_ZOOM,
          maxzoom: BUNDLED_MAX_ZOOM,
          bounds: ALPS_GEO_BBOX,
          attribution:
            '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
        },
        hiking: {
          type: 'vector',
          tiles: ['bundled://hiking/{z}/{x}/{y}'],
          minzoom: BUNDLED_MIN_ZOOM,
          maxzoom: BUNDLED_MAX_ZOOM,
          bounds: ALPS_GEO_BBOX,
          attribution:
            '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
        },
        zones: { type: 'geojson', data: EMPTY_FC as unknown as Parameters<GeoJSONSource['setData']>[0] },
        'zone-routes': { type: 'geojson', data: EMPTY_FC as unknown as Parameters<GeoJSONSource['setData']>[0] },
        huts: { type: 'geojson', data: EMPTY_FC as unknown as Parameters<GeoJSONSource['setData']>[0] },
        stations: { type: 'geojson', data: EMPTY_FC as unknown as Parameters<GeoJSONSource['setData']>[0] },
        'satellite-snow': {
          type: 'raster',
          tiles: ['snowmap://{z}/{x}/{y}'],
          tileSize: SNOW_TILE_SIZE,
          minzoom: SNOW_MAP_MIN_ZOOM,
          maxzoom: SNOW_MAP_MAX_ZOOM,
          bounds: ALPS_GEO_BBOX,
          attribution: 'Contains modified <a href="https://www.copernicus.eu/" target="_blank" rel="noopener">Copernicus</a> Sentinel data',
        },
        slope: {
          type: 'raster',
          tiles: ['slope://{z}/{x}/{y}'],
          tileSize: 256,
          maxzoom: SLOPE_MAX_ZOOM,
        },
        slabs: {
          type: 'raster',
          tiles: [`slabs://v${this.slabsVersion}/{z}/{x}/{y}`],
          tileSize: 256,
          maxzoom: SLOPE_MAX_ZOOM,
        },
        'avalanche-official': {
          type: 'geojson',
          data: EMPTY_FC as unknown as Parameters<GeoJSONSource['setData']>[0],
          attribution:
            '© <a href="https://avalanche.report/more/open-data" target="_blank" rel="noopener">EAWS / Euregio</a> · <a href="https://www.slf.ch/" target="_blank" rel="noopener">SLF</a>',
        },
        'snow-labels': { type: 'geojson', data: EMPTY_FC as unknown as Parameters<GeoJSONSource['setData']>[0] },
        'wind-arrows': { type: 'geojson', data: EMPTY_FC as unknown as Parameters<GeoJSONSource['setData']>[0] },
        'tour-line': { type: 'geojson', data: EMPTY_FC as unknown as Parameters<GeoJSONSource['setData']>[0] },
      },
      layers: [
        {
          id: 'bg',
          type: 'background',
          paint: { 'background-color': '#000000' },
        },
        ...withVisibility(TOPO_GROUND_LAYERS, initial.basemap === 'topo'),
        {
          id: 'base-esri-satellite',
          type: 'raster',
          source: 'esri-satellite',
          layout: { visibility: initial.basemap === 'satellite' ? 'visible' : 'none' },
        },
        {
          id: 'base-swisstopo-aerial',
          type: 'raster',
          source: 'swisstopo-aerial',
          layout: { visibility: initial.basemap === 'satellite' ? 'visible' : 'none' },
        },
        {
          id: 'terrain-hillshade',
          type: 'hillshade',
          source: 'dem-hillshade',
          layout: { visibility: initial.hillshade ? 'visible' : 'none' },
          paint: {
            'hillshade-exaggeration': 0.34,
            'hillshade-shadow-color': '#000000',
            'hillshade-highlight-color': '#ffffff',
            'hillshade-illumination-direction': 315,
          },
        },
        ...withVisibility(TOPO_LINE_LAYERS, initial.basemap === 'topo'),
        // Data Overlays
        {
          id: 'layer-avalanche-official-fill',
          type: 'fill',
          source: 'avalanche-official',
          layout: { visibility: 'none' },
          paint: {
            'fill-color': ['coalesce', ['get', 'fillColor'], '#94A3B8'],
            'fill-opacity': 0.45,
          },
        },
        // An area without a bulletin must not look like harmless terrain
        {
          id: 'layer-avalanche-missing',
          type: 'fill',
          source: 'avalanche-official',
          filter: ['==', ['get', 'dangerLevel'], 0],
          layout: { visibility: 'none' },
          paint: { 'fill-pattern': 'no-bulletin' },
        },
        {
          id: 'layer-avalanche-official-outline',
          type: 'line',
          source: 'avalanche-official',
          layout: { visibility: 'none' },
          paint: {
            'line-color': '#0f172a',
            'line-opacity': 0.5,
            'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.7, 12, 1.5],
          },
        },
        // Snow, precipitation, temperature, wind and the ground below the clouds go here, see `addDrawnLayers`
        {
          id: 'layer-satellite-snow',
          type: 'raster',
          source: 'satellite-snow',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 0.65, 'raster-resampling': 'linear', 'raster-fade-duration': 0 },
        },
        {
          id: 'layer-slope',
          type: 'raster',
          source: 'slope',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 0.58, 'raster-resampling': 'linear', 'raster-fade-duration': 0 },
        },
        {
          id: 'layer-avalanche-detail',
          type: 'raster',
          source: 'slabs',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 0.7, 'raster-resampling': 'linear', 'raster-fade-duration': 0 },
        },
        // Season-specific Alpine Cartography Overlays (shown on BOTH Topo & Satellite)
        ...withVisibility(ZONE_LAYERS, false),
        ...withVisibility(HIKING_LINE_LAYERS, initial.season === 'summer'),
        ...withVisibility(SKI_LINE_LAYERS, initial.season === 'winter'),
        // Tour Route Polyline (kept with draped layers before 3D clouds & symbols)
        {
          id: 'tour-line-casing',
          type: 'line',
          source: 'tour-line',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': '#000000', 'line-width': ['case', ['get', 'isOther'], 4, 6], 'line-opacity': 0.75 },
        },
        {
          id: 'tour-line-core',
          type: 'line',
          source: 'tour-line',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': ['case', ['get', 'isOther'], '#b9a5b4', '#ff3ec8'],
            'line-width': ['case', ['get', 'isOther'], 2, 3],
          },
        },
        // Labels. The map gives space to the last one first, so towns win over peaks.
        PEAK_LABEL_LAYER,
        ...withVisibility(TOPO_LABEL_LAYERS, initial.basemap === 'topo'),
        ...withVisibility(HIKING_LABEL_LAYERS, initial.season === 'summer'),
        ...withVisibility(SKI_LABEL_LAYERS, initial.season === 'winter'),
        HUT_LAYER,
        ...STATION_LAYERS,
        TOWN_LABEL_LAYER,
        // Weather vector symbols
        {
          id: 'layer-snow-labels',
          type: 'symbol',
          source: 'snow-labels',
          layout: {
            visibility: 'none',
            'text-field': ['get', 'label'],
            'text-font': ['Noto Sans Bold'],
            'text-size': 10.5,
            'text-allow-overlap': false,
          },
          paint: {
            'text-color': '#ffffff',
            'text-halo-color': 'rgba(0, 0, 0, 0.85)',
            'text-halo-width': 1.6,
          },
        },
        {
          id: 'layer-wind-arrows',
          type: 'symbol',
          source: 'wind-arrows',
          layout: {
            visibility: 'none',
            'icon-image': 'wind-arrow',
            'icon-size': ['interpolate', ['linear'], ['get', 'speed'], 0, 0.42, 40, 0.62, 80, 0.85],
            'icon-rotate': ['get', 'bearing'],
            'icon-rotation-alignment': 'map',
            'icon-allow-overlap': true,
          },
        },
      ],
    };

    const isMobileScreen = typeof window !== 'undefined' && window.innerWidth <= 640;

    this.map = new MapLibreMap({
      container,
      style,
      center: [initial.lng, initial.lat],
      zoom: initial.zoom,
      pitch: initial.is3D ? initial.pitch : 0,
      bearing: initial.bearing,
      maxBounds: ALPS_MAX_BOUNDS,
      minZoom: 6.2,
      maxZoom: 18,
      maxPitch: initial.is3D ? MAX_PITCH : 0,
      pixelRatio: typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, 2) : 1,
      maxTileCacheSize: isMobileScreen ? 24 : undefined,
      attributionControl: false, // Credits are in the settings panel
    });

    this.map.getCanvas().addEventListener('webglcontextrestored', () => {
      this.appliedSlabsVersion = 0;
      if (this.ready) {
        if (this.map.getLayoutProperty('layer-avalanche-detail', 'visibility') === 'visible') {
          this.syncSlabsSourceVersion();
        }
      }
      this.map.triggerRepaint();
    });

    // After a lost context MapLibre brings back neither custom layers nor what lies on the 3D terrain
    this.map.on('webglcontextrestored', () => {
      if (!this.ready) return;
      this.map.once('style.load', () => {
        this.addDrawnLayers();
        const terrain = this.map.getTerrain();
        this.map.setTerrain(null);
        this.map.setTerrain(terrain);
      });
    });

    this.map.addControl(
      new ScaleControl({ maxWidth: 100, unit: 'metric' }),
      'bottom-left'
    );

    // Tiles can ask for an icon before the map has loaded, so icons are drawn on request
    this.map.setMissingStyleImageResolver(async (id) => {
      if (this.map.hasImage(id)) return;
      if (id === 'wind-arrow') this.addIcon(id, createWindArrowCanvas());
      else if (id === 'alpine-hut') this.addIcon(id, createHutIconCanvas());
      else if (id === 'no-bulletin') this.addIcon(id, createHatchCanvas());
    });

    this.map.on('load', () => {
      this.addDrawnLayers();

      if (this.is3D) {
        this.map.setTerrain({ source: 'dem', exaggeration: 1.15 });
      }

      this.ready = true;
      for (const fn of this.readyQueue) fn();
      this.readyQueue = [];
    });

    this.map.on('click', (e) => {
      const { x, y } = e.point;
      const layers = [HUT_LAYER.id, STATION_LAYERS[0].id].filter((id) => this.map.getLayer(id));
      const [place] = layers.length
        ? this.map.queryRenderedFeatures([[x - 14, y - 14], [x + 14, y + 14]], { layers })
        : [];
      if (place?.geometry.type === 'Point') {
        const [lng, lat] = place.geometry.coordinates;
        const kind = place.layer.id === HUT_LAYER.id ? 'hut' : 'point';
        callbacks.onMapClick(lng, lat, { name: String(place.properties.name), kind });
      } else callbacks.onMapClick(e.lngLat.lng, e.lngLat.lat);
    });

    this.map.on('moveend', () => {
      callbacks.onViewChange();
      if (callbacks.onViewportSettle) {
        if (this.settleTimer !== null) window.clearTimeout(this.settleTimer);
        this.settleTimer = window.setTimeout(() => {
          callbacks.onViewportSettle?.(this.getViewportBbox(), this.map.getZoom());
        }, 850);
      }
    });

    this.map.on('idle', () => {
      callbacks.onIdle?.();
    });

    this.map.on('error', (e) => {
      const msg = String(e.error?.message ?? e.error ?? '');
      if (!isDeviceOnline() || msg.includes('Offline') || msg.includes('AbortError')) {
        return;
      }
      // Keep unexpected online errors visible in devtools without throwing uncaught rejections
      console.warn('[map]', msg);
    });
  }

  private addDrawnLayers(): void {
    for (const [layer, before] of [
      [DRAPE_SPLIT, 'layer-slope'],
      [this.surfaceLayers['snow-height'], 'layer-slope'],
      [this.surfaceLayers['snow-quality'], 'layer-slope'],
      [this.surfaceLayers['new-snow-72'], 'layer-slope'],
      [this.surfaceLayers['new-snow-24'], 'layer-slope'],
      [this.surfaceLayers.temp, 'layer-slope'],
      [this.surfaceLayers.precip, 'layer-slope'],
      [this.surfaceLayers.wind, 'layer-slope'],
      [this.sunLayer, 'layer-slope'],
      [this.cloudGroundLayer, 'layer-slope'],
      [this.cloud3DLayer, 'alps-peak-labels'],
    ] as const) {
      if (!this.map.getLayer(layer.id)) this.map.addLayer(layer, before);
    }
    this.map.setLayoutProperty(DRAPE_SPLIT.id, 'visibility', this.isDrapeSplit ? 'visible' : 'none');
    for (const id of SURFACE_LAYERS) this.syncSurface(id);
    this.syncCloudGround();
    this.syncSun();
  }

  private syncSun(): void {
    this.sunLayer.setVisible(this.sunVisible);
    this.map.setLayoutProperty(this.sunLayer.id, 'visibility', this.sunVisible ? 'visible' : 'none');
  }

  private syncSurface(id: SurfaceLayerId): void {
    const visible = this.surfaceVisible.has(id);
    this.surfaceLayers[id].setVisible(visible);
    this.map.setLayoutProperty(this.surfaceLayers[id].id, 'visibility', visible ? 'visible' : 'none');
  }

  /** A hidden ground overlay holds no terrain and draws nothing. */
  private syncCloudGround(): void {
    this.cloudGroundLayer.setField(this.cloudVisible ? this.cloudField : null);
    this.map.setLayoutProperty(this.cloudGroundLayer.id, 'visibility', this.cloudVisible ? 'visible' : 'none');
  }

  private addIcon(name: string, canvas: HTMLCanvasElement): void {
    const img = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height);
    if (!img) return;
    this.map.addImage(name, {
      width: canvas.width,
      height: canvas.height,
      data: new Uint8Array(img.data.buffer),
    });
  }

  private whenReady(fn: () => void): void {
    if (this.ready) fn();
    else this.readyQueue.push(fn);
  }

  getViewportBbox(): [number, number, number, number] {
    const b = this.map.getBounds();
    return [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  }

  setBasemap(id: BasemapId): void {
    this.whenReady(() => {
      const isTopo = id === 'topo';
      for (const layer of TOPO_LAYER_IDS) {
        this.map.setLayoutProperty(layer, 'visibility', isTopo ? 'visible' : 'none');
      }
      this.map.setLayoutProperty('base-esri-satellite', 'visibility', isTopo ? 'none' : 'visible');
      this.map.setLayoutProperty('base-swisstopo-aerial', 'visibility', isTopo ? 'none' : 'visible');
    });
  }

  setSeason(season: SeasonMode): void {
    this.season = season;
    this.whenReady(() => {
      const isSummer = this.season === 'summer';
      for (const layer of HIKING_LAYER_IDS) {
        this.map.setLayoutProperty(layer, 'visibility', isSummer ? 'visible' : 'none');
      }
      for (const layer of SKI_LAYER_IDS) {
        this.map.setLayoutProperty(layer, 'visibility', isSummer ? 'none' : 'visible');
      }
    });
  }

  setHillshade(visible: boolean): void {
    this.whenReady(() => {
      this.map.setLayoutProperty('terrain-hillshade', 'visibility', visible ? 'visible' : 'none');
    });
  }

  set3D(enabled: boolean): void {
    this.is3D = enabled;
    this.whenReady(() => {
      if (enabled) {
        this.map.setMaxPitch(MAX_PITCH);
        this.map.setTerrain({ source: 'dem', exaggeration: 1.15 });
        if (this.map.getPitch() < 25) {
          this.map.easeTo({ pitch: 44, duration: 500 });
        }
      } else {
        this.map.setTerrain(null);
        // The flat view can't be tilted; the limit comes after the camera has laid down smoothly
        void this.map.once('moveend', () => {
          if (!this.is3D) this.map.setMaxPitch(0);
        });
        this.map.easeTo({ pitch: 0, duration: 400 });
      }
      this.map.triggerRepaint();
    });
  }

  flyTo(lng: number, lat: number, zoom: number, pitch?: number, bearing?: number): void {
    const targetPitch = pitch !== undefined ? (this.is3D ? pitch : 0) : this.is3D ? 44 : 0;
    this.map.flyTo({
      center: [lng, lat],
      zoom,
      pitch: targetPitch,
      bearing: bearing ?? this.map.getBearing(),
      duration: 850,
    });
  }

  private reloadRasterSource(sourceId: string, tiles: string[]): boolean {
    const src = this.map.getSource(sourceId) as RasterTileSource | undefined;
    if (!src || typeof src.setTiles !== 'function') return false;
    const styleInternal = (
      this.map as unknown as {
        style?: { tileManagers?: Record<string, { clearTiles?: () => void }> };
      }
    ).style;
    styleInternal?.tileManagers?.[sourceId]?.clearTiles?.();
    src.setTiles(tiles);
    return true;
  }

  private syncSlabsSourceVersion(): void {
    if (this.appliedSlabsVersion === this.slabsVersion) return;
    if (this.reloadRasterSource('slabs', [`slabs://v${this.slabsVersion}/{z}/{x}/{y}`])) {
      this.appliedSlabsVersion = this.slabsVersion;
    }
  }

  setLayerVisibility(id: LayerId, visible: boolean, showWindArrows = true): void {
    if (id === 'cloud') {
      this.cloudVisible = visible;
      this.cloud3DLayer.setVisible(visible);
    } else if (isSurfaceLayer(id)) {
      if (visible) this.surfaceVisible.add(id);
      else this.surfaceVisible.delete(id);
    }
    if (id === 'sun') this.sunVisible = visible;
    if (id === 'avalanche-official' || id === 'avalanche-detail') {
      if (visible) this.avalancheVisible.add(id);
      else this.avalancheVisible.delete(id);
    }
    this.whenReady(() => {
      const vis = visible ? 'visible' : 'none';
      this.map.setLayoutProperty(
        'layer-avalanche-missing',
        'visibility',
        this.avalancheVisible.size > 0 ? 'visible' : 'none'
      );
      switch (id) {
        case 'avalanche-official':
          this.map.setLayoutProperty('layer-avalanche-official-fill', 'visibility', vis);
          this.map.setLayoutProperty('layer-avalanche-official-outline', 'visibility', vis);
          break;
        case 'avalanche-detail':
          this.map.setLayoutProperty('layer-avalanche-detail', 'visibility', vis);
          if (visible) {
            this.syncSlabsSourceVersion();
          }
          break;
        case 'satellite-snow':
        case 'slope':
          this.map.setLayoutProperty(`layer-${id}`, 'visibility', vis);
          break;
        case 'snow-height':
          this.syncSurface(id);
          this.map.setLayoutProperty('layer-snow-labels', 'visibility', vis);
          break;
        case 'snow-quality':
        case 'new-snow-24':
        case 'new-snow-72':
        case 'temp':
        case 'precip':
          this.syncSurface(id);
          break;
        case 'zones':
          for (const layer of ZONE_LAYER_IDS) this.map.setLayoutProperty(layer, 'visibility', vis);
          break;
        case 'cloud':
          this.syncCloudGround();
          break;
        case 'sun':
          this.syncSun();
          break;
        case 'wind':
          this.syncSurface(id);
          this.map.setLayoutProperty(
            'layer-wind-arrows',
            'visibility',
            visible && showWindArrows ? 'visible' : 'none'
          );
          break;
      }
    });
  }

  setWindArrowsVisibility(visible: boolean): void {
    this.whenReady(() => {
      this.map.setLayoutProperty('layer-wind-arrows', 'visibility', visible ? 'visible' : 'none');
    });
  }

  setLayerOpacity(id: LayerId, opacity: number): void {
    const clamped = Math.max(0, Math.min(1, opacity));
    if (id === 'cloud') {
      this.cloud3DLayer.setOpacity(clamped);
      this.cloudGroundLayer.setOpacity(clamped);
      return;
    }
    if (id === 'sun') {
      this.sunLayer.setOpacity(clamped);
      return;
    }
    if (isSurfaceLayer(id)) {
      this.surfaceLayers[id].setOpacity(clamped);
      return;
    }
    this.whenReady(() => {
      if (id === 'zones') {
        this.map.setPaintProperty('layer-zones', 'fill-opacity', zoneFillOpacity(clamped));
        for (const line of ZONE_LAYER_IDS.slice(1)) this.map.setPaintProperty(line, 'line-opacity', clamped);
      } else if (id === 'avalanche-official') {
        this.map.setPaintProperty('layer-avalanche-official-fill', 'fill-opacity', clamped * 0.72);
        this.map.setPaintProperty('layer-avalanche-official-outline', 'line-opacity', Math.min(0.85, clamped));
      } else {
        this.map.setPaintProperty(`layer-${id}`, 'raster-opacity', clamped);
      }
    });
  }

  refreshSlabsSource(version: number, visible = true): void {
    this.slabsVersion = version;
    if (!visible) return;
    this.whenReady(() => {
      this.syncSlabsSourceVersion();
    });
  }

  setAvalancheData(
    fc: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties>
  ): void {
    this.whenReady(() => {
      const src = this.map.getSource('avalanche-official') as GeoJSONSource | undefined;
      src?.setData(fc as unknown as Parameters<GeoJSONSource['setData']>[0]);
    });
  }

  /** The closed areas that hold on the selected day. */
  setZones(fc: ReturnType<PlaceStore['zoneFeatures']>): void {
    this.whenReady(() => void (this.map.getSource('zones') as GeoJSONSource).setData(fc));
  }

  setStations(fc: ReturnType<StationStore['features']>): void {
    this.whenReady(() => void (this.map.getSource('stations') as GeoJSONSource).setData(fc));
  }

  setStationsVisible(isVisible: boolean): void {
    this.whenReady(() => {
      for (const { id } of STATION_LAYERS) this.map.setLayoutProperty(id, 'visibility', isVisible ? 'visible' : 'none');
    });
  }

  setZoneRoutes(fc: ReturnType<PlaceStore['routeFeatures']>): void {
    this.whenReady(() => void (this.map.getSource('zone-routes') as GeoJSONSource).setData(fc));
  }

  setHuts(fc: ReturnType<PlaceStore['hutFeatures']>): void {
    this.whenReady(() => void (this.map.getSource('huts') as GeoJSONSource).setData(fc));
  }

  /** Shows temperature, wind, precipitation and snow at a moment of a day, also between full hours. */
  setSurfaceTime(date: string, hour: number): void {
    for (const id of SURFACE_LAYERS) this.surfaceLayers[id].setTime(date, hour);
  }

  /** Shows the shadows at a moment of a day. */
  setSunTime(date: string, hour: number): void {
    this.sunLayer.setTime(date, hour);
  }

  /** Lowest and highest value of an overlay inside the view. */
  getSurfaceRange(id: SurfaceLayerId): { min: number; max: number } | null {
    return this.surfaceLayers[id].getRange(this.getViewportBbox());
  }

  /** Null when the overlays that are drawn on the GPU have all they need for this view. */
  private whenOverlaysLoaded(): Promise<void> | null {
    const loading = [this.cloudGroundLayer, this.sunLayer, ...SURFACE_LAYERS.map((id) => this.surfaceLayers[id])].flatMap(
      (layer) => layer.whenLoaded() ?? []
    );
    return loading.length > 0 ? Promise.all(loading).then(() => undefined) : null;
  }

  /** Shows the clouds and the ground below them. Repeating a field is a no-op. */
  setCloudField(field: CloudField): void {
    this.cloudField = field;
    this.cloud3DLayer.setField(field);
    if (this.cloudVisible) this.cloudGroundLayer.setField(field);
  }

  /**
   * While overlays move through time, the base map is kept as its own image. That takes graphics memory, so it
   * ends a moment after they stop.
   */
  setOverlaysMoving(moving: boolean): void {
    if (this.overlaysStopTimer !== null) window.clearTimeout(this.overlaysStopTimer);
    this.overlaysStopTimer = null;
    if (moving) this.setDrapeSplit(true);
    else if (this.isDrapeSplit) {
      this.overlaysStopTimer = window.setTimeout(() => this.setDrapeSplit(false), 1000);
    }
  }

  private setDrapeSplit(on: boolean): void {
    if (this.isDrapeSplit === on) return;
    this.isDrapeSplit = on;
    this.whenReady(() => {
      this.map.setLayoutProperty(DRAPE_SPLIT.id, 'visibility', on ? 'visible' : 'none');
    });
  }

  setSnowLabels(fc: GeoJsonFeatureCollection): void {
    this.setGeoJson('snow-labels', fc);
  }

  setWindArrows(fc: GeoJsonFeatureCollection): void {
    this.setGeoJson('wind-arrows', fc);
  }

  private setGeoJson(sourceId: string, fc: GeoJsonFeatureCollection): void {
    this.whenReady(() => {
      const src = this.map.getSource(sourceId) as GeoJSONSource | undefined;
      src?.setData(fc as unknown as Parameters<GeoJSONSource['setData']>[0]);
    });
  }

  setPin(lng: number | null, lat: number | null): void {
    if (lng === null || lat === null) {
      this.pinMarker?.remove();
      this.pinMarker = null;
      return;
    }
    if (!this.pinMarker) {
      const el = document.createElement('div');
      el.className = 'pin-marker';
      this.pinMarker = new Marker({ element: el, anchor: 'center' })
        .setLngLat([lng, lat])
        .addTo(this.map);
    } else {
      this.pinMarker.setLngLat([lng, lat]);
    }
  }

  /** Draws a tour, with markers at some places and thin lines for the other routes on offer. */
  setTourWaypoints(
    waypoints: TourWaypoint[],
    marks: Array<{ lng: number; lat: number }> = waypoints,
    others: number[][][] = []
  ): void {
    for (const m of this.waypointMarkers) m.remove();
    this.waypointMarkers = [];

    const lineOf = (coordinates: number[][], isOther: boolean) => ({
      type: 'Feature' as const,
      geometry: { type: 'LineString' as const, coordinates },
      properties: { isOther },
    });
    const fc: GeoJsonFeatureCollection = {
      type: 'FeatureCollection',
      features: [
        ...others.map((line) => lineOf(line.map(([lng, lat]) => [lng, lat]), true)),
        ...(waypoints.length >= 2 ? [lineOf(waypoints.map((w) => [w.lng, w.lat]), false)] : []),
      ],
    };

    this.whenReady(() => {
      const src = this.map.getSource('tour-line') as GeoJSONSource | undefined;
      src?.setData(fc as unknown as Parameters<GeoJSONSource['setData']>[0]);
    });

    const isNumbered = marks.length > 2;
    marks.forEach(({ lng, lat }, i) => {
      const el = document.createElement('div');
      el.className = 'wp-marker';
      if (i === 0 && marks.length > 1) el.classList.add('start');
      else if (i === marks.length - 1) el.classList.add('end');
      if (isNumbered) el.textContent = String(i + 1);
      this.waypointMarkers.push(new Marker({ element: el }).setLngLat([lng, lat]).addTo(this.map));
    });
  }

  setUserLocation(pos: { lng: number; lat: number } | null): void {
    if (!pos) {
      this.gpsMarker?.remove();
      this.gpsMarker = null;
    } else if (this.gpsMarker) {
      this.gpsMarker.setLngLat(pos);
    } else {
      const el = document.createElement('div');
      el.className = 'gps-marker';
      this.gpsMarker = new Marker({ element: el, anchor: 'center' }).setLngLat(pos).addTo(this.map);
    }
  }

  /**
   * The map reaches below the time bar, so that it stays in place when the bar hides. This puts its
   * center in the middle of the part above the bar.
   */
  centerAboveTimeBar(): void {
    let barHeight = 0;
    const update = () => {
      const height = parseFloat(getComputedStyle(this.map.getContainer()).getPropertyValue('--bot-h')) || 0;
      if (height === barHeight) return;
      barHeight = height;
      this.map.setPadding({ bottom: height });
    };
    update();
    this.map.on('resize', update);
  }

  /** Moves the own position into the part of the map that no panel covers. */
  showPosition(lng: number, lat: number): void {
    const { top, left, right, bottom } = this.panelPadding();
    this.map.easeTo({
      center: [lng, lat],
      zoom: Math.max(14, this.map.getZoom()),
      offset: [(left - right) / 2, (top - bottom) / 2],
      duration: 600,
    });
  }

  fitBbox(bbox: [number, number, number, number]): void {
    this.map.fitBounds(
      [
        [bbox[0], bbox[1]],
        [bbox[2], bbox[3]],
      ],
      { padding: 52, duration: 750, maxZoom: 14 }
    );
  }

  /** Keeps a fitted tour clear of the open tour panel. */
  private panelPadding() {
    const height = this.map.getContainer().clientHeight - (this.map.getPadding().bottom ?? 0);
    return window.matchMedia(SHEET_LAYOUT_QUERY).matches
      ? { top: 50, left: 40, right: 40, bottom: height * 0.52 + 70 }
      : { top: 70, left: 70, right: 410, bottom: 70 };
  }

  fitTour(waypoints: Array<{ lng: number; lat: number }>): void {
    if (waypoints.length === 0) return;
    if (waypoints.length === 1) {
      this.flyTo(waypoints[0].lng, waypoints[0].lat, 12.8);
      return;
    }
    const lngs = waypoints.map((w) => w.lng);
    const lats = waypoints.map((w) => w.lat);
    this.map.fitBounds(
      [
        [Math.min(...lngs), Math.min(...lats)],
        [Math.max(...lngs), Math.max(...lats)],
      ],
      { padding: this.panelPadding(), duration: 800, maxZoom: 14 }
    );
  }

  /** Turns zoom, pan and tilt by the user on or off (off while a video frame is locked). */
  setUserInteraction(enabled: boolean): void {
    if (!enabled) this.map.stop();
    const { map } = this;
    for (const handler of [
      map.scrollZoom,
      map.boxZoom,
      map.dragRotate,
      map.dragPan,
      map.keyboard,
      map.doubleClickZoom,
      map.touchZoomRotate,
      map.touchPitch,
    ]) {
      if (enabled) handler.enable();
      else handler.disable();
    }
  }

  /** The recorded square in the shrunk map, in CSS pixels. Only set during a recording. */
  private captureSquare = { x: 0, y: 0, size: 1 };

  /**
   * Shrinks the map to the recorded square, drawn `outputSize` pixels wide, so nothing outside of it
   * is drawn. The camera stays where it is: a smaller field of view keeps its distance, and padding
   * keeps the point it looks at. Resizing the window cannot shift the picture. Returns a function
   * that undoes everything.
   */
  beginCapture(square: { x: number; y: number; size: number }, outputSize: number): () => void {
    const { map } = this;
    const el = map.getContainer();
    const { clientWidth: oldWidth, clientHeight: oldHeight } = el;
    const before = {
      style: el.getAttribute('style'),
      ratio: map.getPixelRatio(),
      fade: map._fadeDuration,
      fov: map.getVerticalFieldOfView(),
      bounds: map.getMaxBounds(),
      camera: { center: map.getCenter(), zoom: map.getZoom(), padding: map.getPadding() },
      bbox: this.getViewportBbox(),
      tileZoom: new Map(
        Object.keys(map.style.tileManagers).map((id) => [id, map.getSource(id)?.calculateTileZoom])
      ),
    };
    const terrainTiles = map.terrain?.tileManager;

    const end = () => {
      Reflect.deleteProperty(this, 'getViewportBbox');
      Reflect.deleteProperty(map, 'coveringTiles');
      if (terrainTiles) Reflect.deleteProperty(terrainTiles, 'update');
      for (const [id, tileZoom] of before.tileZoom) {
        const source = map.getSource(id);
        if (source) source.calculateTileZoom = tileZoom;
      }
      map._fadeDuration = before.fade;
      if (before.style === null) el.removeAttribute('style');
      else el.setAttribute('style', before.style);
      map.setPixelRatio(before.ratio);
      map.setVerticalFieldOfView(before.fov);
      map.jumpTo(before.camera);
      map.setMaxBounds(before.bounds);
    };

    try {
      // The point the camera looks at must lie inside the map, so the map reaches beyond the square
      // where that point does (after a tour was fitted beside its panel, for example)
      const { top = 0, bottom = 0, left = 0, right = 0 } = before.camera.padding;
      const lookX = Math.max(0, Math.min(oldWidth, (left + oldWidth - right) / 2));
      const lookY = Math.max(0, Math.min(oldHeight, (top + oldHeight - bottom) / 2));
      const size = Math.round(square.size);
      const x = Math.max(0, Math.ceil(square.x - lookX));
      const y = Math.max(0, Math.ceil(square.y - lookY));
      const width = x + size + Math.max(0, Math.ceil(lookX - square.x - size));
      const height = y + size + Math.max(0, Math.ceil(lookY - square.y - size));
      const mapX = square.x - x;
      const mapY = square.y - y;
      this.captureSquare = { x, y, size };

      // Labels, arrows and legends depend on the whole view
      this.getViewportBbox = () => before.bbox;
      // Fading labels would hold back every frame by the length of the fade
      map._fadeDuration = 0;
      // The limits hold for the whole view, not for the square
      map.setMaxBounds(null);
      Object.assign(el.style, {
        right: 'auto',
        bottom: 'auto',
        left: `${el.offsetLeft + mapX}px`,
        top: `${el.offsetTop + mapY}px`,
        width: `${width}px`,
        height: `${height}px`,
      });
      map.setPixelRatio(outputSize / size);
      const slope = Math.tan((before.fov * Math.PI) / 360) * (height / oldHeight);
      map.setVerticalFieldOfView((Math.atan(slope) * 360) / Math.PI);
      const padX = 2 * (lookX - mapX) - width;
      const padY = 2 * (lookY - mapY) - height;
      map.setPadding({
        left: Math.max(0, padX),
        right: Math.max(0, -padX),
        top: Math.max(0, padY),
        bottom: Math.max(0, -padY),
      });

      // MapLibre picks the detail of tiles by the field of view. Keep the detail of the whole view.
      for (const id of before.tileZoom.keys()) {
        const source = map.getSource(id);
        if (!source) continue;
        const own = before.tileZoom.get(id);
        if (!own) map.setSourceTileLodParams(DEFAULT_TILE_LOD[0], DEFAULT_TILE_LOD[1], id);
        const tileZoom = own ?? source.calculateTileZoom!;
        source.calculateTileZoom = (zoom, dist2D, distZ, center3D) =>
          tileZoom(zoom, dist2D, distZ, center3D, before.fov);
      }
      // Neither of these two takes the detail from a source
      const lod = map.getSource('dem')?.calculateTileZoom;
      const coveringTiles = map.coveringTiles.bind(map);
      map.coveringTiles = (options) => coveringTiles(Object.assign({ calculateTileZoom: lod }, options));
      if (terrainTiles) {
        const update = terrainTiles.update.bind(terrainTiles);
        terrainTiles.update = (camera, ...rest) => update({ ...camera, fov: before.fov }, ...rest);
      }
    } catch (err) {
      end();
      throw err;
    }
    return end;
  }

  /** Where the recorded square is on the canvas, in whole pixels so that it can be copied as it is. */
  private captureCrop(): SquareCrop {
    const { x, y, size } = this.captureSquare;
    const scale = this.map.getCanvas().width / this.map.getContainer().clientWidth;
    return { x: Math.round(x * scale), y: Math.round(y * scale), size: Math.round(size * scale) };
  }

  /** Draws the map as it is now, without waiting for tiles, and calls `draw` before the canvas is cleared. */
  captureNow(draw: (canvas: HTMLCanvasElement, crop: SquareCrop) => void): void {
    const { map } = this;
    const canvas = map.getCanvas();
    map.redraw();
    if (canvas.getContext('webgl2')?.isContextLost()) {
      throw new Error('The browser stopped drawing the map. Please export again.');
    }
    draw(canvas, this.captureCrop());
  }

  /**
   * Calls `draw` in the same frame in which the map has finished loading and drawing.
   * The WebGL canvas can only be read inside that frame.
   */
  captureWhenSettled(
    layers: LayerId[],
    signal: AbortSignal,
    draw: (canvas: HTMLCanvasElement, crop: SquareCrop) => void
  ): Promise<void> {
    const { map } = this;
    // Clouds and the forecast on the ground are not loaded as tiles
    const sources = layers
      .filter((id) => id !== 'cloud' && !isSurfaceLayer(id))
      .map((id) => (id === 'avalanche-detail' ? 'slabs' : id));
    return new Promise<void>((resolve, reject) => {
      let timer = 0;
      let lateFrame = false;
      const finish = (err?: unknown) => {
        window.clearTimeout(timer);
        map.off('idle', capture);
        map.off('render', captureLate);
        signal.removeEventListener('abort', onAbort);
        if (err === undefined) resolve();
        else reject(err);
      };
      const capture = () => {
        // The map does not know of what these overlays load, and `idle` comes again after it
        const loading = lateFrame ? null : this.whenOverlaysLoaded();
        if (loading) {
          void loading.then(() => map.triggerRepaint());
          return;
        }
        try {
          const canvas = map.getCanvas();
          draw(canvas, this.captureCrop());
          finish();
        } catch (err) {
          finish(err);
        }
      };
      const captureLate = () => {
        if (lateFrame) capture();
      };
      const onAbort = () => finish(signal.reason);
      const onTimeout = () => {
        // Browsers pause drawing in background tabs, so time spent there does not count
        if (document.hidden) {
          timer = window.setTimeout(onTimeout, 20_000);
        } else if (
          sources.every((id) => map.isSourceLoaded(id)) &&
          !this.whenOverlaysLoaded()
        ) {
          // Only the base map is slow: record rather than wait forever
          lateFrame = true;
          map.triggerRepaint();
        } else {
          finish(new Error('The overlay did not finish loading. Please try again.'));
        }
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort);
      map.on('idle', capture);
      map.on('render', captureLate);
      timer = window.setTimeout(onTimeout, 20_000);
      map.triggerRepaint();
    });
  }

  getViewState() {
    const c = this.map.getCenter();
    return {
      lng: c.lng,
      lat: c.lat,
      zoom: this.map.getZoom(),
      pitch: this.map.getPitch(),
      bearing: this.map.getBearing(),
      is3D: this.is3D,
    };
  }
}
