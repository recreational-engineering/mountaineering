import {
  Map as MapLibreMap,
  Marker,
  ScaleControl,
  setWorkerUrl,
  type GeoJSONSource,
  type ImageSource,
  type StyleSpecification,
} from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import {
  ALPS_MAX_BOUNDS,
  ALPS_WEATHER_BBOX,
  BASEMAP_SOURCES,
  DEFAULT_VIEW,
  DEM_PRIMARY_TILES,
  SWISS_BOUNDS,
} from '../config/alps';
import { DemTileCache } from '../data/dem';
import { registerSlopeProtocol } from '../data/slope-protocol';
import { bboxToImageCoords, type RenderedWeatherOverlay } from '../data/weather-grid';
import type {
  BasemapId,
  EawsRegionProperties,
  GeoJsonFeatureCollection,
  GeoJsonGeometry,
  LayerId,
  TourWaypoint,
} from '../types';

export interface MapControllerCallbacks {
  onMapClick: (lng: number, lat: number) => void;
  onMouseMove: (lng: number, lat: number, zoom: number) => void;
  onViewChange: () => void;
  onViewportSettle: (bbox: [number, number, number, number], zoom: number) => void;
}

const EMPTY_FC: GeoJsonFeatureCollection = { type: 'FeatureCollection', features: [] };

function createBlankImageDataUrl(): string {
  const c = document.createElement('canvas');
  c.width = 2;
  c.height = 2;
  return c.toDataURL('image/png');
}

function createWindArrowCanvas(): HTMLCanvasElement {
  const size = 48;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, size, size);

  // Clean directional arrow pointing North (0 deg)
  ctx.save();
  ctx.translate(size / 2, size / 2);

  // Soft white halo for contrast over snow and rock
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(0, 14);
  ctx.lineTo(0, -14);
  ctx.moveTo(-8, -5);
  ctx.lineTo(0, -14);
  ctx.lineTo(8, -5);
  ctx.stroke();

  // Crisp slate ink arrow
  ctx.strokeStyle = '#0f172a';
  ctx.lineWidth = 2.6;
  ctx.beginPath();
  ctx.moveTo(0, 14);
  ctx.lineTo(0, -14);
  ctx.moveTo(-8, -5);
  ctx.lineTo(0, -14);
  ctx.lineTo(8, -5);
  ctx.stroke();

  ctx.restore();
  return c;
}

export class MapController {
  readonly map: MapLibreMap;
  private is3D = DEFAULT_VIEW.is3D;
  private waypointMarkers: Marker[] = [];
  private inspectorMarker: Marker | null = null;
  private profileHoverMarker: Marker | null = null;
  private settleTimer: number | null = null;
  private ready = false;
  private readyQueue: Array<() => void> = [];

