import 'maplibre-gl/dist/maplibre-gl.css';
import './styles/tokens.css';
import './styles/layout.css';
import './styles/components.css';
import './styles/tour-list.css';

import {
  ALPS_WEATHER_BBOX,
  DEFAULT_VIEW,
  formatShortDay,
  getDefaultSeason,
  getDefaultTomorrowNoon,
  getForecastDays,
  NEW_SNOW_LAYERS,
  WINTER_ONLY_LAYERS,
} from './config/alps';
import { setContourOnlineStatus } from './data/contour-protocol';
import { AvalancheService } from './data/avalanche';
import { mixCloudFields, type CloudField } from './data/cloud-field';
import { CloudForecastStore } from './data/cloud-forecast';
import { MeasuredPrecip } from './data/measured-precip';
import { SatelliteClouds } from './data/satellite-clouds';
import { SunPointReader } from './data/sun-shadow';
import { DemTileCache, haversineMeters, lngLatToTilePixel, setDemOnlineChecker } from './data/dem';
import { exportTourToGpx, parseGpxTrack, thinTrack } from './data/gpx';
import {
  clearAllOfflineStorage,
  clearPassiveTileCache,
  deleteOfflinePack,
  downloadOfflinePack,
  getOfflineStorageStats,
  listOfflinePacks,
  offlinePackNeedsUpdate,
  registerOfflineSw,
} from './data/offline-cache';
import {
  bulletinPinValue,
  cloudPinValue,
  missingPinValue,
  slabsPinValue,
  slopePinValue,
  sunPinValue,
  SurfacePoint,
  type PinValue,
  HIDDEN_FROM_SATELLITE,
  seenSnowPinValue,
  zonesPinValue,
} from './data/pin-values';
import { PlaceStore } from './data/places';
import { snowMap } from './data/snow-map';
import { forecastAtReading, stationStore } from './data/stations';
import { evaluateSlabsPoint } from './data/slabs';
import { SLOPE_MAX_ZOOM } from './data/slope-field';
import {
  addFavorite,
  DEFAULT_SETTINGS,
  deleteTour,
  isFavorite,
  loadFavorites,
  loadSavedTours,
  loadSettings,
  saveSettings,
  saveTours,
  upsertTour,
} from './data/storage';
import { ForecastFiles } from './data/forecast-files';
import {
  isSurfaceLayer,
  SURFACE_LAYERS,
  SurfaceWeatherStore,
} from './data/surface-weather';
import { hourOfDay } from './data/surface-tile';
import { TerrainProtocolManager } from './data/terrain-protocol';
import { WeatherService } from './data/weather-grid';
import { MapController } from './map/map-controller';
import {
  exportGpxFile,
  getRuntimePlatform,
  initNativePlatform,
  isDeviceOnline,
  onConnectivityChange,
  shareLink,
  type GpsPosition,
} from './platform/ios';
import { APP_ADDRESS } from './config/brand';
import { UserLocation } from './platform/user-location';
import { preventPageZoom, undoPageZoom } from './platform/page-zoom';
import { searchGoals } from './data/goal-search';
import { searchHomePlaces } from './data/home-search';
import { DriveTimes } from './tour/drive-time';
import { TourRanker, type RankedTour } from './tour/ranking';
import { computeTourStats, isOutAndBack, isSkiTour, setPace } from './tour/planner';
import type { CatalogTour } from './tour/catalog';
import { loadListState, oneWayKm, saveListState, toRoute, TourBook, type BookEntry } from './tour/tour-book';
import { issueUrl, proposalLink, tourFromLink } from './tour/shared-tours';
import { describeTour, encodeTour } from './tour/tour-code';
import { DEFAULT_TOUR_LIST_STATE, visibleTours, type TourListItem, type TourListState } from './tour/tour-list';
import { TourListPanel, type TourListView } from './ui/tour-list-panel';
import { hutViewAt, loadHutViews, planFor, similarHuts, tourOfHut, type PlainHut } from './tour/similar-huts';
import { loadNavigation, RouteNavigator, saveNavigation, type WalkLog } from './tour/navigation';
import { TourBuilder } from './tour/tour-builder';
import { TrailNetwork } from './tour/trail-network';
import type {
  AppMode,
  AppSettings,
  BasemapId,
  FavoriteLocation,
  LayerId,
  LayerState,
  OfflineDownloadProgress,
  OfflineMapPack,
  PinLocation,
  PointInspection,
  SavedTour,
  SeasonMode,
  TourGroup,
  TourProfilePoint,
  HomeLocation,
  TourGoal,
  TourWaypoint,
  WeatherGrid,
  WeatherLayerId,
  WorkerSnowGrid,
} from './types';
import { BottomBar, type LegendRanges } from './ui/bottom-bar';
import { hoursNearestFirst } from './ui/hour-scrubber';
import { InspectorCard } from './ui/inspector-card';
import { LayerCard } from './ui/layer-card';
import { ResultPacer } from './ui/result-pacer';
import { SettingsPanel } from './ui/settings-panel';
import { isSliderMoving, untilSlidersRest, whenSlidersRest } from './ui/slider-activity';
import { TopBar } from './ui/top-bar';
import { showProgress } from './ui/panel-markup';
import { TourPanel } from './ui/tour-panel';
import { VideoPanel } from './ui/video-panel';
import { buildHash, readLastView, readUrlState, writeUrlState, type ViewLinkState } from './ui/url-state';
import { runInIdleTime } from './utils/idle-jobs';
import { buildVideoNotes } from './video/composer';
import { renderVideo } from './video/render-video';
import { exactTime, toStepTime, type VideoMoment } from './video/timeline';

const WEATHER_LAYERS: WeatherLayerId[] = [
  'cloud',
  'wind',
  'temp',
  'precip',
  'snow-height',
  'snow-quality',
  'new-snow-24',
  'new-snow-72',
];

function isWeatherLayer(id: LayerId): id is WeatherLayerId {
  return (WEATHER_LAYERS as string[]).includes(id);
}

/** New forecasts are published every 3 hours. */
const REFRESH_AFTER_MS = 3 * 3600_000;

