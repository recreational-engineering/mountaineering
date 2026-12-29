import type { AppMode, AppUrlState, BasemapId, LayerId, SeasonMode } from '../types';

const VALID_LAYERS = new Set<LayerId>([
  'cloud',
  'wind',
  'temp',
  'precip',
  'avalanche-detail',
  'avalanche-official',
  'slope',
  'snow-height',
  'snow-quality',
]);

export function readUrlState(): AppUrlState {
  const hash = window.location.hash.replace(/^#/, '');
  if (!hash) return {};

  const params = new URLSearchParams(hash);
  const out: AppUrlState = {};

  const num = (key: string): number | undefined => {
    const raw = params.get(key);
    if (raw === null) return undefined;
    const val = Number(raw);
    return Number.isFinite(val) ? val : undefined;
  };

  const lng = num('lng');
  if (lng !== undefined && lng >= -180 && lng <= 180) out.lng = lng;
  const lat = num('lat');
  if (lat !== undefined && lat >= -90 && lat <= 90) out.lat = lat;
  const zoom = num('z');
  if (zoom !== undefined) out.zoom = Math.max(6.2, Math.min(18, zoom));
  const pitch = num('p');
  if (pitch !== undefined) out.pitch = Math.max(0, Math.min(75, pitch));
  const bearing = num('b');
  if (bearing !== undefined) out.bearing = ((((bearing + 180) % 360) + 360) % 360) - 180;

  const base = params.get('base');
  if (base === 'topo' || base === 'satellite') out.basemap = base as BasemapId;

  const d3 = params.get('d3');
  if (d3 === '1' || d3 === '0') out.is3D = d3 === '1';

  const season = params.get('season');
  if (season === 'winter' || season === 'summer') out.season = season as SeasonMode;

  const mode = params.get('mode');
  if (mode === 'location' || mode === 'tour') out.mode = mode as AppMode;

  const date = params.get('date');
  if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) out.date = date;

  const hour = num('hour');
  if (hour !== undefined && hour >= 0 && hour <= 23) out.hour = Math.round(hour);

  const layersRaw = params.get('layers');
  if (layersRaw !== null) {
    out.layers = layersRaw
      .split(',')
      .map((s) => s.trim() as LayerId)
      .filter((l) => VALID_LAYERS.has(l));
  }

  return out;
}

export function writeUrlState(state: {
  lng: number;
  lat: number;
  zoom: number;
  pitch: number;
  bearing: number;
  basemap: BasemapId;
  is3D: boolean;
  season: SeasonMode;
  mode: AppMode;
  date: string;
  hour: number;
  layers: LayerId[];
}): void {
  const params = new URLSearchParams();
  params.set('z', state.zoom.toFixed(2));
  params.set('lat', state.lat.toFixed(4));
  params.set('lng', state.lng.toFixed(4));
  params.set('p', String(Math.round(state.pitch)));
  params.set('b', String(Math.round(state.bearing)));
  params.set('base', state.basemap);
  params.set('d3', state.is3D ? '1' : '0');
  params.set('season', state.season);
  params.set('mode', state.mode);
  params.set('date', state.date);
  params.set('hour', String(state.hour));
  params.set('layers', state.layers.join(','));

  const nextHash = `#${params.toString()}`;
  if (window.location.hash !== nextHash) {
    try {
      window.history.replaceState(null, '', nextHash);
    } catch {
      // Ignore iOS Safari history.replaceState rate-limit SecurityError
    }
  }
}
