import 'maplibre-gl/dist/maplibre-gl.css';
import './styles/tokens.css';
import './styles/layout.css';
import './styles/components.css';

import { DEFAULT_VIEW } from './config/alps';
import { AvalancheService } from './data/avalanche';
import { DemTileCache } from './data/dem';
import { exportTourToGpx, parseGpxWaypoints } from './data/gpx';
import { WeatherService } from './data/weather-grid';
import { MapController } from './map/map-controller';
import { computeTourStats } from './tour/planner';
import type {
  BasemapId,
  CloudAltitude,
  LayerId,
  LayerState,
  PointInspection,
  TourProfilePoint,
  TourWaypoint,
} from './types';
import { InspectorCard } from './ui/inspector-card';
import { LayerPanel } from './ui/layer-panel';
import { SearchBar } from './ui/search-bar';
import { TimelineAndTelemetry } from './ui/timeline';
import { showInfoModal, Toolbar } from './ui/toolbar';
import { TourDrawer } from './ui/tour-drawer';
import { readUrlState, writeUrlState } from './ui/url-state';

const WEATHER_LAYERS: Array<'snow' | 'cloud' | 'wind'> = ['snow', 'cloud', 'wind'];

function bootstrap(): void {
  const mapEl = document.getElementById('map')!;
  const searchMount = document.getElementById('hud-search-mount')!;
  const toolbarMount = document.getElementById('hud-toolbar-mount')!;
  const layersMount = document.getElementById('hud-layers-mount')!;
  const inspectorMount = document.getElementById('hud-inspector-mount')!;
  const bottomMount = document.getElementById('hud-bottom-mount')!;

  const urlState = readUrlState();
  let basemap: BasemapId = urlState.basemap ?? 'topo';
  let is3D = urlState.is3D ?? DEFAULT_VIEW.is3D;
  let cloudAltitude: CloudAltitude = 'total';
  let showWindArrows = true;
  let forecastHour = 0;
  let planMode = false;

  const initialLayers = new Set<LayerId>(urlState.layers ?? ['slope']);
  const layers: Record<LayerId, LayerState> = {
    slope: { visible: initialLayers.has('slope'), opacity: 0.55, status: 'idle' },
    avalanche: { visible: initialLayers.has('avalanche'), opacity: 0.65, status: 'idle' },
    snow: { visible: initialLayers.has('snow'), opacity: 0.6, status: 'idle' },
    cloud: { visible: initialLayers.has('cloud'), opacity: 0.65, status: 'idle' },
    wind: { visible: initialLayers.has('wind'), opacity: 0.55, status: 'idle' },
  };

  let waypoints: TourWaypoint[] = [];
  let profile: TourProfilePoint[] = [];
  let lastInspected: PointInspection | null = null;
  let lastTelemetryTime = 0;

  const demCache = new DemTileCache(96);
  const weatherService = new WeatherService();
  const avalancheService = new AvalancheService();

  const persistUrl = () => {
    const view = mapController.getViewState();
    const activeLayers = (Object.keys(layers) as LayerId[]).filter((k) => layers[k].visible);
    writeUrlState({
      ...view,
      basemap,
      layers: activeLayers,
    });
  };

  const anyWeatherVisible = () =>
    layers.snow.visible || layers.cloud.visible || layers.wind.visible;

  const syncTimelineVisibility = () => {
    timeline.setVisible(anyWeatherVisible());
  };

  const renderWeatherLayers = (useRefinedIfAvailable = true) => {
    const activeGrid = useRefinedIfAvailable ? weatherService.getActiveGrid() : null;
    for (const w of WEATHER_LAYERS) {
      if (!layers[w].visible) continue;
      const overlay = weatherService.renderLayer(w, forecastHour, cloudAltitude, activeGrid);
      if (overlay) {
        mapController.setWeatherOverlay(w, overlay);
      }
    }
  };

  const ensureWeatherLoaded = async (triggerLayer: 'snow' | 'cloud' | 'wind') => {
    for (const w of WEATHER_LAYERS) {
      if (w === triggerLayer || layers[w].visible) {
        layers[w].status = 'loading';
        layerPanel.syncLayer(w, layers[w]);
      }
    }
    try {
      await weatherService.ensureBaseGrid();
      timeline.setTimes(weatherService.getTimes());
      for (const w of WEATHER_LAYERS) {
        layers[w].status = 'live';
        layers[w].detail = 'Live';
        layerPanel.syncLayer(w, layers[w]);
      }
      renderWeatherLayers(true);
    } catch {
      for (const w of WEATHER_LAYERS) {
        if (layers[w].status === 'loading') {
          layers[w].status = 'error';
          layers[w].detail = 'Offline';
          layerPanel.syncLayer(w, layers[w]);
        }
      }
    }
  };

  const ensureAvalancheLoaded = async () => {
    layers.avalanche.status = 'loading';
    layerPanel.syncLayer('avalanche', layers.avalanche);
    try {
      const { geojson, loadedRegions, totalRegions } = await avalancheService.load();
      mapController.setAvalancheData(geojson);
      layers.avalanche.status = loadedRegions > 0 ? 'live' : 'partial';
      layers.avalanche.detail = loadedRegions > 0 ? `${loadedRegions}/${totalRegions}` : 'No data';
      layerPanel.syncLayer('avalanche', layers.avalanche);
    } catch (err) {
      console.error('Avalanche load failed:', err);
      layers.avalanche.status = 'error';
      layers.avalanche.detail = 'Error';
      layerPanel.syncLayer('avalanche', layers.avalanche);
    }
  };

  const updateTourView = async () => {
    mapController.setTourWaypoints(waypoints);
    const provisionalStats = computeTourStats(waypoints, profile);
    tourDrawer.render(planMode, waypoints, profile, provisionalStats);

    if (waypoints.length >= 2) {
      try {
        profile = await demCache.sampleRouteProfile(waypoints, 80);
      } catch {
        profile = [];
      }
    } else {
      profile = [];
    }
    const finalStats = computeTourStats(waypoints, profile);
    tourDrawer.render(planMode, waypoints, profile, finalStats);
  };

  const handleInspectPoint = async (lng: number, lat: number) => {
    mapController.setInspectorPin(lng, lat);

    // Ensure avalanche regions are ready silently for point info
    if (layers.avalanche.status === 'idle') {
      avalancheService
        .load()
        .then(({ geojson, loadedRegions, totalRegions }) => {
          mapController.setAvalancheData(geojson);
          layers.avalanche.status = loadedRegions > 0 ? 'live' : 'partial';
          layers.avalanche.detail = loadedRegions > 0 ? `${loadedRegions}/${totalRegions}` : 'No data';
          layerPanel.syncLayer('avalanche', layers.avalanche);
          if (lastInspected) {
            lastInspected.avalanche = avalancheService.lookupAtPoint(
              lastInspected.dem.lng,
              lastInspected.dem.lat
            );
            inspectorCard.render(lastInspected);
          }
        })
        .catch(() => {});
    }

    const demPromise = demCache
      .samplePoint(lng, lat, Math.max(12, mapController.map.getZoom()))
      .catch(() => ({
        lng,
        lat,
        elevation: 0,
        slopeDeg: 0,
        aspectDeg: 0,
        aspectCardinal: '—',
      }));

    const dem = await demPromise;
    const gridWeather = weatherService.sampleFromGrid(lng, lat, forecastHour);
    const avy = avalancheService.lookupAtPoint(lng, lat);

    const inspection: PointInspection = {
      dem,
      weather: gridWeather,
      avalanche: avy,
      weatherLoading: true,
    };
    lastInspected = inspection;
    inspectorCard.render(inspection);

    try {
      const exactWeather = await weatherService.fetchPointWeather(lng, lat, forecastHour);
      if (lastInspected === inspection) {
        inspection.weather = exactWeather;
        inspection.weatherLoading = false;
        inspectorCard.render(inspection);
      }
    } catch {
      if (lastInspected === inspection) {
        inspection.weatherLoading = false;
        inspectorCard.render(inspection);
      }
    }
  };

  const handleAddWaypoint = async (lng: number, lat: number) => {
    const cached = demCache.sampleCached(lng, lat, 13);
    const wp: TourWaypoint = {
      id: `wp-${Date.now()}-${waypoints.length}`,
      lng,
      lat,
      elevation: cached?.elevation ?? 0,
      slopeDeg: cached?.slopeDeg ?? 0,
      label: `WP ${waypoints.length + 1}`,
    };
    waypoints = [...waypoints, wp];
    await updateTourView();

    // Refine exact elevation from DEM if tile wasn't cached yet
    if (!cached) {
      try {
        const dem = await demCache.samplePoint(lng, lat, 13);
        wp.elevation = dem.elevation;
        wp.slopeDeg = dem.slopeDeg;
        await updateTourView();
      } catch {
        // Keep provisional value
      }
    }
  };

  // Initialize MapController
  const mapController = new MapController(
    mapEl,
    demCache,
    {
      lng: urlState.lng ?? DEFAULT_VIEW.lng,
      lat: urlState.lat ?? DEFAULT_VIEW.lat,
      zoom: urlState.zoom ?? DEFAULT_VIEW.zoom,
      pitch: urlState.pitch ?? DEFAULT_VIEW.pitch,
      bearing: urlState.bearing ?? DEFAULT_VIEW.bearing,
      is3D,
      basemap,
    },
    {
      onMapClick: (lng, lat) => {
        if (planMode) {
          void handleAddWaypoint(lng, lat);
        } else {
          void handleInspectPoint(lng, lat);
        }
      },
      onMouseMove: (lng, lat, zoom) => {
        const now = performance.now();
        if (now - lastTelemetryTime < 75) return;
        lastTelemetryTime = now;
        const sample = demCache.sampleCached(lng, lat, zoom);
        timeline.updateTelemetry(lng, lat, sample);
      },
      onViewChange: () => {
        persistUrl();
      },
      onViewportSettle: async (bbox, zoom) => {
        if (zoom >= 9 && anyWeatherVisible()) {
          try {
            await weatherService.fetchRefinedGrid(bbox);
            renderWeatherLayers(true);
          } catch {
            // Retain base grid silently
          }
        }
      },
    }
  );

  // Initialize UI Components
  new SearchBar(searchMount, {
    onSelectPlace: (result) => {
      mapController.flyTo(result.lng, result.lat, result.featureCode === 'MT' ? 12.8 : 11.4);
    },
    onSelectPreset: (preset) => {
      mapController.flyTo(preset.lng, preset.lat, preset.zoom, preset.pitch, preset.bearing);
    },
  });

  const toolbar = new Toolbar(toolbarMount, {
    onTogglePlanMode: () => {
      planMode = !planMode;
      toolbar.syncPlanMode(planMode);
      mapEl.classList.toggle('cursor-plan', planMode);
      if (planMode) {
        inspectorCard.hide();
        mapController.setInspectorPin(null, null);
      }
      void updateTourView();
    },
    onImportGpx: async (xml) => {
      const pts = parseGpxWaypoints(xml);
      if (pts.length === 0) return;
      // Downsample very dense GPS tracks for clean editing/display
      const stride = pts.length > 40 ? Math.ceil(pts.length / 40) : 1;
      const picked = pts.filter((_, i) => i === 0 || i === pts.length - 1 || i % stride === 0);
      waypoints = picked.map((p, i) => ({
        id: `gpx-${Date.now()}-${i}`,
        lng: p.lng,
        lat: p.lat,
        elevation: p.elevation ?? 0,
        slopeDeg: 0,
        label: `WP ${i + 1}`,
      }));
      planMode = false;
      toolbar.syncPlanMode(false);
      mapEl.classList.remove('cursor-plan');
      await updateTourView();

      const lngs = waypoints.map((w) => w.lng);
      const lats = waypoints.map((w) => w.lat);
      mapController.map.fitBounds(
        [
          [Math.min(...lngs), Math.min(...lats)],
          [Math.max(...lngs), Math.max(...lats)],
        ],
        { padding: 70, duration: 850 }
      );
    },
    onToggle3D: () => {
      is3D = !is3D;
      mapController.set3D(is3D);
      toolbar.sync3D(is3D);
      layerPanel.sync3D(is3D);
      persistUrl();
    },
    onResetNorth: () => mapController.resetNorth(),
    onOpenInfo: () => showInfoModal(),
  });

  const layerPanel = new LayerPanel(layersMount, {
    onToggleLayer: (id, visible) => {
      layers[id].visible = visible;
      mapController.setLayerVisibility(id, visible, showWindArrows);
      layerPanel.syncLayer(id, layers[id]);
      syncTimelineVisibility();
      persistUrl();

      if (visible && id === 'avalanche' && layers.avalanche.status === 'idle') {
        void ensureAvalancheLoaded();
      }
      if (visible && (id === 'snow' || id === 'cloud' || id === 'wind')) {
        if (weatherService.getActiveGrid()) {
          layers[id].status = 'live';
          layers[id].detail = 'Live';
          layerPanel.syncLayer(id, layers[id]);
          renderWeatherLayers(true);
        } else {
          void ensureWeatherLoaded(id);
        }
      }
    },
    onChangeOpacity: (id, opacity) => {
      layers[id].opacity = opacity;
      mapController.setLayerOpacity(id, opacity);
    },
    onChangeBasemap: (id) => {
      basemap = id;
      mapController.setBasemap(id);
      layerPanel.syncBasemap(id);
      persistUrl();
    },
    onToggleHillshade: (visible) => mapController.setHillshade(visible),
    onToggle3D: (enabled) => {
      is3D = enabled;
      mapController.set3D(is3D);
      toolbar.sync3D(is3D);
      persistUrl();
    },
    onChangeCloudAltitude: (alt) => {
      cloudAltitude = alt;
      layerPanel.syncCloudAltitude(alt);
      if (layers.cloud.visible) {
        renderWeatherLayers(true);
      }
    },
    onToggleWindArrows: (visible) => {
      showWindArrows = visible;
      if (layers.wind.visible) {
        mapController.setWindArrowsVisibility(visible);
      }
    },
  });

  const inspectorCard = new InspectorCard(inspectorMount, () => {
    lastInspected = null;
    mapController.setInspectorPin(null, null);
  });

  const tourDrawer = new TourDrawer(bottomMount, {
    onUndo: () => {
      waypoints = waypoints.slice(0, -1);
      void updateTourView();
    },
    onClear: () => {
      waypoints = [];
      profile = [];
      mapController.setProfileHoverPoint(null, null);
      void updateTourView();
    },
    onExportGpx: () => {
      if (waypoints.length === 0) return;
      const xml = exportTourToGpx(waypoints, 'Alps Mountaineering Tour');
      const blob = new Blob([xml], { type: 'application/gpx+xml' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `alps-tour-${new Date().toISOString().slice(0, 10)}.gpx`;
      a.click();
      URL.revokeObjectURL(url);
    },
    onHoverProfile: (pt) => {
      if (pt) mapController.setProfileHoverPoint(pt.lng, pt.lat);
      else mapController.setProfileHoverPoint(null, null);
    },
  });

  const timeline = new TimelineAndTelemetry(bottomMount, {
    onHourChange: (hourIdx) => {
      forecastHour = hourIdx;
      renderWeatherLayers(true);
      if (lastInspected) {
        const w = weatherService.sampleFromGrid(
          lastInspected.dem.lng,
          lastInspected.dem.lat,
          forecastHour
        );
        if (w) {
          lastInspected.weather = w;
          inspectorCard.render(lastInspected);
        }
      }
    },
  });

  // Sync initial UI state from URL or defaults
  layerPanel.syncBasemap(basemap);
  layerPanel.sync3D(is3D);
  toolbar.sync3D(is3D);
  for (const id of Object.keys(layers) as LayerId[]) {
    layerPanel.syncLayer(id, layers[id]);
    mapController.setLayerVisibility(id, layers[id].visible, showWindArrows);
    mapController.setLayerOpacity(id, layers[id].opacity);
  }
  syncTimelineVisibility();

  // Trigger initial data loads for any pre-enabled URL layers
  if (layers.avalanche.visible) {
    void ensureAvalancheLoaded();
  }
  const initialWeather = WEATHER_LAYERS.find((w) => layers[w].visible);
  if (initialWeather) {
    void ensureWeatherLoaded(initialWeather);
  }
}

bootstrap();