  constructor(
    container: HTMLElement,
    demCache: DemTileCache,
    initial: {
      lng: number;
      lat: number;
      zoom: number;
      pitch: number;
      bearing: number;
      is3D: boolean;
      basemap: BasemapId;
    },
    callbacks: MapControllerCallbacks
  ) {
    setWorkerUrl(workerUrl);
    registerSlopeProtocol(demCache);
    this.is3D = initial.is3D;
    const blankImg = createBlankImageDataUrl();
    const initialCoords = bboxToImageCoords(ALPS_WEATHER_BBOX);

    const style: StyleSpecification = {
      version: 8,
      name: 'Alps Mountaineering',
      glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
      sources: {
        dem: {
          type: 'raster-dem',
          tiles: DEM_PRIMARY_TILES,
          tileSize: 512,
          maxzoom: 14,
          encoding: 'terrarium',
          attribution: '<a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener">© Mapterhorn</a>',
        },
        opentopomap: {
          type: 'raster',
          tiles: BASEMAP_SOURCES.opentopomap,
          tileSize: 256,
          maxzoom: 17,
          attribution:
            '© <a href="https://opentopomap.org" target="_blank" rel="noopener">OpenTopoMap</a> (<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OSM</a>)',
        },
        'swisstopo-topo': {
          type: 'raster',
          tiles: BASEMAP_SOURCES.swisstopoTopo,
          tileSize: 256,
          maxzoom: 18,
          bounds: SWISS_BOUNDS,
          attribution: '© <a href="https://www.swisstopo.admin.ch" target="_blank" rel="noopener">swisstopo</a>',
        },
        'esri-satellite': {
          type: 'raster',
          tiles: BASEMAP_SOURCES.esriSatellite,
          tileSize: 256,
          maxzoom: 18,
          attribution: '© Esri World Imagery',
        },
        'swisstopo-aerial': {
          type: 'raster',
          tiles: BASEMAP_SOURCES.swisstopoAerial,
          tileSize: 256,
          maxzoom: 19,
          bounds: SWISS_BOUNDS,
          attribution: '© <a href="https://www.swisstopo.admin.ch" target="_blank" rel="noopener">swisstopo SWISSIMAGE</a>',
        },
        slope: {
          type: 'raster',
          tiles: ['slope://{z}/{x}/{y}'],
          tileSize: 512,
          maxzoom: 14,
        },
        avalanche: {
          type: 'geojson',
          data: EMPTY_FC,
          attribution:
            '© <a href="https://avalanche.report/more/open-data" target="_blank" rel="noopener">EAWS / Euregio</a> · <a href="https://www.slf.ch/" target="_blank" rel="noopener">SLF</a>',
        },
        'weather-snow': {
          type: 'image',
          url: blankImg,
          coordinates: initialCoords,
        },
        'weather-cloud': {
          type: 'image',
          url: blankImg,
          coordinates: initialCoords,
        },
        'weather-wind': {
          type: 'image',
          url: blankImg,
          coordinates: initialCoords,
        },
        'snow-labels': {
          type: 'geojson',
          data: EMPTY_FC,
        },
        'wind-arrows': {
          type: 'geojson',
          data: EMPTY_FC,
        },
        'tour-line': {
          type: 'geojson',
          data: EMPTY_FC,
        },
      },
      layers: [
        {
          id: 'bg',
          type: 'background',
          paint: { 'background-color': '#dbe4ee' },
        },
        {
          id: 'base-opentopomap',
          type: 'raster',
          source: 'opentopomap',
          layout: { visibility: initial.basemap === 'topo' ? 'visible' : 'none' },
        },
        {
          id: 'base-swisstopo-topo',
          type: 'raster',
          source: 'swisstopo-topo',
          layout: { visibility: initial.basemap === 'topo' ? 'visible' : 'none' },
        },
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
          source: 'dem',
          layout: { visibility: 'visible' },
          paint: {
            'hillshade-exaggeration': 0.35,
            'hillshade-shadow-color': '#1e293b',
            'hillshade-highlight-color': '#ffffff',
            'hillshade-illumination-direction': 315,
          },
        },
        {
          id: 'layer-avalanche-fill',
          type: 'fill',
          source: 'avalanche',
          layout: { visibility: 'none' },
          paint: {
            'fill-color': ['coalesce', ['get', 'fillColor'], '#94A3B8'],
            'fill-opacity': 0.48,
          },
        },
        {
          id: 'layer-avalanche-outline',
          type: 'line',
          source: 'avalanche',
          layout: { visibility: 'none' },
          paint: {
            'line-color': '#0f172a',
            'line-opacity': 0.45,
            'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.7, 12, 1.5],
          },
        },
        {
          id: 'layer-snow',
          type: 'raster',
          source: 'weather-snow',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 0.6, 'raster-fade-duration': 0 },
        },
        {
          id: 'layer-wind',
          type: 'raster',
          source: 'weather-wind',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 0.55, 'raster-fade-duration': 0 },
        },
        {
          id: 'layer-cloud',
          type: 'raster',
          source: 'weather-cloud',
          layout: { visibility: 'none' },
          paint: { 'raster-opacity': 0.65, 'raster-fade-duration': 0 },
        },
        {
          id: 'layer-slope',
          type: 'raster',
          source: 'slope',
          layout: { visibility: 'visible' },
          paint: { 'raster-opacity': 0.55, 'raster-resampling': 'nearest' },
        },
        {
          id: 'layer-snow-labels',
          type: 'symbol',
          source: 'snow-labels',
          layout: {
            visibility: 'none',
            'text-field': ['get', 'label'],
            'text-size': 11,
            'text-allow-overlap': false,
          },
          paint: {
            'text-color': '#0c4a6e',
            'text-halo-color': 'rgba(255,255,255,0.92)',
            'text-halo-width': 1.8,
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
        {
          id: 'tour-line-casing',
          type: 'line',
          source: 'tour-line',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#ffffff',
            'line-width': 6,
            'line-opacity': 0.92,
          },
        },
        {
          id: 'tour-line-core',
          type: 'line',
          source: 'tour-line',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: {
            'line-color': '#0369a1',
            'line-width': 3.5,
            'line-dasharray': [2, 1.2],
          },
        },
      ],
    };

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
      maxPitch: 75,
      attributionControl: { compact: true },
    });

    this.map.addControl(new ScaleControl({ maxWidth: 110, unit: 'metric' }), 'bottom-left');

    this.map.on('load', () => {
      // Register wind arrow sprite
      const arrowCanvas = createWindArrowCanvas();
      const ctx = arrowCanvas.getContext('2d');
      if (ctx) {
        const imgData = ctx.getImageData(0, 0, arrowCanvas.width, arrowCanvas.height);
        this.map.addImage('wind-arrow', {
          width: arrowCanvas.width,
          height: arrowCanvas.height,
          data: new Uint8Array(imgData.data.buffer),
        });
      }

      if (this.is3D) {
        this.map.setTerrain({ source: 'dem', exaggeration: 1.15 });
      }

      this.ready = true;
      for (const fn of this.readyQueue) fn();
      this.readyQueue = [];
    });

    this.map.on('click', (e) => {
      callbacks.onMapClick(e.lngLat.lng, e.lngLat.lat);
    });

    this.map.on('mousemove', (e) => {
      callbacks.onMouseMove(e.lngLat.lng, e.lngLat.lat, this.map.getZoom());
    });

    this.map.on('moveend', () => {
      callbacks.onViewChange();
      if (this.settleTimer !== null) window.clearTimeout(this.settleTimer);
      this.settleTimer = window.setTimeout(() => {
        const b = this.map.getBounds();
        callbacks.onViewportSettle(
          [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()],
          this.map.getZoom()
        );
      }, 650);
    });
  }

  private whenReady(fn: () => void): void {
    if (this.ready) fn();
    else this.readyQueue.push(fn);
  }

  setBasemap(id: BasemapId): void {
    this.whenReady(() => {
      const isTopo = id === 'topo';
      this.map.setLayoutProperty('base-opentopomap', 'visibility', isTopo ? 'visible' : 'none');
      this.map.setLayoutProperty('base-swisstopo-topo', 'visibility', isTopo ? 'visible' : 'none');
      this.map.setLayoutProperty('base-esri-satellite', 'visibility', isTopo ? 'none' : 'visible');
      this.map.setLayoutProperty('base-swisstopo-aerial', 'visibility', isTopo ? 'none' : 'visible');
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
        this.map.setTerrain({ source: 'dem', exaggeration: 1.15 });
        if (this.map.getPitch() < 25) {
          this.map.easeTo({ pitch: 48, duration: 550 });
        }
      } else {
        this.map.setTerrain(null);
        this.map.easeTo({ pitch: 0, duration: 450 });
      }
    });
  }

  resetNorth(): void {
    this.map.easeTo({ bearing: 0, pitch: this.is3D ? 42 : 0, duration: 450 });
  }

  flyTo(lng: number, lat: number, zoom: number, pitch?: number, bearing?: number): void {
    const targetPitch = pitch !== undefined ? (this.is3D ? pitch : 0) : this.is3D ? 46 : 0;
    this.map.flyTo({
      center: [lng, lat],
      zoom,
      pitch: targetPitch,
      bearing: bearing ?? this.map.getBearing(),
      duration: 950,
    });
  }

  setLayerVisibility(id: LayerId, visible: boolean, showWindArrows = true): void {
    this.whenReady(() => {
      const vis = visible ? 'visible' : 'none';
      if (id === 'slope') {
        this.map.setLayoutProperty('layer-slope', 'visibility', vis);
      } else if (id === 'avalanche') {
        this.map.setLayoutProperty('layer-avalanche-fill', 'visibility', vis);
        this.map.setLayoutProperty('layer-avalanche-outline', 'visibility', vis);
      } else if (id === 'snow') {
        this.map.setLayoutProperty('layer-snow', 'visibility', vis);
        this.map.setLayoutProperty('layer-snow-labels', 'visibility', vis);
      } else if (id === 'cloud') {
        this.map.setLayoutProperty('layer-cloud', 'visibility', vis);
      } else if (id === 'wind') {
        this.map.setLayoutProperty('layer-wind', 'visibility', vis);
        this.map.setLayoutProperty(
          'layer-wind-arrows',
          'visibility',
          visible && showWindArrows ? 'visible' : 'none'
        );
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
    this.whenReady(() => {
      if (id === 'slope') {
        this.map.setPaintProperty('layer-slope', 'raster-opacity', clamped);
      } else if (id === 'avalanche') {
        this.map.setPaintProperty('layer-avalanche-fill', 'fill-opacity', clamped * 0.72);
        this.map.setPaintProperty('layer-avalanche-outline', 'line-opacity', Math.min(0.85, clamped));
      } else if (id === 'snow') {
        this.map.setPaintProperty('layer-snow', 'raster-opacity', clamped);
      } else if (id === 'cloud') {
        this.map.setPaintProperty('layer-cloud', 'raster-opacity', clamped);
      } else if (id === 'wind') {
        this.map.setPaintProperty('layer-wind', 'raster-opacity', clamped);
      }
    });
  }

  setAvalancheData(
    fc: GeoJsonFeatureCollection<GeoJsonGeometry, EawsRegionProperties>
  ): void {
    this.whenReady(() => {
      const src = this.map.getSource('avalanche') as GeoJSONSource | undefined;
      src?.setData(fc as unknown as Parameters<GeoJSONSource['setData']>[0]);
    });
  }

  setWeatherOverlay(layer: 'snow' | 'cloud' | 'wind', overlay: RenderedWeatherOverlay): void {
    this.whenReady(() => {
      const srcId = `weather-${layer}`;
      const imgSrc = this.map.getSource(srcId) as ImageSource | undefined;
      imgSrc?.updateImage({
        url: overlay.dataUrl,
        coordinates: overlay.coordinates,
      });

      if (layer === 'snow') {
        const lblSrc = this.map.getSource('snow-labels') as GeoJSONSource | undefined;
        lblSrc?.setData(overlay.snowLabels as unknown as Parameters<GeoJSONSource['setData']>[0]);
      } else if (layer === 'wind') {
        const arrowSrc = this.map.getSource('wind-arrows') as GeoJSONSource | undefined;
        arrowSrc?.setData(overlay.windArrows as unknown as Parameters<GeoJSONSource['setData']>[0]);
      }
    });
  }

  setInspectorPin(lng: number | null, lat: number | null): void {
    if (lng === null || lat === null) {
      this.inspectorMarker?.remove();
      this.inspectorMarker = null;
      return;
    }

    if (!this.inspectorMarker) {
      const el = document.createElement('div');
      el.className = 'inspector-pin';
      this.inspectorMarker = new Marker({ element: el })
        .setLngLat([lng, lat])
        .addTo(this.map);
    } else {
      this.inspectorMarker.setLngLat([lng, lat]);
    }
  }

  setTourWaypoints(waypoints: TourWaypoint[]): void {
    for (const m of this.waypointMarkers) m.remove();
    this.waypointMarkers = [];

    const coords = waypoints.map((w) => [w.lng, w.lat]);
    const fc: GeoJsonFeatureCollection =
      coords.length >= 2
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'LineString', coordinates: coords },
                properties: {},
              },
            ],
          }
        : EMPTY_FC;

    this.whenReady(() => {
      const src = this.map.getSource('tour-line') as GeoJSONSource | undefined;
      src?.setData(fc as unknown as Parameters<GeoJSONSource['setData']>[0]);
    });

    waypoints.forEach((wp, i) => {
      const el = document.createElement('div');
      el.className = 'wp-marker';
      if (i === 0) el.classList.add('start');
      else if (i === waypoints.length - 1 && waypoints.length > 1) el.classList.add('end');
      el.textContent = String(i + 1);
      const marker = new Marker({ element: el })
        .setLngLat([wp.lng, wp.lat])
        .addTo(this.map);
      this.waypointMarkers.push(marker);
    });
  }

  setProfileHoverPoint(lng: number | null, lat: number | null): void {
    if (lng === null || lat === null) {
      this.profileHoverMarker?.remove();
      this.profileHoverMarker = null;
      return;
    }
    if (!this.profileHoverMarker) {
      const el = document.createElement('div');
      el.className = 'profile-hover-pin';
      this.profileHoverMarker = new Marker({ element: el })
        .setLngLat([lng, lat])
        .addTo(this.map);
    } else {
      this.profileHoverMarker.setLngLat([lng, lat]);
    }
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