function bootstrap(): void {
  const topMount = document.getElementById('top-bar-mount')!;
  const mapEl = document.getElementById('map')!;
  const layerCardMount = document.getElementById('layer-card-mount')!;
  const sideDrawerMount = document.getElementById('side-drawer-mount')!;
  const legendMount = document.getElementById('legend-bar-mount')!;
  const bulletinNotice = document.getElementById('bulletin-notice')!;
  const bottomMount = document.getElementById('bottom-bar-mount')!;
  preventPageZoom([mapEl, bottomMount]);
  undoPageZoom();

  setDemOnlineChecker(isDeviceOnline);
  void registerOfflineSw(import.meta.env.BASE_URL);

  const settings: AppSettings = loadSettings();
  setPace(settings.pace);
  const linkedTour = tourFromLink(location.hash);
  const urlState = linkedTour ? {} : readUrlState();
  if (Object.keys(urlState).length === 0) {
    const { season: lastSeason, layers: lastLayers, ...lastView } = readLastView();
    Object.assign(urlState, lastView);
    // In another season, its own layers are the better start
    if (lastSeason === (settings.seasonOverride ?? getDefaultSeason())) urlState.layers = lastLayers;
  }
  let season: SeasonMode = urlState.season ?? settings.seasonOverride ?? getDefaultSeason();
  let mode: AppMode = linkedTour ? 'list' : (urlState.mode ?? 'location');
  let settingsOpen = false;
  let basemap: BasemapId = urlState.basemap ?? 'topo';
  if (urlState.is3D !== undefined) settings.is3D = urlState.is3D;

  // Date & Time default to tomorrow noon
  const defaultSchedule = getDefaultTomorrowNoon();
  let selectedDate = urlState.date ?? defaultSchedule.dateStr;
  let selectedHour = urlState.hour ?? defaultSchedule.hour;

  const defaultInitialLayers: LayerId[] =
    urlState.layers ?? (season === 'winter' ? ['avalanche-detail'] : ['cloud']);
  const initialLayerSet = new Set<LayerId>(defaultInitialLayers);

  /** Shared by every overlay. */
  let overlayOpacity = 0.7;
  const layers: Record<LayerId, LayerState> = {
    sun: {
      visible: initialLayerSet.has('sun'),
      status: 'live',
      detail: 'Clear sky',
    },
    cloud: { visible: initialLayerSet.has('cloud'), status: 'idle' },
    wind: { visible: initialLayerSet.has('wind'), status: 'idle' },
    temp: { visible: initialLayerSet.has('temp'), status: 'idle' },
    precip: { visible: initialLayerSet.has('precip'), status: 'idle' },
    'avalanche-detail': {
      visible: season === 'winter' && initialLayerSet.has('avalanche-detail'),
      status: 'idle',
    },
    'avalanche-official': {
      visible: season === 'winter' && initialLayerSet.has('avalanche-official'),
      status: 'idle',
    },
    slope: {
      visible: season === 'winter' && initialLayerSet.has('slope'),
      status: 'idle',
    },
    'snow-height': {
      visible: season === 'winter' && initialLayerSet.has('snow-height'),
      status: 'idle',
    },
    'snow-quality': {
      visible: season === 'winter' && initialLayerSet.has('snow-quality'),
      status: 'idle',
    },
    'new-snow-24': {
      visible: season === 'winter' && settings.showNewSnow && initialLayerSet.has('new-snow-24'),
      status: 'idle',
    },
    'satellite-snow': {
      visible: season === 'winter' && initialLayerSet.has('satellite-snow'),
      status: 'loading',
    },
    zones: {
      visible: initialLayerSet.has('zones'),
      status: 'loading',
      detail: 'May have gaps',
    },
    'new-snow-72': {
      visible: season === 'winter' && settings.showNewSnow && initialLayerSet.has('new-snow-72'),
      status: 'idle',
    },
  };

  let favorites: FavoriteLocation[] = loadFavorites();
  let savedTours: SavedTour[] = loadSavedTours();
  let lastInspection: PointInspection | null = null;
  let surfacePoint: SurfacePoint | null = null;
  let sunPoint: SunPointReader | null = null;
  let shownClouds: CloudField | null = null;
  const tourBook = new TourBook();
  let listState: TourListState = loadListState({ ...DEFAULT_TOUR_LIST_STATE });
  /** What went wrong in the list. */
  let listNotice = '';
  let selectedTourId: string | null = null;
  let selectedTourProfile: TourProfilePoint[] = [];
  let ranking: { key: string; tours: RankedTour[] } = { key: '', tours: [] };
  let tourOfflineStatusMsg = '';
  /** About the last import. */
  let tourNotice = '';
  let settingsOfflineStatusMsg = '';
  let offlinePacks: OfflineMapPack[] = [];
  let offlineProgress: OfflineDownloadProgress | null = null;
  let loadedAvalancheDate: string | null = null;
  let avalancheRequestSeq = 0;
  let inspectSeq = 0;
  let tourSelectSeq = 0;

  const platformLabel =
    getRuntimePlatform() === 'ios'
      ? 'iOS Native App'
      : getRuntimePlatform() === 'android'
        ? 'Android App'
        : 'Web App';

  const refreshOfflinePacks = async () => {
    offlinePacks = await listOfflinePacks();
  };
  void refreshOfflinePacks().then(() => {
    if (mode === 'tour' && !settingsOpen) renderTourPanel();
    if (settingsOpen) void renderSettingsPanel();
  });

  const demCache = new DemTileCache(96);
  const weatherService = new WeatherService();
  const avalancheService = new AvalancheService();
  const terrainProtocol = new TerrainProtocolManager(demCache);
  const forecastFiles = new ForecastFiles();
  const observations = { precip: new MeasuredPrecip(), clouds: new SatelliteClouds() };
  const surfaceStore = new SurfaceWeatherStore(forecastFiles, observations);
  /** Overlay tiles are prepared on the page's own thread, one by one between the user's actions. */
  const whenPageIsFree = () => (videoExporting ? Promise.resolve() : untilSlidersRest());
  const cloudStore = new CloudForecastStore(forecastFiles, observations.clouds);
  const elevationAt = (lng: number, lat: number) =>
    demCache.samplePoint(lng, lat, 13).then((p) => p.elevation, () => null);
  const trailNetwork = new TrailNetwork(undefined, elevationAt);
  const tourRanker = new TourRanker({
    files: forecastFiles,
    surface: surfaceStore,
    dem: demCache,
    avalanche: avalancheService,
  });
  const drives = new DriveTimes();
  drives.setHome(settings.home);
  const driveMinutes = (lng: number, lat: number) => (drives.ready ? drives.minutes(lng, lat) : null);
  let munichDrives: DriveTimes | null = null;
  const isHomeMunich = () => settings.home.lng === DEFAULT_SETTINGS.home.lng && settings.home.lat === DEFAULT_SETTINGS.home.lat;
  const drivesReady = async () => {
    try {
      await drives.prepare(selectedDate);
      if (!isHomeMunich()) await (munichDrives ??= drives.from(DEFAULT_SETTINGS.home)).prepare(selectedDate);
    } catch (err) {
      console.warn('[drive] no drive times:', err);
    }
  };
  /** For huts, which are reached over passes that may be closed on the chosen day. */
  const summerDrives = async (home: HomeLocation) => {
    const summer = drives.from(home);
    await summer.prepare(`${selectedDate.slice(0, 4)}-08-15`).catch((err: unknown) => console.warn('[drive] no drive times:', err));
    return (lng: number, lat: number) => (summer.ready ? summer.minutes(lng, lat) : null);
  };
  const tourBuilder = new TourBuilder({
    network: trailNetwork,
    season: () => season,
    drivesReady,
    driveMinutes,
    elevationAt,
    onChange: () => {
      showBuiltTour();
      renderTourPanel();
    },
  });
  let cancelScheduleRefresh: (() => void) | null = null;
  let persistUrlTimer: number | null = null;

  const getCurrentPeriod = (): 'am' | 'pm' => (selectedHour < 12 ? 'am' : 'pm');

  const getActiveLayerIds = (): LayerId[] =>
    (Object.keys(layers) as LayerId[]).filter((id) => layers[id].visible);

  const anyWeatherVisible = (): boolean => WEATHER_LAYERS.some((w) => layers[w].visible);
  const visibleSurfaceLayers = () => SURFACE_LAYERS.filter((w) => layers[w].visible);
  const getSurfaceTime = (): string =>
    `${selectedDate}T${String(selectedHour).padStart(2, '0')}:00`;

  const getLinkState = (): ViewLinkState => ({
    ...mapController.getViewState(),
    basemap,
    season,
    mode,
    date: selectedDate,
    hour: selectedHour,
    layers: getActiveLayerIds(),
    pin: lastInspection
      ? { lng: lastInspection.dem.lng, lat: lastInspection.dem.lat, name: lastInspection.placeName }
      : undefined,
  });

  const persistUrl = () => {
    if (persistUrlTimer !== null) window.clearTimeout(persistUrlTimer);
    persistUrlTimer = window.setTimeout(() => {
      persistUrlTimer = null;
      writeUrlState(getLinkState());
    }, 350);
  };

  /** What an active overlay shows at the pin right now. */
  const pinValueOf = (id: LayerId, { dem, zones, seenSnow, avalanche, slabs }: PointInspection): PinValue => {
    const { status } = layers[id];
    let isLoading = status === 'idle' || status === 'loading';
    let value: PinValue | null = null;
    switch (id) {
      case 'temp':
      case 'wind':
      case 'precip':
      case 'snow-height':
      case 'snow-quality':
      case 'new-snow-24':
      case 'new-snow-72':
        value = surfacePoint?.read(id, selectedDate, bottomBar.getPosition()) ?? null;
        isLoading ||=
          surfaceInFlight.size > 0 || surfaceRetryTimer !== null || (surfacePoint?.isLoading(id) ?? false);
        break;
      case 'cloud':
        value = shownClouds && cloudPinValue(shownClouds, dem.lng, dem.lat, dem.elevation);
        break;
      case 'sun': {
        const share = sunPoint?.shareAt(selectedDate, bottomBar.getPosition()) ?? null;
        value = share === null ? null : sunPinValue(share);
        isLoading = sunPoint?.isLoading ?? true;
        break;
      }
      case 'satellite-snow':
        value = seenSnow ? seenSnowPinValue(seenSnow) : seenSnow === null ? HIDDEN_FROM_SATELLITE : null;
        break;
      case 'zones':
        value = zones ? zonesPinValue(zones, selectedDate) : null;
        break;
      case 'slope':
        value = slopePinValue(dem.slopeDeg);
        break;
      case 'avalanche-detail':
        value = slabs && !isLoading ? slabsPinValue(slabs) : null;
        isLoading ||= !slabs;
        break;
      case 'avalanche-official':
        value = avalanche && !isLoading ? bulletinPinValue(avalanche) : null;
        break;
    }
    return value ?? missingPinValue(id, isLoading);
  };

  const syncPinValues = () => {
    const inspection = lastInspection;
    if (!inspection || videoExporting) return;
    inspectorCard.setValues(getActiveLayerIds().map((id) => pinValueOf(id, inspection)));
  };

  /** Day of the newest satellite image in the snow map, empty until it is known. */
  let newestSnowImage = '';

  const syncLegends = () => {
    const ranges: LegendRanges = {};
    for (const id of visibleSurfaceLayers()) {
      const range = mapController.getSurfaceRange(id);
      if (range) ranges[id] = range;
    }
    bottomBar.renderLegends(getActiveLayerIds(), ranges, {
      'satellite-snow': newestSnowImage && `Newest image ${formatShortDay(newestSnowImage)}`,
      zones: `Rules on ${formatShortDay(selectedDate)}`,
    });
    syncBulletinNotice();
    syncPinValues();
  };

  /** Says on the map when the bulletins in view are not for the selected day. */
  const syncBulletinNotice = () => {
    const isShown = layers['avalanche-detail'].visible || layers['avalanche-official'].visible;
    const days = isShown ? avalancheService.getOtherDaysInView(mapController.getViewportBbox()) : [];
    bulletinNotice.hidden = days.length === 0;
    bulletinNotice.textContent = `Avalanche bulletin for ${days.map(formatShortDay).join(', ')}`;
  };

  let slabsSnow: { time: string; grid: WorkerSnowGrid | null } = { time: '', grid: null };

  const pushSlabsWorkerState = () => {
    const regions = avalancheService.getSlabsRegionSummaries();
    slabsSnow = { time: getSurfaceTime(), grid: null };
    if (settings.snowlineMask) {
      // Wider than the view, so that small movements need no new one
      const [w, s, e, n] = mapController.getViewportBbox();
      const [dx, dy] = [(e - w) * 0.3, (n - s) * 0.3];
      slabsSnow.grid = surfaceStore.snowGrid([w - dx, s - dy, e + dx, n + dy], slabsSnow.time);
    }
    const snowGrid = slabsSnow.grid;
    const version = terrainProtocol.updateSlabsState(
      regions,
      getCurrentPeriod(),
      settings.snowlineMask,
      snowGrid
    );
    mapController.refreshSlabsSource(version, layers['avalanche-detail'].visible);
  };

  const needsSnowForSlabs = () => layers['avalanche-detail'].visible && settings.snowlineMask;

  /** Snow heights for the snow line of the avalanche layer, when those it has do not cover the view. */
  const syncSlabsSnow = () => {
    if (!needsSnowForSlabs()) return;
    const [w, s, e, n] = mapController.getViewportBbox();
    const [aw, as, ae, an] = ALPS_WEATHER_BBOX;
    const held = slabsSnow.grid?.bbox;
    const isCovered =
      held &&
      held[0] <= Math.max(w, aw) &&
      held[1] <= Math.max(s, as) &&
      held[2] >= Math.min(e, ae) &&
      held[3] >= Math.min(n, an);
    if (!isCovered || slabsSnow.time !== getSurfaceTime()) pushSlabsWorkerState();
  };

  const syncSnowLabels = (time: string) => {
    if (!layers['snow-height'].visible) return;
    mapController.setSnowLabels(surfaceStore.snowLabels(mapController.getViewportBbox(), time));
  };

  /** The hour of the wind arrows while the slider moves, or -1. */
  let arrowHour = -1;
  const syncWindArrows = (time: string) => {
    if (!layers.wind.visible) return;
    mapController.setWindArrows(surfaceStore.windArrows(mapController.getViewportBbox(), time));
  };

  let shownObservedDay = '';
  /** Shows on the time slider which hours were observed and which are forecast. */
  const syncObservedDay = () => {
    const { lng, lat } = mapController.map.getCenter();
    const [source, day] = layers.cloud.visible
      ? ['Satellite', observations.clouds.dayOf(selectedDate)]
      : layers.precip.visible
        ? ['Measured', observations.precip.dayOf(selectedDate, lng, lat)]
        : ['', null];
    const key = JSON.stringify([source, day]);
    if (key === shownObservedDay) return;
    shownObservedDay = key;
    bottomBar.setObservedDay(day, source);
  };

  const renderSurfaceLayers = () => {
    syncObservedDay();
    if (visibleSurfaceLayers().length === 0 || surfaceStore.size === 0) return;
    mapController.setSurfaceTime(selectedDate, bottomBar.getPosition());
    syncWindArrows(getSurfaceTime());
    syncSnowLabels(getSurfaceTime());
    arrowHour = -1;
    syncLegends();
  };

  // While a video renders, the weather grids must not change between its frames
  let videoExporting = false;
  let refreshAfterVideo = false;

  let surfaceRetryTimer: number | null = null;
  const surfaceInFlight = new Set<Promise<unknown>>();

  /** Loads what was measured and seen in the hours that have passed, for the precipitation layer. */
  const ensurePrecipObserved = async (dates: string[]) => {
    const onArrival = () => {
      if (layers.precip.visible && !videoExporting) renderSurfaceLayers();
    };
    const { precip, clouds } = observations;
    const request = Promise.all([
      precip.load(dates, selectedHour, onArrival, mapController.getViewportBbox()),
      clouds.load(dates, selectedHour, onArrival),
    ]);
    surfaceInFlight.add(request);
    await request.finally(() => surfaceInFlight.delete(request));
  };

  /** Loads forecast points for the current view and redraws only if something arrived. */
  const ensureSurfaceLoaded = async (dates = [selectedDate]) => {
    if (videoExporting || (visibleSurfaceLayers().length === 0 && !needsSnowForSlabs())) return;
    if (surfaceRetryTimer !== null) window.clearTimeout(surfaceRetryTimer);
    surfaceRetryTimer = null;

    const setStatus = (status: LayerState['status'], detail?: string) => {
      for (const id of SURFACE_LAYERS) {
        layers[id].status = status;
        layers[id].detail = detail;
      }
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      syncPinValues();
    };
    if (surfaceStore.size === 0) setStatus('loading');
    if (layers.precip.visible) void ensurePrecipObserved(dates);

    const bbox = mapController.getViewportBbox();
    const center = mapController.map.getCenter();
    const zoom = mapController.map.getZoom();
    try {
      const request = surfaceStore.ensureView(bbox, [center.lng, center.lat], zoom, dates, renderSurfaceLayers);
      surfaceInFlight.add(request);
      const res = await request.finally(() => surfaceInFlight.delete(request));
      renderSurfaceLayers();
      syncSlabsSnow();
      const km = surfaceStore.spacingKm(center.lng, center.lat, selectedDate);
      if (res.complete) {
        setStatus('live', `Live · ${km < 10 ? km.toFixed(1) : Math.round(km)} km grid`);
      } else if (res.retryInMs !== null) {
        setStatus(surfaceStore.size > 0 ? 'live' : 'loading', 'Loading detail…');
        surfaceRetryTimer = window.setTimeout(() => void ensureSurfaceLoaded(), res.retryInMs);
      } else {
        setStatus(surfaceStore.size > 0 ? 'cached' : 'error', 'Offline');
      }
    } catch {
      setStatus('error', 'Offline');
    }
  };

  let cloudsReady = false;
  let cloudRetryTimer: number | null = null;
  const cloudsInFlight = new Set<Promise<unknown>>();

  const cloudsAtHour = (base: WeatherGrid | null, hour: number) =>
    cloudStore.getField(base, `${selectedDate}T${String(hour).padStart(2, '0')}:00`);

  let preparedClouds = { base: null as WeatherGrid | null, version: 0, date: '' };
  let stopPreparingClouds = () => {};

  /** Builds the clouds of the whole day ahead of time, because each hour takes a moment. */
  const prepareCloudDay = (base: WeatherGrid | null) => {
    const version = cloudStore.getVersion();
    const { base: b, version: v, date } = preparedClouds;
    if (b === base && v === version && date === selectedDate) return;
    stopPreparingClouds();
    preparedClouds = { base, version, date: selectedDate };
    stopPreparingClouds = runInIdleTime(
      hoursNearestFirst(selectedHour).map((hour) => () => {
        const isCurrent = cloudStore.getVersion() === version && preparedClouds.date === selectedDate;
        if (isCurrent && layers.cloud.visible) cloudsAtHour(base, hour);
        // Showing the clouds again starts over with what is current then
        else preparedClouds.date = '';
      }),
      () => videoExporting || mapController.map.isMoving() || isSliderMoving()
    );
  };

  // Depends on the forecast and the time slider only, so moving the map never changes the clouds
  const renderClouds = () => {
    if (!videoExporting) syncObservedDay();
    const base = weatherService.getBaseGrid();
    if (!cloudsReady || !layers.cloud.visible || videoExporting) return;
    if (!base && !cloudStore.hasFiles(selectedDate)) return;
    const position = bottomBar.getPosition();
    const from = Math.floor(position);
    const clouds = cloudsAtHour(base, from);
    shownClouds =
      position === from ? clouds : mixCloudFields(clouds, cloudsAtHour(base, from + 1), position - from);
    mapController.setCloudField(shownClouds);
    syncPinValues();
    prepareCloudDay(base);
  };

  /** Shows the overlays that follow the time slider between the full hours. */
  const renderMovingLayers = () => {
    if (videoExporting) return;
    const position = bottomBar.getPosition();
    mapController.setOverlaysMoving(!Number.isInteger(position));
    if (visibleSurfaceLayers().length > 0) {
      mapController.setSurfaceTime(selectedDate, position);
      const hour = Math.round(position);
      // Placing the arrows again takes several pictures, so slow devices do it when the slider rests
      if (hour !== arrowHour && timePacer.isSmooth) {
        arrowHour = hour;
        syncWindArrows(`${selectedDate}T${String(hour).padStart(2, '0')}:00`);
      }
      syncPinValues();
    }
    if (layers.sun.visible) {
      mapController.setSunTime(selectedDate, position);
      syncPinValues();
    }
    renderClouds();
  };

  /** Loads the clouds of some days, or finer forecast points around the map centre where there are no files. */
  const ensureCloudsLoaded = async (dates = [selectedDate]) => {
    if (videoExporting || !layers.cloud.visible) return;
    if (cloudRetryTimer !== null) window.clearTimeout(cloudRetryTimer);
    cloudRetryTimer = null;
    const { lng, lat } = mapController.map.getCenter();
    const request = cloudStore.ensureView([lng, lat], mapController.map.getZoom(), dates, selectedHour, () => {
      cloudsReady = true;
      renderClouds();
    });
    cloudsInFlight.add(request);
    const { retryInMs } = await request.finally(() => cloudsInFlight.delete(request));
    if (retryInMs !== null) {
      cloudRetryTimer = window.setTimeout(() => void ensureCloudsLoaded(), retryInMs);
    }
  };

  const renderWeatherLayers = () => {
    mapController.setSunTime(selectedDate, bottomBar.getPosition());
    renderSurfaceLayers();
    renderClouds();
    syncLegends();
  };

  const ensureWeatherLoaded = async (trigger?: WeatherLayerId, forceRefresh = false) => {
    void ensureSurfaceLoaded();
    if (forceRefresh) cloudStore.invalidate();
    void ensureCloudsLoaded();
    if ((trigger === 'cloud' || layers.cloud.visible) && (forceRefresh || layers.cloud.status === 'idle')) {
      layers.cloud.status = 'loading';
    }
    layerCard.sync(season, basemap, layers, settings.snowlineMask);

    try {
      const grid = await weatherService.ensureBaseGrid(forceRefresh);
      const dates = weatherService.getAvailableDates();
      if (dates.length > 0 && !dates.includes(selectedDate)) {
        const tomorrow = getDefaultTomorrowNoon().dateStr;
        selectedDate = dates.includes(tomorrow)
          ? tomorrow
          : dates[Math.min(1, dates.length - 1)];
        if (lastInspection) setPinTime(lastInspection);
        persistUrl();
      }
      bottomBar.setSchedule(dates, selectedDate, selectedHour);

      surfaceStore.setGrid(grid);
      layers.cloud.status = grid.isCached ? 'cached' : 'live';
      layers.cloud.detail = grid.isCached ? 'Cached' : 'Live';
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      renderWeatherLayers();
      syncSlabsSnow();
      void rankTours();
    } catch {
      void rankTours();
      if (layers.cloud.status === 'loading') {
        const hasFiles = cloudStore.hasFiles(selectedDate);
        layers.cloud.status = hasFiles ? 'live' : 'error';
        layers.cloud.detail = hasFiles ? 'Live' : 'Offline';
      }
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      syncPinValues();
    }
  };

  const ensureAvalancheLoaded = async (force = false) => {
    const targetDate = selectedDate;
    const status = layers['avalanche-official'].status;
    if (
      !force &&
      loadedAvalancheDate === targetDate &&
      (status === 'loading' || status === 'live' || status === 'unavailable' || status === 'cached')
    ) {
      return;
    }

    const reqSeq = ++avalancheRequestSeq;
    layers['avalanche-official'].status = 'loading';
    layers['avalanche-detail'].status = 'loading';
    layerCard.sync(season, basemap, layers, settings.snowlineMask);

    try {
      const { geojson, loadedRegions, totalRegions, fromCache } =
        await avalancheService.load(targetDate, force);
      if (reqSeq !== avalancheRequestSeq) return;
      loadedAvalancheDate = targetDate;
      mapController.setAvalancheData(geojson);
      const nextStatus =
        loadedRegions > 0 ? (fromCache ? 'cached' : 'live') : 'unavailable';
      const detail = loadedRegions > 0 ? `${loadedRegions} of ${totalRegions} regions` : 'No bulletin';
      layers['avalanche-official'].status = nextStatus;
      layers['avalanche-official'].detail = detail;
      layers['avalanche-detail'].status = nextStatus;
      layers['avalanche-detail'].detail = loadedRegions > 0 ? 'Live' : 'No bulletin';
      syncBulletinNotice();
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      pushSlabsWorkerState();
      syncLegends();

      if (lastInspection) {
        await refreshInspectionSlabs(lastInspection);
      }
      void rankTours();
    } catch {
      if (reqSeq !== avalancheRequestSeq) return;
      layers['avalanche-official'].status = 'error';
      layers['avalanche-official'].detail = 'Error';
      layers['avalanche-detail'].status = 'error';
      layers['avalanche-detail'].detail = 'Error';
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      syncPinValues();
      void rankTours();
    }
  };

  const refreshInspectionSlabs = async (inspection: PointInspection) => {
    const { dem, weather } = inspection;
    const avy = avalancheService.lookupAtPoint(dem.lng, dem.lat);
    inspection.avalanche = avy;

    if (season === 'winter') {
      const regions = avalancheService.getSlabsRegionSummaries();
      const z = SLOPE_MAX_ZOOM;
      const { x, y } = lngLatToTilePixel(dem.lng, dem.lat, z, 512);
      const demTile = await demCache.getTile(z, x, y).catch(() => null);
      inspection.slabs = evaluateSlabsPoint({
        dem,
        bulletin: avy,
        regions,
        weather: weather && {
          ...weather,
          snowDepthCm:
            surfaceStore.sample('snow-height', dem.lng, dem.lat, slabsSnow.time || getSurfaceTime())?.value ?? weather.snowDepthCm,
        },
        period: getCurrentPeriod(),
        snowlineMaskEnabled: settings.snowlineMask,
        demTile,
      });
    } else {
      inspection.slabs = null;
    }

    if (lastInspection === inspection) syncPinValues();
    if (lastInspection === inspection && mode === 'location' && !settingsOpen) {
      inspectorCard.render(inspection, season);
    }
  };

  /** The forecast at the pin for the selected time. */
  const setPinTime = (inspection: PointInspection) => {
    const { lng, lat, elevation } = inspection.dem;
    inspection.weather = weatherService.pointWeatherAt(lng, lat, selectedDate, selectedHour, elevation);
    inspection.day = weatherService.pointDayAt(lng, lat, selectedDate, elevation);
    setPinStation(inspection);
    inspection.sunMinutes = sunPoint?.minutesOfDay(selectedDate) ?? undefined;
  };

  const loadPinWeather = async (inspection: PointInspection) => {
    try {
      await weatherService.loadPointWeather(inspection.dem.lng, inspection.dem.lat);
    } catch {
      // The card says that there is none
    }
    if (lastInspection !== inspection) return;
    inspection.weatherLoading = false;
    // The time may have changed since the request
    setPinTime(inspection);
    await refreshInspectionSlabs(inspection);
  };

  const places = new PlaceStore();
  const syncZones = () => {
    if (!layers.zones.visible) return;
    mapController.setZones(places.zoneFeatures(selectedDate));
    if (places.hasReserves) return;
    void places
      .loadReserves()
      .then(() => {
        mapController.setZones(places.zoneFeatures(selectedDate));
        if (!lastInspection) return;
        setPinPlaces(lastInspection);
        syncPinValues();
        if (mode === 'location' && !settingsOpen) inspectorCard.render(lastInspection, season);
      })
      .catch((err: unknown) => {
        console.warn('Nature reserves:', err);
        layers.zones.status = 'error';
        layers.zones.detail = 'Reserves not available';
        layerCard.sync(season, basemap, layers, settings.snowlineMask);
      });
  };
  /** Never fails: without the file the layer says so, and the rest of the app works. */
  const loadPlaces = () =>
    places
      .load()
      .then(() => {
        layers.zones.status = 'live';
        mapController.setHuts(places.hutFeatures());
        mapController.setZoneRoutes(places.routeFeatures());
        syncZones();
      })
      .catch((err: unknown) => {
        console.warn('Closed areas and huts:', err);
        layers.zones.status = 'error';
      })
      .then(() => {
        layerCard.sync(season, basemap, layers, settings.snowlineMask);
        syncPinValues();
      });
  let placesReady = Promise.resolve();

  /** Whether the pin has a hut or closed areas to show. */
  const setPinPlaces = (inspection: PointInspection): boolean => {
    if (places.status !== 'ready') return false;
    const { lng, lat } = inspection.dem;
    inspection.zones = places.zonesAt(lng, lat);
    inspection.hut = places.hutNear(lng, lat, inspection.category === 'hut' ? 150 : 30);
    return inspection.zones.length > 0 || inspection.hut !== null;
  };

  /** The measurement of a station at the pin, beside the forecast for the same hour. */
  const setPinStation = (inspection: PointInspection) => {
    const { lng, lat, elevation } = inspection.dem;
    const reading = settings.showStations ? stationStore.near(lng, lat, 60) : null;
    inspection.station = reading && {
      reading,
      forecast: forecastAtReading(reading, weatherService.pointDayAt(lng, lat, '', elevation)),
    };
  };

  /** Shows or hides the weather stations. Without their file the switch only says so. */
  const syncStations = async (isNew = false) => {
    mapController.setStationsVisible(settings.showStations);
    if (settings.showStations) {
      try {
        await (isNew ? stationStore.reload() : stationStore.load());
        mapController.setStations(stationStore.features());
        settingsPanel.showStationsNote('');
      } catch (err) {
        console.warn('Weather stations:', err);
        settingsPanel.showStationsNote(stationStore.stations.length ? '' : 'Not available right now');
      }
    }
    if (!lastInspection) return;
    setPinStation(lastInspection);
    if (mode === 'location' && !settingsOpen) inspectorCard.render(lastInspection, season);
  };

  const inspectPinLocation = async (
    lng: number,
    lat: number,
    placeName?: string,
    category: PinLocation['category'] = 'point'
  ) => {
    layerCard.collapseOnSmallScreen();
    const seq = ++inspectSeq;
    const wasTour = mode === 'tour';
    settingsOpen = false;
    mode = 'location';
    tourBuilder.stop();
    if (wasTour) {
      mapController.setTourWaypoints([]);
    }
    syncTabs();
    settingsPanel.hide();
    tourPanel.hide();
    if (wasTour) {
      persistUrl();
    }

    mapController.setPin(lng, lat);

    if (season === 'winter') {
      void ensureAvalancheLoaded();
    }

    const dem = await demCache
      .samplePoint(lng, lat, SLOPE_MAX_ZOOM)
      .catch(() => ({
        lng,
        lat,
        elevation: 0,
        slopeDeg: 0,
        aspectDeg: 0,
        aspectCardinal: '—',
      }));

    if (seq !== inspectSeq || mode !== 'location' || settingsOpen) return;

    const avy = avalancheService.lookupAtPoint(lng, lat);

    const inspection: PointInspection = {
      dem,
      weather: null,
      avalanche: avy,
      slabs: null,
      weatherLoading: true,
      placeName,
      category,
    };
    void snowMap
      .at(lng, lat)
      .then((seen) => {
        inspection.seenSnow = seen;
      })
      .catch(() => undefined)
      .then(() => {
        if (lastInspection !== inspection) return;
        syncPinValues();
        inspectorCard.render(inspection, season);
      });
    void placesReady.then(() => {
      if (lastInspection === inspection && setPinPlaces(inspection)) inspectorCard.render(inspection, season);
    });
    sunPoint = new SunPointReader(lng, lat, mapController.shadowTerrain, () => {
      if (lastInspection !== inspection) return;
      setPinTime(inspection);
      syncPinValues();
      if (mode === 'location' && !settingsOpen) inspectorCard.render(inspection, season);
    });
    setPinTime(inspection);
    lastInspection = inspection;
    persistUrl();
    surfacePoint = new SurfacePoint(
      lng,
      lat,
      surfaceStore,
      (z, x, y) => demCache.getTile(z, x, y),
      syncPinValues
    );
    syncPinValues();
    inspectorCard.setExpanded(false);
    inspectorCard.render(inspection, season);

    void refreshInspectionSlabs(inspection);

    await loadPinWeather(inspection);
  };

  const clearPin = () => {
    inspectSeq++;
    lastInspection = null;
    surfacePoint = null;
    sunPoint = null;
    mapController.setPin(null, null);
    inspectorCard.reset();
    persistUrl();
  };

  const rankingKey = () => `${selectedDate}/${season}`;
  let rankingRun: AbortController | null = null;
  /** What the last run was for. */
  let rankingFor = '';
  /** Ends when no run loads anything any more. */
  let rankingDone: Promise<unknown> = Promise.resolve();
  let rankingPaused = false;

  /** Rates all saved tours for the selected day. Results that are still valid come from memory. */
  const rankTours = async () => {
    if ((mode !== 'list' && !shownHut) || videoExporting || rankingPaused) return;
    rankingRun?.abort();
    void drivesReady().then(renderTourList);
    if (!listState.withWeather) return renderTourList();
    const run = (rankingRun = new AbortController());
    const key = (rankingFor = rankingKey());
    const date = selectedDate;
    const only = shownHut && [shownHut.id, ...shownHut.added];
    const tours = only ? hutEntries().flatMap(({ tour, route }) => (only.includes(tour.id) && route) || []) : toursToRank();
    renderTourList();
    // Rated once the bulletins of that day are there. Their loading calls this again.
    const bulletins = layers['avalanche-official'];
    const needsBulletin = season === 'winter' || tours.some((t) => isSkiTour(t, season));
    if (needsBulletin && bulletins.status !== 'error') {
      if (bulletins.status !== 'loading' && loadedAvalancheDate !== selectedDate) void ensureAvalancheLoaded();
      if (bulletins.status === 'loading') return;
    }
    await drivesReady();
    if (run.signal.aborted) return;
    renderTourList();
    const show = (tours: RankedTour[]) => {
      if (run.signal.aborted) return;
      // One hut alone leaves the ratings of the others in place
      const others = only && ranking.key === key ? ranking.tours.filter((r) => !only.includes(r.tour.id)) : [];
      ranking = { key, tours: [...others, ...tours] };
      renderTourList();
    };
    const inputs = tours.map((tour) => ({ tour, driveMinutes: driveToTour(tour) }));
    const forecast = forecastFiles.getCreatedAt();
    const ranked = tourRanker.rank(inputs, date, season, run.signal, (tours) => {
      // An older order is better than one that jumps
      if (ranking.key !== key) show(tours);
    });
    rankingDone = Promise.allSettled([rankingDone, ranked]);
    try {
      show(await ranked);
      // The look after a newer forecast may have ended only now
      await forecastFiles.refresh();
      if (!run.signal.aborted && forecastFiles.getCreatedAt() !== forecast) void rankTours();
    } catch (err) {
      if (!run.signal.aborted) console.warn('[tours] ranking failed:', err);
    }
  };

  const driveToTour = ({ waypoints: [start] }: SavedTour) => (start ? driveMinutes(start.lng, start.lat) : null);

  /** For the list that everybody sees, so that it does not tell where somebody lives. */
  const driveFromMunich = (tour: SavedTour) => {
    if (isHomeMunich()) return driveToTour(tour);
    const [start] = tour.waypoints;
    return munichDrives?.ready ? munichDrives.minutes(start.lng, start.lat) : null;
  };

  const listEntries = (): BookEntry[] => tourBook.entries(savedTours, driveFromMunich);
  /** The hut shown over the map. `own` is for one that is not in the list, `added` are similar ones added from it. */
  let shownHut: { id: string; own: BookEntry | null; added: string[]; isLoading: boolean } | null = null;
  const hutEntries = (): BookEntry[] => [...listEntries(), ...(shownHut?.own ? [shownHut.own] : [])];
  /** Entries that stand for a hut and not for a tour that only leads past or to one. */
  const listedHuts = (): BookEntry[] =>
    listEntries().filter(({ tour, route }) => {
      if (!tour.hut) return false;
      const isOwnTour = savedTours.some((t) => t.id === tour.id);
      return !isOwnTour || route?.route?.goal.name === tour.name;
    });
  const findTour = (id: string | null | undefined): SavedTour | undefined =>
    savedTours.find((t) => t.id === id) ?? listEntries().find((e) => e.tour.id === id)?.route ?? undefined;

  /** What does not depend on the weather, kept for as long as nothing behind it changes. */
  const tourFacts = new WeakMap<SavedTour, { key: string; climbM: number; distanceKm: number; durationMin: number }>();
  const factsOf = (tour: SavedTour) => {
    const key = `${season}/${Object.values(settings.pace).join()}`;
    const known = tourFacts.get(tour);
    if (known?.key === key) return known;
    const stats = computeTourStats(tour.waypoints, [], { route: tour.route, isSki: isSkiTour(tour, season) });
    const distanceKm = oneWayKm(stats.totalDistanceKm, isOutAndBack(tour.waypoints, tour.route));
    const facts = { key, climbM: stats.totalAscentM, distanceKm, durationMin: stats.estimatedMinutes };
    tourFacts.set(tour, facts);
    return facts;
  };

  const formatDayTime = (hour: number) => {
    const minutes = Math.round(hour * 12) * 5;
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  };
  const TOUR_GROUPS: TourGroup[] = ['Rated', 'No bulletin', 'Too long today', 'No forecast'];

  const listItems = (entries = listEntries()): TourListItem[] => {
    const rated = new Map((ranking.key === rankingKey() ? ranking.tours : []).map((r) => [r.tour.id, r.evaluation]));
    const isMunich = isHomeMunich();
    return entries.map(({ tour, route, isPending }) => {
      const { hut, goal } = tour;
      const facts = route && factsOf(route);
      const evaluation = route && rated.get(route.id);
      const drive = isMunich && hut?.driveH ? hut.driveH * 60 : route ? driveToTour(route) : driveMinutes(goal.lng, goal.lat);
      const group = evaluation?.group ?? 'Rated';
      const { window: hours, chips = [] } = evaluation ?? {};
      return {
        tour,
        weather: evaluation && group !== 'No forecast' ? evaluation.score : null,
        weatherGroup: TOUR_GROUPS.indexOf(group),
        weatherReason: [
          ...new Set([
            group !== 'Rated' && group,
            hours && `${formatDayTime(hours.startHour)}–${formatDayTime(hours.endHour)}`,
            ...chips.map((c) => c.text),
          ]),
        ]
          .filter(Boolean)
          .join(' · '),
        isRating: (route !== null && !evaluation) || (shownHut?.isLoading === true && shownHut.id === tour.id),
        driveMinutes: drive,
        climbM: hut?.climbM ?? facts?.climbM ?? null,
        distanceKm: hut?.distanceKm ?? facts?.distanceKm ?? null,
        durationMin: evaluation?.durationMin || facts?.durationMin || null,
        isPending,
      };
    });
  };

  /** Those that are shown first, so that the cards on the screen do not wait for hidden ones. */
  const toursToRank = (): SavedTour[] => {
    const shown = new Set(visibleTours(listItems(), listState).map((i) => i.tour.id));
    const routes = listEntries().flatMap(({ route }) => route ?? []);
    return [...routes.filter((t) => shown.has(t.id)), ...routes.filter((t) => !shown.has(t.id))];
  };

  const renderTourList = () => {
    if ((mode !== 'list' && !shownHut) || settingsOpen) return;
    const { label, canPrev, canNext } = bottomBar.day;
    const view: TourListView = {
      items: listItems(hutEntries()),
      state: listState,
      dateLabel: label,
      canPrev,
      canNext,
      homeName: settings.home.name,
      notice: listNotice,
    };
    if (shownHut) tourListPanel.renderHut(view, shownHut.id);
    else tourListPanel.render(view);
  };

  const isListId = (id: string) => listEntries().some((e) => e.tour.id === id);
  /** A hut that is not in the list as an entry of it. Without the trails of that area it has no line. */
  const entryOfHut = async (hut: PlainHut): Promise<CatalogTour> => {
    const goal: TourGoal = { name: hut.name, kind: 'hut', lng: hut.lng, lat: hut.lat, elevationM: hut.ele };
    const fromMunich = await summerDrives(DEFAULT_SETTINGS.home);
    const plans = await trailNetwork.routesTo(goal, { season: 'summer', driveMinutes: fromMunich }).catch(() => []);
    return tourOfHut(hut, planFor(hut, plans), hut.start ? fromMunich(...hut.start) : null, isListId);
  };

  const metersTo = (a: { lng: number; lat: number }, b: { lng: number; lat: number }) =>
    haversineMeters(a.lat, a.lng, b.lat, b.lng);

  /** Opens the view that the tour list has of a hut, if there is a hut at the place. */
  const openHutAt = async (place: { lng: number; lat: number; name?: string; isHut: boolean }) => {
    const seq = inspectSeq;
    await placesReady;
    const mapped = places.hutNear(place.lng, place.lat, place.isHut ? 150 : 30);
    if (!mapped && !place.isHut) return;
    const spot = mapped ?? place;
    const isShelter = mapped?.kind === 'shelter';
    const nearest = (withinM: number) =>
      listedHuts()
        .map((entry) => ({ entry, m: metersTo(entry.tour.goal, spot) }))
        .filter(({ m }) => m <= withinM)
        .sort((a, b) => a.m - b.m)[0]?.entry;
    let listed = nearest(60);
    let hut: PlainHut | null = null;
    if (!listed) {
      if (isShelter) return;
      const rated = await loadHutViews().catch(() => []);
      hut = hutViewAt(rated, spot);
      // Two sources can place the same hut 300 m apart, and two huts can be that close
      const near = nearest(300);
      if (near && (!hut || hutViewAt(rated, near.tour.goal) === hut)) listed = near;
    }
    if (seq !== inspectSeq || mode !== 'location' || settingsOpen) return;
    listNotice = '';
    if (listed) {
      shownHut = { id: listed.tour.id, own: null, added: [], isLoading: false };
      renderTourList();
      return void rankTours();
    }
    if (!hut) {
      const name = mapped?.name ?? place.name;
      if (!name) return;
      const ele = mapped?.ele ?? Math.round((await elevationAt(spot.lng, spot.lat)) ?? 0);
      if (seq !== inspectSeq || mode !== 'location' || settingsOpen) return;
      hut = { name, lng: spot.lng, lat: spot.lat, ele, website: mapped?.website };
    }
    const own: BookEntry = { tour: tourOfHut(hut, null, null, isListId), route: null, isPending: false };
    const shown = (shownHut = { id: own.tour.id, own, added: [], isLoading: true });
    renderTourList();
    const tour = { ...(await entryOfHut(hut).catch(() => own.tour)), id: own.tour.id };
    if (shownHut !== shown) return;
    shownHut = { ...shown, own: { ...own, tour, route: toRoute(tour) }, isLoading: false };
    renderTourList();
    void rankTours();
  };

  /** Marks the open tool and shows the list only in its mode. */
  const syncTabs = () => {
    topBar.syncMode(mode, settingsOpen);
    if (mode === 'list' && !settingsOpen) renderTourList();
    else tourListPanel.hide();
  };

  const enterList = (tourId?: string) => {
    inspectSeq++;
    mode = 'list';
    settingsOpen = false;
    listNotice = '';
    tourBuilder.stop();
    settingsPanel.hide();
    inspectorCard.hide();
    tourPanel.hide();
    mapController.setTourWaypoints([]);
    if (!weatherService.getActiveGrid()) void ensureWeatherLoaded();
    syncTabs();
    if (tourId) tourListPanel.open(tourId);
    void rankTours();
    persistUrl();
  };

  const renderTourPanel = () => {
    if (mode !== 'tour' || settingsOpen) return;
    const tour = findTour(selectedTourId);
    tourPanel.render({
      season,
      navigation: navigation && {
        ...navigation,
        status: navigation.route.status(),
        hasWayBack: navigation.route.hasWayBack,
      },
      entry: tour
        ? {
            tour,
            driveMinutes: driveToTour(tour),
            canSave: listEntries().some((e) => e.tour.id === tour.id && e.isPending),
            canDelete: savedTours.includes(tour),
          }
        : null,
      selectedProfile: selectedTourProfile,
      builder: tourBuilder,
      offlinePacks,
      offlineProgress,
      offlineStatus: tourOfflineStatusMsg,
      notice: tourNotice,
    });
  };

  let fittedOptions: unknown = null;
  /** Draws the tour that is being added. */
  const showBuiltTour = () => {
    const { mode: adding, goal, options, taps, waypoints, otherLines } = tourBuilder;
    mapEl.classList.toggle('cursor-plan', adding !== 'off');
    if (adding === 'off') {
      const tour = mode === 'tour' ? findTour(selectedTourId) : undefined;
      showTourLine(tour);
      return;
    }
    const marks = adding === 'tap' ? taps : options.length > 0 ? tourEnds(waypoints) : goal ? [goal] : [];
    mapController.setTourWaypoints(waypoints, marks, otherLines);
    if (options.length > 0 && options !== fittedOptions) {
      mapController.fitTour([...waypoints, ...otherLines.flat().map(([lng, lat]) => ({ lng, lat }))]);
    }
    fittedOptions = options;
  };

  const tourEnds = (waypoints: TourWaypoint[]) => [waypoints[0], waypoints[waypoints.length - 1]];

  const showTourLine = (tour?: SavedTour) => {
    if (!tour) mapController.setTourWaypoints([]);
    // Lines along trails have too many points to mark each of them
    else mapController.setTourWaypoints(tour.waypoints, tour.waypoints.length > 10 || tour.route ? tourEnds(tour.waypoints) : tour.waypoints);
  };

  /** The tour that is being walked. */
  let navigation: {
    tourId: string;
    route: RouteNavigator;
    altitudeM: number | null;
    message: string;
    isFollowing: boolean;
    /** Whether the marker was on the map before. */
    hadLocation: boolean;
  } | null = null;

  /** Asks for the position right away, because browsers tie the question to the tap. */
  const startNavigation = (tour: SavedTour, furthestM = 0, walk?: WalkLog) => {
    const isSki = isSkiTour(tour, season);
    const route = new RouteNavigator(tour.waypoints, isOutAndBack(tour.waypoints, tour.route), isSki, furthestM, walk);
    const mine = (navigation = {
      tourId: tour.id,
      route,
      altitudeM: null,
      message: '',
      isFollowing: true,
      hadLocation: settings.showLocation,
    });
    saveNavigation({ tourId: tour.id, furthestM, walk: route.walk });
    userLocation.locate().catch((err: unknown) => {
      if (navigation !== mine) return;
      mine.message = err instanceof Error ? err.message : 'Location unavailable';
      renderTourPanel();
    });
    renderTourPanel();
  };

  const stopNavigation = () => {
    if (!navigation) return;
    if (!navigation.hadLocation) userLocation.switchOff();
    navigation = null;
    saveNavigation(null);
  };

  const navigateTo = (pos: GpsPosition) => {
    const nav = navigation;
    if (!nav) return;
    const { route } = nav;
    const { furthestM, walk: { from } } = route;
    route.update(pos);
    if (route.furthestM !== furthestM || route.walk.from !== from) {
      saveNavigation({ tourId: nav.tourId, furthestM: route.furthestM, walk: route.walk });
    }
    if (nav.isFollowing && mode === 'tour') {
      mapController.showPosition(pos.lng, pos.lat);
    }
    renderTourPanel();
    // The ground is more exact than the altitude of the satellites, and known in downloaded areas
    void elevationAt(pos.lng, pos.lat).then((elevation) => {
      if (navigation !== nav) return;
      nav.altitudeM = elevation ?? pos.altitudeM ?? null;
      renderTourPanel();
    });
  };

  const selectTour = async (tour: SavedTour) => {
    if (navigation && navigation.tourId !== tour.id) stopNavigation();
    const tSeq = ++tourSelectSeq;
    selectedTourId = tour.id;
    selectedTourProfile = [];
    tourOfflineStatusMsg = '';
    tourNotice = '';
    showTourLine(tour);
    mapController.fitTour(tour.waypoints);
    renderTourPanel();
    const profile = await demCache.sampleRouteProfile(tour.waypoints, 80).catch(() => []);
    if (tSeq !== tourSelectSeq || selectedTourId !== tour.id) return;
    selectedTourProfile = profile;
    renderTourPanel();
  };

  const enterTourMode = () => {
    inspectSeq++;
    mode = 'tour';
    settingsOpen = false;
    syncTabs();
    settingsPanel.hide();
    inspectorCard.hide();
    if (!weatherService.getActiveGrid()) void ensureWeatherLoaded();
    showBuiltTour();
    renderTourPanel();
    void drivesReady().then(renderTourPanel);
    persistUrl();
  };

  const addTour = (tour: SavedTour) => {
    savedTours = upsertTour(tour, savedTours);
    void selectTour(tour);
    if (!saveTours(savedTours)) tourOfflineStatusMsg = 'Storage is full. This tour is lost after a reload.';
    renderTourPanel();
  };

  const renderSettingsPanel = async () => {
    const stats = await getOfflineStorageStats();
    offlinePacks = stats.packs;
    if (!settingsOpen) return;
    settingsPanel.render(season, settings, {
      ...stats,
      statusMsg: settingsOfflineStatusMsg,
      platformLabel,
      online: isDeviceOnline(),
      progress: offlineProgress,
    });
  };

  const runPackDownload = async (opts: {
    id: string;
    name: string;
    kind: 'tour' | 'area';
    tourId?: string;
    bbox: [number, number, number, number];
    includeBothBasemaps?: boolean;
  }) => {
    const isTour = opts.kind === 'tour';
    const showPanel = async () => {
      if (settingsOpen) await renderSettingsPanel();
      else if (mode === 'tour') renderTourPanel();
    };
    const setStatusMsg = (msg: string) => {
      if (isTour) tourOfflineStatusMsg = msg;
      else settingsOfflineStatusMsg = msg;
    };
    if (offlineProgress) {
      setStatusMsg('Another map is still downloading.');
      await showPanel();
      return;
    }
    const report = (p: OfflineDownloadProgress) => {
      const isNew = offlineProgress === null;
      offlineProgress = p;
      showProgress(sideDrawerMount, p);
      if (isNew) void showPanel();
    };

    try {
      const res = await downloadOfflinePack({
        id: opts.id,
        name: opts.name,
        kind: opts.kind,
        tourId: opts.tourId,
        bbox: opts.bbox,
        basemap,
        season,
        includeBothBasemaps: opts.includeBothBasemaps,
        onProgress: report,
        prefetchWeather: async () => {
          const [grid, surface] = await Promise.all([
            weatherService.prefetchAreaWeather(opts.bbox, opts.id),
            surfaceStore.prefetchPack(opts.bbox, opts.id).catch(() => false),
          ]);
          // Last, so that it takes no requests from the others. Without it, coarser clouds are shown.
          const clouds = await cloudStore.prefetchPack(opts.bbox, opts.id).catch(() => false);
          return grid && surface && clouds;
        },
        prefetchAvalanche: async () => {
          const avy = await avalancheService.load(selectedDate, true);
          return avy.loadedRegions > 0 && !avy.fromCache;
        },
      });
      const missing = [
        res.failed > 0 ? `${res.failed} of ${res.total} map tiles` : '',
        res.pack.hasWeather ? '' : 'part of the weather',
        res.pack.hasAvalanche || season !== 'winter' ? '' : 'avalanche bulletins',
      ].filter(Boolean);
      setStatusMsg(
        [
          `Saved · ${(res.bytesDownloaded / (1024 * 1024)).toFixed(1)} MB.`,
          missing.length > 0 ? `Missing: ${missing.join(', ')}. Update to try again.` : '',
          res.isDetailed ? '' : 'Large area, saved in less detail. Zoom in to save a smaller one in full detail.',
        ]
          .filter(Boolean)
          .join(' ')
      );
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Download failed. Please try again.');
    } finally {
      offlineProgress = null;
      await refreshOfflinePacks();
      await showPanel();
    }
  };

  const hideLayers = (ids: LayerId[]) => {
    for (const id of ids) {
      layers[id].visible = false;
      mapController.setLayerVisibility(id, false, settings.windArrows);
    }
  };

  const applySeason = (nextSeason: SeasonMode, persistManual = false) => {
    season = nextSeason;
    if (persistManual) {
      settings.seasonOverride = nextSeason;
      saveSettings(settings);
    }

    mapController.setSeason(season);

    if (season === 'summer') {
      hideLayers(WINTER_ONLY_LAYERS);
    } else {
      void ensureAvalancheLoaded();
    }

    layerCard.sync(season, basemap, layers, settings.snowlineMask);
    syncLegends();
    persistUrl();

    if (lastInspection) {
      void refreshInspectionSlabs(lastInspection);
    }
    // Routes for the other season take other ways
    tourBuilder.stop();
    void rankTours();
    if (settingsOpen) void renderSettingsPanel();
  };

  const handleScheduleChange = () => {
    cancelScheduleRefresh?.();
    cancelScheduleRefresh = null;
    syncZones();
    if (anyWeatherVisible()) {
      renderWeatherLayers();
      // Each day has its own files
      void ensureSurfaceLoaded();
      void ensureCloudsLoaded();
    } else {
      syncLegends();
    }
    if (layers['avalanche-detail'].visible) {
      pushSlabsWorkerState();
    }
    if (lastInspection) {
      setPinTime(lastInspection);
      void refreshInspectionSlabs(lastInspection);
    }
    if (rankingFor !== rankingKey()) void rankTours();
    persistUrl();
  };

  /** The date and time bar shows a change at once, the map follows when the slider rests. */
  const refreshScheduleSoon = () => {
    cancelScheduleRefresh?.();
    cancelScheduleRefresh = whenSlidersRest(handleScheduleChange, 75);
  };

  // Initialize MapController
  const mapController = new MapController(
    mapEl,
    terrainProtocol,
    {
      store: surfaceStore,
      loadDem: (z, x, y) => demCache.getTile(z, x, y),
      turn: whenPageIsFree,
    },
    {
      lng: urlState.lng ?? DEFAULT_VIEW.lng,
      lat: urlState.lat ?? DEFAULT_VIEW.lat,
      zoom: urlState.zoom ?? DEFAULT_VIEW.zoom,
      pitch: urlState.pitch ?? DEFAULT_VIEW.pitch,
      bearing: urlState.bearing ?? DEFAULT_VIEW.bearing,
      is3D: settings.is3D,
      basemap,
      season,
      hillshade: settings.hillshade,
    },
    {
      onMapClick: (lng, lat, place) => {
        if (document.body.classList.contains('video-mode')) return;
        if (mode === 'tour' && tourBuilder.mode !== 'off') {
          void tourBuilder.tapMap(lng, lat);
        } else {
          void inspectPinLocation(lng, lat, place?.name, place?.kind);
          void openHutAt({ lng, lat, name: place?.name, isHut: place?.kind === 'hut' });
        }
      },
      onViewChange: () => {
        persistUrl();
      },
      onViewportSettle: () => {
        void ensureSurfaceLoaded();
        void ensureCloudsLoaded();
      },
      onIdle: () => {
        if (visibleSurfaceLayers().length > 0) syncLegends();
      },
    }
  );

  // Initialize UI Components
  const topBar = new TopBar(topMount, {
    onSelectMode: (nextMode) => {
      layerCard.collapseOnSmallScreen();
      mode = nextMode;
      settingsOpen = false;
      settingsPanel.hide();

      if (mode === 'tour') {
        enterTourMode();
      } else {
        syncTabs();
        tourBuilder.stop();
        mapController.setTourWaypoints([]);
        tourPanel.hide();
        if (lastInspection) inspectorCard.render(lastInspection, season);
      }
      persistUrl();
    },
    onToggleSettings: () => {
      layerCard.collapseOnSmallScreen();
      settingsOpen = !settingsOpen;
      syncTabs();
      if (settingsOpen) {
        inspectSeq++;
        inspectorCard.hide();
        tourPanel.hide();
        void renderSettingsPanel();
      } else {
        settingsPanel.hide();
        if (mode === 'tour') renderTourPanel();
        else if (lastInspection) inspectorCard.render(lastInspection, season);
      }
    },
    onToggleVideo: () => videoPanel.toggle(),
    onSelectSuggestion: (s) => {
      if (s.kind === 'tour' && s.tourId) {
        const tour = findTour(s.tourId);
        if (tour) {
          tourBuilder.stop();
          enterTourMode();
          void selectTour(tour);
        }
      } else if (s.lat !== undefined && s.lng !== undefined) {
        mode = 'location';
        settingsOpen = false;
        syncTabs();
        settingsPanel.hide();
        tourPanel.hide();
        tourBuilder.stop();
        mapController.setTourWaypoints([]);
        mapController.flyTo(s.lng, s.lat, s.kind === 'city' ? 11.4 : 12.8);
        void inspectPinLocation(
          s.lng,
          s.lat,
          s.name,
          s.kind === 'peak' || s.kind === 'hut' || s.kind === 'city' ? s.kind : 'point'
        );
        if (s.kind === 'hut') void openHutAt({ lng: s.lng, lat: s.lat, name: s.name, isHut: true });
      }
    },
    getTours: () => {
      const huts = new Set(listedHuts().map((e) => e.tour.id));
      return listEntries().flatMap(({ tour, route }) => (route && !huts.has(tour.id) ? route : []));
    },
    getHuts: () => listedHuts().map(({ tour }) => ({ name: tour.name, ...tour.goal })),
    getFavorites: () => favorites,
    onLocate: async () => {
      const pos = await userLocation.locate();
      mapController.flyTo(pos.lng, pos.lat, Math.max(13, mapController.map.getZoom()));
    },
    onSelectFavorite: (fav) => {
      mapController.flyTo(fav.lng, fav.lat, fav.zoom);
      void inspectPinLocation(
        fav.lng,
        fav.lat,
        fav.name,
        fav.category === 'peak' || fav.category === 'hut' || fav.category === 'city'
          ? fav.category
          : 'point'
      );
      if (fav.category === 'hut') void openHutAt({ lng: fav.lng, lat: fav.lat, name: fav.name, isHut: true });
    },
  });

  mapController.centerAboveTimeBar();
  // Out of the map's own corner, so that on phones it stays above the legend and the panels
  document.getElementById('map-scale-mount')!.append(mapEl.querySelector('.maplibregl-ctrl-scale')!);
  const syncScale = () => mapEl.parentElement!.classList.toggle('show-scale', settings.distanceScale);
  syncScale();
  const applyOverlayOpacity = () => {
    for (const id of Object.keys(layers) as LayerId[]) mapController.setLayerOpacity(id, overlayOpacity);
  };
  const opacityPacer = new ResultPacer(applyOverlayOpacity);
  const timePacer = new ResultPacer(renderMovingLayers);
  const syncContinuous = () => {
    bottomBar.setContinuous(layers.sun.visible || layers.cloud.visible || visibleSurfaceLayers().length > 0);
    syncObservedDay();
  };

  const layerCard = new LayerCard(layerCardMount, settings.distanceScale, overlayOpacity, settings.showNewSnow, {
    onToggleLocation: (visible) => {
      if (visible) void userLocation.locate().catch(() => undefined);
      else userLocation.switchOff();
    },
    onResetNorth: () => mapController.map.easeTo({ bearing: 0 }),
    onToggleScale: (visible) => {
      settings.distanceScale = visible;
      saveSettings(settings);
      syncScale();
    },
    onChangeBasemap: (id) => {
      basemap = id;
      mapController.setBasemap(id);
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      persistUrl();
    },
    onToggleLayer: (id, visible) => {
      if (visible) hideLayers((Object.keys(layers) as LayerId[]).filter((other) => other !== id));
      layers[id].visible = visible;
      mapController.setLayerVisibility(id, visible, settings.windArrows);
      syncContinuous();
      layerCard.sync(season, basemap, layers, settings.snowlineMask);

      if (visible && id === 'zones') {
        if (places.status === 'failed') {
          layers.zones.status = 'loading';
          placesReady = loadPlaces();
          layerCard.sync(season, basemap, layers, settings.snowlineMask);
        }
        syncZones();
      }
      if (visible && id === 'sun') mapController.setSunTime(selectedDate, bottomBar.getPosition());
      if (visible && isSurfaceLayer(id)) {
        renderSurfaceLayers();
        // The base grid also supplies the dates of the time bar
        if (weatherService.getActiveGrid()) void ensureSurfaceLoaded();
        else void ensureWeatherLoaded(id);
      } else if (visible && isWeatherLayer(id)) {
        if (weatherService.getActiveGrid()) {
          layers[id].status = weatherService.getActiveGrid()?.isCached ? 'cached' : 'live';
          layerCard.sync(season, basemap, layers, settings.snowlineMask);
          renderWeatherLayers();
          void ensureCloudsLoaded();
        } else {
          void ensureWeatherLoaded(id);
        }
      }
      if (visible && (id === 'avalanche-official' || id === 'avalanche-detail')) {
        if (
          loadedAvalancheDate !== selectedDate ||
          layers['avalanche-official'].status === 'idle' ||
          layers['avalanche-official'].status === 'error'
        ) {
          void ensureAvalancheLoaded();
        } else if (id === 'avalanche-detail') {
          pushSlabsWorkerState();
        }
        if (needsSnowForSlabs()) void ensureSurfaceLoaded();
        if (id === 'avalanche-detail' && !weatherService.getActiveGrid()) {
          void ensureWeatherLoaded();
        }
      }
      syncLegends();
      persistUrl();
    },
    onChangeOpacity: (opacity) => {
      overlayOpacity = opacity;
      opacityPacer.request();
    },
    onToggleSnowlineMask: (enabled) => {
      settings.snowlineMask = enabled;
      saveSettings(settings);
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      pushSlabsWorkerState();
      if (lastInspection) void refreshInspectionSlabs(lastInspection);
      if (settingsOpen) void renderSettingsPanel();
    },
  });

  const bottomBar = new BottomBar(bottomMount, legendMount, {
    onDateChange: (dateStr) => {
      selectedDate = dateStr;
      syncObservedDay();
      refreshScheduleSoon();
      if (season === 'winter') {
        void ensureAvalancheLoaded(true);
      }
    },
    onHourChange: (hour) => {
      selectedHour = hour;
      refreshScheduleSoon();
    },
    onPositionChange: () => timePacer.request(),
  });

  const inspectorCard = new InspectorCard(sideDrawerMount, {
    onClose: () => clearPin(),
    onAddFavorite: (inspection) => {
      const name =
        inspection.placeName ??
        `Spot ${inspection.dem.lat.toFixed(2)}°N ${inspection.dem.lng.toFixed(2)}°E`;
      favorites = addFavorite(
        {
          id: `fav-${Date.now()}`,
          name,
          lat: inspection.dem.lat,
          lng: inspection.dem.lng,
          zoom: Math.max(11.5, Math.round(mapController.map.getZoom() * 10) / 10),
          elevationM: Math.round(inspection.dem.elevation),
          category: inspection.category === 'point' ? 'region' : inspection.category,
        },
        favorites
      );
      inspectorCard.render(inspection, season);
    },
    isFavorited: (lng, lat) => isFavorite(lat, lng, favorites),
    onPlanTour: ({ dem, placeName, category }) => {
      const elevationM = Math.round(dem.elevation);
      const kind = category === 'peak' || category === 'hut' ? category : 'point';
      const goal: TourGoal = { name: placeName ?? `Point ${elevationM} m`, kind, lng: dem.lng, lat: dem.lat, elevationM };
      clearPin();
      enterTourMode();
      void tourBuilder.setGoalNear(goal);
    },
    onPickHour: (hour) => bottomBar.goToHour(hour),
    onOpenHut: ({ lng, lat, name }) => void openHutAt({ lng, lat, name, isHut: true }),
    onShare: ({ placeName }) => shareLink(placeName ?? 'Mountaineering', `https://${APP_ADDRESS}/${buildHash(getLinkState())}`),
  });

  const tourPanel = new TourPanel(sideDrawerMount, {
    onClose: () => {
      mode = 'location';
      tourBuilder.stop();
      mapController.setTourWaypoints([]);
      syncTabs();
      tourPanel.hide();
      persistUrl();
    },
    onOpenList: (tourId) => enterList(tourId),
    onDeleteTour: (tourId) => {
      savedTours = deleteTour(tourId, savedTours);
      tourBook.remove(tourId);
      if (navigation?.tourId === tourId) stopNavigation();
      if (selectedTourId === tourId) {
        selectedTourId = null;
        selectedTourProfile = [];
        mapController.setTourWaypoints([]);
      }
      renderTourPanel();
    },
    onImportGpxFile: async (xml, filename) => {
      const { points, leftOut } = parseGpxTrack(xml);
      if (points.length < 2) {
        tourNotice = `${filename} has no track.`;
        renderTourPanel();
        return;
      }
      const waypoints = await Promise.all(
        thinTrack(points).map(async (p, i) => ({
          id: String(i),
          lng: p.lng,
          lat: p.lat,
          elevation: p.elevation ?? (await elevationAt(p.lng, p.lat)) ?? 0,
          slopeDeg: 0,
        }))
      );
      addTour({
        id: `tour-${Date.now()}`,
        name: filename.replace(/\.gpx$/i, '').slice(0, 60) || 'Imported tour',
        attributes: [season === 'winter' ? 'ski' : 'hike'],
        waypoints,
        createdAt: Date.now(),
      });
      if (leftOut > 0) {
        tourNotice = `Only the longest track was added, ${leftOut} more in ${filename}.`;
        renderTourPanel();
      }
    },
    onExportTourGpx: (tour) => {
      const xml = tour.gpxXml ?? exportTourToGpx(tour.waypoints, tour.name);
      const filename = `${tour.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.gpx`;
      void exportGpxFile(filename, xml);
    },
    onDownloadTourOffline: async (tour) => {
      const lngs = tour.waypoints.map((w) => w.lng);
      const lats = tour.waypoints.map((w) => w.lat);
      if (lngs.length === 0 || lats.length === 0) return;
      const pad = 0.025;
      const bbox: [number, number, number, number] = [
        Math.min(...lngs) - pad,
        Math.min(...lats) - pad,
        Math.max(...lngs) + pad,
        Math.max(...lats) + pad,
      ];
      await runPackDownload({
        id: `tour-${tour.id}`,
        name: tour.name,
        kind: 'tour',
        tourId: tour.id,
        bbox,
        includeBothBasemaps: true,
      });
    },
    onDeleteTourOffline: async (packId) => {
      await deleteOfflinePack(packId);
      await refreshOfflinePacks();
      tourOfflineStatusMsg = 'Offline map removed.';
      renderTourPanel();
    },
    onStartNavigation: (tour) => startNavigation(tour),
    onStopNavigation: () => {
      stopNavigation();
      renderTourPanel();
    },
    onSetWayBack: (isWayBack) => {
      if (!navigation) return;
      navigation.route.setWayBack(isWayBack);
      const { furthestM, walk } = navigation.route;
      saveNavigation({ tourId: navigation.tourId, furthestM, walk });
      renderTourPanel();
    },
    onCenterPosition: () => {
      if (!navigation || !lastPosition) return;
      navigation.isFollowing = true;
      mapController.showPosition(lastPosition.lng, lastPosition.lat);
      renderTourPanel();
    },
    onAddMyLocation: async () => {
      const { lng, lat } = await userLocation.locate();
      if (tourBuilder.mode === 'tap') void tourBuilder.addPoint({ lng, lat, name: 'My location' });
    },
    onStartAdding: (adding) => tourBuilder.start(adding),
    onSearchGoal: (query) => {
      const { lng, lat } = mapController.map.getCenter();
      return searchGoals(query, { lng, lat });
    },
    onPickGoal: (goal) => {
      if (tourBuilder.mode === 'tap') {
        // Between far points the whole route is what matters
        if (tourBuilder.taps.length === 0) mapController.flyTo(goal.lng, goal.lat, 12);
        void tourBuilder.addPoint({ lng: goal.lng, lat: goal.lat, name: goal.name }).then(() => {
          if (tourBuilder.mode === 'tap' && tourBuilder.line.length > 1) mapController.fitTour(tourBuilder.waypoints);
        });
        return;
      }
      mapController.flyTo(goal.lng, goal.lat, 12);
      void tourBuilder.setGoal(goal);
    },
    onAddTour: (name, attributes) => {
      const tour = tourBuilder.build(name, attributes);
      if (!tour) return;
      tourBuilder.stop();
      addTour(tour);
    },
  });

  const tourListPanel = new TourListPanel(document.getElementById('tour-list-mount')!, {
    onChangeState: (state) => {
      const isBack = state.withWeather && !listState.withWeather;
      listState = state;
      listNotice = '';
      saveListState(state);
      if (isBack) void rankTours();
      renderTourList();
    },
    onPlan: ({ tour }) => {
      const route = findTour(tour.id);
      // From a hut on the map
      if (mode === 'location') clearPin();
      enterTourMode();
      if (route) return void selectTour(route);
      const kind = tour.attributes.includes('hut') ? 'hut' : 'peak';
      mapController.flyTo(tour.goal.lng, tour.goal.lat, 12);
      void tourBuilder.setGoalNear({ name: tour.name, kind, ...tour.goal });
    },
    onChangeDay: (days) => {
      bottomBar.stepDay(days);
      renderTourList();
    },
    onAdd: () => {
      enterTourMode();
      tourBuilder.start('goal');
    },
    onSave: ({ tour }) =>
      tryInList(() => {
        const url = issueUrl(tour);
        if (!tourBook.keep(tour)) throw new Error('No room in this browser. The tour is only safe once it is on GitHub.');
        window.open(url, '_blank', 'noopener');
      }),
    onShareProposal: ({ tour }) =>
      tryInList(async () => {
        if (await shareLink(tour.name, proposalLink(tour))) listNotice = 'Link copied. It is saved once the owner of the app opens and saves it.';
      }),
    onRateHut: ({ tour }, change) =>
      tryInList(() => {
        if (tour.hut && !tourBook.keep({ ...tour, hut: { ...tour.hut, ...change } })) throw new Error('No room in this browser');
      }),
    onDelete: ({ tour }) => {
      tourBook.remove(tour.id);
      savedTours = deleteTour(tour.id, savedTours);
      renderTourList();
    },
    onFindSimilar: async ({ tour }) => {
      const huts = await loadHutViews().catch(() => {
        throw new Error('The huts could not be loaded. Try again when online.');
      });
      const driveMinutes = await summerDrives(settings.home);
      const listed = listEntries().map((e) => e.tour.goal);
      const found = similarHuts(huts, tour.goal, listed, { driveMinutes });
      if (!found) throw new Error('This hut has no rating to compare with');
      return found.map((s) => ({ ...s, driveMinutes: s.hut.start ? driveMinutes(...s.hut.start) : null }));
    },
    onAddSimilar: async ({ hut }) => {
      let id: string | null = null;
      await tryInList(async () => {
        const tour = await entryOfHut(hut);
        if (!tourBook.keep(tour)) throw new Error('No room in this browser');
        id = tour.id;
      });
      if (id !== null) {
        shownHut?.added.push(id);
        void rankTours();
      }
      return id;
    },
    onClose: () => enterTourMode(),
    onLeaveHut: () => {
      shownHut = null;
      if (mode !== 'list') rankingRun?.abort();
    },
  });
  const tryInList = async (run: () => void | Promise<void>) => {
    listNotice = '';
    try {
      await run();
    } catch (err) {
      // Closing the share sheet is no failure
      if (!(err instanceof DOMException && err.name === 'AbortError')) listNotice = err instanceof Error ? err.message : 'Not saved';
    }
    renderTourList();
  };

  let tourBookLoaded: Promise<void> = Promise.resolve();
  /** A tour that somebody sent as a link. It stays on this device until it is saved. */
  const openLinkedTour = async (tour: CatalogTour) => {
    enterList();
    // To notice what it would replace
    await tourBookLoaded;
    let notice = '';
    const known = tourBook.find(tour.id);
    if (!known || encodeTour(known) !== encodeTour(tour)) {
      if (tourBook.isPending(tour.id) || savedTours.some((t) => t.id === tour.id)) {
        notice = 'The link holds another version of this tour. Delete yours and open the link again to see it.';
      } else {
        try {
          if (!tourBook.keep(tour)) notice = 'No room in this browser for the tour of the link';
          else if (known) {
            const before = describeTour(known);
            const changes = describeTour(tour).filter((fact) => !before.includes(fact));
            notice = `Changed by the link${changes.length ? `: ${changes.join(' · ')}` : ''}. Delete it to get the saved version back.`;
          }
        } catch (err) {
          notice = err instanceof Error ? err.message : 'The link cannot be opened';
        }
      }
    }
    enterList(tour.id);
    listNotice = notice;
    renderTourList();
  };
  window.addEventListener('hashchange', (event) => {
    // A moving map may have written its place over the link in `location` by now
    const tour = tourFromLink(new URL(event.newURL).hash);
    if (tour) void openLinkedTour(tour);
  });

  let cancelPaceRanking: (() => void) | null = null;
  const settingsPanel = new SettingsPanel(sideDrawerMount, {
    onClose: () => {
      settingsOpen = false;
      syncTabs();
      settingsPanel.hide();
      if (mode === 'tour') renderTourPanel();
      else if (mode === 'list') void rankTours();
      else if (lastInspection) inspectorCard.render(lastInspection, season);
    },
    onChangeHome: (home) => {
      settings.home = home;
      saveSettings(settings);
      drives.setHome(home);
      void renderSettingsPanel();
      void rankTours();
    },
    onChangePace: (pace) => {
      settings.pace = pace;
      saveSettings(settings);
      setPace(pace);
      navigation?.route.updateTimes();
      cancelPaceRanking?.();
      cancelPaceRanking = whenSlidersRest(() => void rankTours(), 300);
    },
    onSearchHome: (query) => searchHomePlaces(query),
    onChangeSeason: (next) => applySeason(next, true),
    onToggle3D: (enabled) => set3D(enabled),
    onToggleHillshade: (enabled) => {
      settings.hillshade = enabled;
      saveSettings(settings);
      mapController.setHillshade(enabled);
    },
    onToggleSnowlineMask: (enabled) => {
      settings.snowlineMask = enabled;
      saveSettings(settings);
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      pushSlabsWorkerState();
      if (lastInspection) void refreshInspectionSlabs(lastInspection);
    },
    onToggleWindArrows: (enabled) => {
      settings.windArrows = enabled;
      saveSettings(settings);
      if (layers.wind.visible) mapController.setWindArrowsVisibility(enabled);
    },
    onToggleStations: (enabled) => {
      settings.showStations = enabled;
      saveSettings(settings);
      void syncStations();
    },
    onToggleNewSnow: (enabled) => {
      settings.showNewSnow = enabled;
      saveSettings(settings);
      layerCard.setNewSnow(enabled);
      if (!enabled) hideLayers(NEW_SNOW_LAYERS);
      syncContinuous();
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      syncLegends();
      persistUrl();
    },
    onDownloadViewportOffline: async (includeBothBasemaps) => {
      const c = mapController.map.getCenter();
      const areaName = `Area ${c.lat.toFixed(2)}°N ${c.lng.toFixed(2)}°E`;
      await runPackDownload({
        id: `area-${Date.now()}`,
        name: areaName,
        kind: 'area',
        bbox: mapController.getViewportBbox(),
        includeBothBasemaps,
      });
    },
    onClearFallbackCache: async () => {
      await clearPassiveTileCache();
      settingsOfflineStatusMsg = 'Cache cleared.';
      await renderSettingsPanel();
    },
    onClearAllOfflineData: async () => {
      await clearAllOfflineStorage();
      await refreshOfflinePacks();
      settingsOfflineStatusMsg = 'Offline data deleted.';
      await renderSettingsPanel();
    },
    onViewOfflinePack: (pack) => {
      mapController.fitBbox(pack.bbox);
    },
    onUpdateOfflinePack: async (pack) => {
      await runPackDownload({
        id: pack.id,
        name: pack.name,
        kind: pack.kind,
        tourId: pack.tourId,
        bbox: pack.bbox,
        // Older maps were saved without satellite unless asked for
        includeBothBasemaps: pack.includeBothBasemaps || offlinePackNeedsUpdate(pack),
      });
    },
    onDeleteOfflinePack: async (packId) => {
      await deleteOfflinePack(packId);
      await refreshOfflinePacks();
      settingsOfflineStatusMsg = 'Offline map removed.';
      await renderSettingsPanel();
    },
  });

  // Map controls
  const set3D = (enabled: boolean) => {
    settings.is3D = enabled;
    saveSettings(settings);
    mapController.set3D(enabled);
    persistUrl();
  };
  const syncCompass = () => layerCard.setBearing(mapController.map.getBearing());
  mapController.map.on('rotate', syncCompass);
  syncCompass();
  document
    .getElementById('map-zoom-in-btn')!
    .addEventListener('click', () => mapController.map.zoomIn());
  document
    .getElementById('map-zoom-out-btn')!
    .addEventListener('click', () => mapController.map.zoomOut());

  const refreshLiveData = () => {
    void ensureWeatherLoaded(undefined, true);
    weatherService.forgetPoints();
    if (settings.showStations) void syncStations(true);
    if (lastInspection) void loadPinWeather(lastInspection);
    if (season === 'winter') {
      void ensureAvalancheLoaded(true);
    }
  };

  // An app that stayed open in the background would show an old forecast, or a day that has passed
  let refreshedAt = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || Date.now() - refreshedAt < REFRESH_AFTER_MS || !isDeviceOnline()) return;
    refreshedAt = Date.now();
    if (videoExporting) refreshAfterVideo = true;
    else refreshLiveData();
  });

  // Connectivity listener: strict live-first refresh on offline -> online transition
  let lastOnline = isDeviceOnline();
  onConnectivityChange((online) => {
    const reconnected = !lastOnline && online;
    if (reconnected) {
      demCache.clear();
      mapController.shadowTerrain.clear();
    }
    lastOnline = online;
    topBar.syncConnectivity(online);
    terrainProtocol.setOnlineStatus(online);
    setContourOnlineStatus(online);
    if (settingsOpen) void renderSettingsPanel();
    if (reconnected) {
      if (videoExporting) refreshAfterVideo = true;
      else refreshLiveData();
    }
  });

  // Video of the overlays over time
  const currentGrids = () => ({
    base: weatherService.getBaseGrid(),
    surface: surfaceStore.getVersion(),
    clouds: cloudStore.getVersion(),
  });
  let videoGrids = currentGrids();
  let videoStepTime = '';
  const showVideoMoment = async (
    moment: VideoMoment
  ): Promise<{ warning: string; settle: boolean }> => {
    const { from: step, to, t } = moment;
    const { base, surface, clouds } = currentGrids();
    if (
      base !== videoGrids.base ||
      surface !== videoGrids.surface ||
      clouds !== videoGrids.clouds
    ) {
      throw new Error('The forecast was updated while recording. Please export again.');
    }
    const isFirst = videoStepTime === '';
    const isNewDay = visibleSurfaceLayers().length > 0 && videoStepTime.slice(0, 10) !== step.date;
    selectedDate = step.date;
    selectedHour = step.hour;
    const needsBulletin = layers['avalanche-detail'].visible || layers['avalanche-official'].visible;
    if (
      needsBulletin &&
      (loadedAvalancheDate !== step.date || layers['avalanche-official'].status === 'loading')
    ) {
      await ensureAvalancheLoaded(true);
      if (loadedAvalancheDate !== step.date) {
        throw new Error(`The avalanche bulletin for ${step.date} could not be loaded.`);
      }
    }
    if (needsBulletin && layers['avalanche-official'].status === 'unavailable') {
      throw new Error(`No avalanche bulletin is available for ${step.date}. Turn that layer off or pick other times.`);
    }
    const surfaceTime = exactTime(moment);
    const { lng, lat } = mapController.map.getCenter();
    for (const id of visibleSurfaceLayers()) {
      if (!surfaceStore.sample(id, lng, lat, surfaceTime)) {
        throw new Error('The forecast does not cover every hour of this video. Reload the app while online.');
      }
    }
    mapController.setSurfaceTime(surfaceTime.slice(0, 10), hourOfDay(surfaceTime));
    mapController.setSunTime(surfaceTime.slice(0, 10), hourOfDay(surfaceTime));
    syncWindArrows(surfaceTime);
    syncSnowLabels(surfaceTime);

    // Avalanche danger is never interpolated: it changes when the bulletin does
    const isNewHour = videoStepTime !== step.time;
    if (layers['avalanche-detail'].visible && isNewHour) pushSlabsWorkerState();
    videoStepTime = step.time;

    if (layers.cloud.visible) {
      const clouds = mixCloudFields(cloudStore.getField(base, step.time), cloudStore.getField(base, to.time), t);
      mapController.setCloudField(clouds);
    }

    // The forecast layers change on the graphics chip, but the overlays on the ground prepare each day
    // ahead. Arrows and labels are placed by the map itself, which also takes a moment.
    const hasSymbols = (layers.wind.visible && settings.windArrows) || layers['snow-height'].visible;
    return {
      warning:
        needsBulletin && layers['avalanche-official'].status === 'cached'
          ? 'Saved avalanche bulletin, may be out of date'
          : '',
      settle: isFirst || isNewDay || hasSymbols || (needsBulletin && isNewHour),
    };
  };

  const toolsNav = topMount.querySelector<HTMLElement>('.top-tools')!;
  const settingsBtn = topMount.querySelector<HTMLElement>('#tool-settings-btn')!;
  const appEl = document.getElementById('app')!;
  const videoPanel = new VideoPanel(mapEl.parentElement!, mapEl, {
    onPhaseChange: (phase) => {
      topBar.syncVideo(phase !== 'off');
      document.body.classList.toggle('video-mode', phase !== 'off');
      const locked = phase !== 'off' && phase !== 'framing';
      mapController.setUserInteraction(!locked);
      toolsNav.inert = locked;
      settingsBtn.inert = locked;
      appEl.inert = phase === 'exporting' || phase === 'result';
    },
    loadTimes: async () => {
      if (weatherService.getTimes().length === 0) await ensureWeatherLoaded();
      return weatherService.getTimes();
    },
    getSelectedTime: () => toStepTime(selectedDate, selectedHour),
    getDates: () => weatherService.getAvailableDates(),
    exportVideo: async (steps, square, onProgress, signal) => {
      const active = getActiveLayerIds();
      if (active.length === 0) throw new Error('Turn on at least one overlay in the layer card first.');

      if (offlineProgress) throw new Error('Wait for the offline map download to finish first.');

      // Finish loading the detailed forecast for this view, then keep it for the whole video
      const dates = [...new Set(steps.map((step) => step.date))];
      await ensureSurfaceLoaded(dates);
      // Otherwise the first frames could be recorded before any cloud is shown
      await ensureCloudsLoaded(dates);
      while (surfaceInFlight.size + cloudsInFlight.size > 0) {
        await Promise.allSettled([...surfaceInFlight, ...cloudsInFlight]);
      }
      if (layers.cloud.visible && !weatherService.getBaseGrid() && !dates.every((d) => cloudStore.hasFiles(d))) {
        throw new Error('The cloud forecast could not be loaded. Please try again while online.');
      }
      signal.throwIfAborted();
      // A ranking loads forecast files, which the video would take for an update
      rankingPaused = true;
      rankingRun?.abort();
      rankingFor = '';
      await rankingDone;
      videoGrids = currentGrids();
      // Ends a slider movement that is still going on
      bottomBar.settle();
      if (cancelScheduleRefresh) handleScheduleChange();
      const before = { date: selectedDate, hour: selectedHour };
      videoExporting = true;
      videoStepTime = '';
      mapController.setOverlaysMoving(layers.cloud.visible || visibleSurfaceLayers().length > 0);
      try {
        return await renderVideo({
          map: mapController,
          square,
          steps,
          layers: active,
          notes: buildVideoNotes(active),
          showMoment: showVideoMoment,
          onProgress,
          signal,
        });
      } finally {
        videoExporting = false;
        rankingPaused = false;
        mapController.setOverlaysMoving(false);
        // A long video pushes the prepared hours of the selected day out of memory
        preparedClouds.date = '';
        void ensureSurfaceLoaded();
        void ensureCloudsLoaded();
        selectedDate = before.date;
        selectedHour = before.hour;
        bottomBar.setSchedule(weatherService.getAvailableDates(), selectedDate, selectedHour);
        handleScheduleChange();
        if (season === 'winter' && loadedAvalancheDate !== null && loadedAvalancheDate !== selectedDate) {
          void ensureAvalancheLoaded(true);
        }
        if (refreshAfterVideo) {
          refreshAfterVideo = false;
          refreshLiveData();
        }
      }
    },
  });

  let lastPosition: GpsPosition | null = null;
  const userLocation = new UserLocation({
    onPosition: (pos) => {
      lastPosition = pos;
      mapController.setUserLocation(pos);
      if (pos) navigateTo(pos);
    },
    onState: (state) => {
      layerCard.setLocation(state);
      if (!navigation || state.message === 'Locating…') return;
      navigation.message = state.message;
      renderTourPanel();
    },
    onRemember: (on) => {
      settings.showLocation = on;
      saveSettings(settings);
    },
  });
  mapController.map.on('dragstart', () => {
    if (!navigation?.isFollowing) return;
    navigation.isFollowing = false;
    renderTourPanel();
  });
  const walked = loadNavigation();
  /** Goes on with the tour that was being walked when the app was closed. False while it is not loaded. */
  const resumeWalk = () => {
    const tour = walked && !navigation && !linkedTour ? findTour(walked.tourId) : undefined;
    if (!walked || !tour) return false;
    enterTourMode();
    void selectTour(tour);
    startNavigation(tour, walked.furthestM, walked.walk);
    return true;
  };

  // Initial UI Sync
  topBar.syncConnectivity(isDeviceOnline());
  terrainProtocol.setOnlineStatus(isDeviceOnline());
  setContourOnlineStatus(isDeviceOnline());
  const forecastDays = getForecastDays();
  bottomBar.setSchedule(
    forecastDays.includes(selectedDate) ? forecastDays : [selectedDate],
    selectedDate,
    selectedHour
  );
  syncTabs();
  syncContinuous();
  layerCard.sync(season, basemap, layers, settings.snowlineMask);

  for (const id of Object.keys(layers) as LayerId[]) {
    mapController.setLayerVisibility(id, layers[id].visible, settings.windArrows);
  }
  applyOverlayOpacity();
  syncLegends();

  void initNativePlatform().then(() => {
    const online = isDeviceOnline();
    lastOnline = online;
    topBar.syncConnectivity(online);
    terrainProtocol.setOnlineStatus(online);
    setContourOnlineStatus(online);
    if (settingsOpen) void renderSettingsPanel();
  });

  // Trigger initial background data loads
  placesReady = loadPlaces();
  void snowMap
    .loadIndex()
    .then(({ newest }) => {
      newestSnowImage = newest;
      layers['satellite-snow'].status = 'live';
      layers['satellite-snow'].detail = formatShortDay(newest);
    })
    .catch(() => {
      layers['satellite-snow'].status = 'error';
      layers['satellite-snow'].detail = 'Not available';
    })
    .then(() => {
      layerCard.sync(season, basemap, layers, settings.snowlineMask);
      syncLegends();
    });
  if (settings.showStations) void syncStations();
  void ensureWeatherLoaded();
  if (season === 'winter' && (layers['avalanche-detail'].visible || layers['avalanche-official'].visible)) {
    void ensureAvalancheLoaded();
  }
  let isWaitingForWalk = !resumeWalk() && walked !== null && !linkedTour;
  if (!navigation && settings.showLocation) void userLocation.locate().catch(() => undefined);
  tourBookLoaded = tourBook.load(() => {
    if (isWaitingForWalk) isWaitingForWalk = !resumeWalk();
    if (mode === 'list') void rankTours();
    else renderTourPanel();
  });
  document.addEventListener('visibilitychange', () => {
    // Back from GitHub
    if (document.hidden || !tourBook.hasPending) return;
    void tourBook.loadShared().then(renderTourList);
  });
  if (linkedTour) {
    void openLinkedTour(linkedTour);
  } else if (navigation) {
    // Shown already
  } else if (mode === 'tour') {
    enterTourMode();
  } else if (mode === 'list') {
    enterList();
  } else if (urlState.pin) {
    void inspectPinLocation(urlState.pin.lng, urlState.pin.lat, urlState.pin.name);
  }
  persistUrl();
}

bootstrap();
