import type { AppUrlState, BasemapId, LayerId } from '../types';

const VALID_LAYERS = new Set<LayerId>(['slope', 'snow', 'avalanche', 'cloud', 'wind']);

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

  out.lng = num('lng');
  out.lat = num('lat');
  out.zoom = num('z');
  out.pitch = num('p');
  out.bearing = num('b');

  const base = params.get('base');
  if (base === 'topo' || base === 'satellite') {
    out.basemap = base as BasemapId;
  }

  const d3 = params.get('d3');
  if (d3 === '1' || d3 === '0') {
    out.is3D = d3 === '1';
  }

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
  params.set('layers', state.layers.join(','));

  const nextHash = `#${params.toString()}`;
  if (window.location.hash !== nextHash) {
    window.history.replaceState(null, '', nextHash);
  }
}
