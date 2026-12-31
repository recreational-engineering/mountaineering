import {
  CLOUD_ABOVE_RED_RGBA,
  CLOUD_CLEAR_GREEN_RGBA,
  DRY_BELOW_MMH,
  groundTempToRgba,
  precipSkyToRgba,
  slabsExposureToRgba,
  slopeAngleToRgba,
  snowHeightToRgba,
  snowQualityToRgba,
  newSnowToRgba,
  WET_FROM_MMH,
  windSpeedToRgba,
  BARE_GROUND_RGBA,
  SEEN_SNOW_RGBA,
  ZONE_COLORS,
  type PrecipSky,
  type Rgba,
} from '../config/scales';
import {
  CLOUD_ORIGIN_X,
  CLOUD_ORIGIN_Y,
  lookUpRow,
  mercatorXfromLng,
  mercatorYfromLat,
} from '../map/cloud-3d-geometry';
import type { AvalancheRegionData, LayerId, SlabsBreakdown } from '../types';
import { bboxContains } from './weather-grid';
import type { SeenSnow } from './snow-map';
import { ALPS_WEATHER_BBOX, formatShortDay } from '../config/alps';
import type { CloudField } from './cloud-field';
import { aspectDegToCardinal, lngLatToTilePixel } from './dem';
import {
  buildSurfaceDay,
  loadTerrainWindow,
  needsTerrain,
  precipSkyAt,
  SURFACE_MAX_ZOOM,
  SURFACE_TILE_SIZE,
  surfaceValueAt,
  windFromDegAt,
  type DemLoader,
  type SurfaceDay,
  type TerrainWindow,
} from './surface-tile';
import { sunShareToRgba } from './sun-shadow';
import { categoryOf, isZoneActive, ZONE_CATEGORY_TEXT, type Zone } from './places';
import type { SurfaceLayerId, SurfaceWeatherStore } from './surface-weather';

/** What an overlay shows at the pin. */
export interface PinValue {
  id: LayerId;
  text: string;
  /** CSS color of the overlay there, or null where it draws nothing. */
  color: string | null;
  /** False while there is no value. */
  isKnown: boolean;
}

/** Terrain that failed to load is asked for again after this time. */
const RETRY_TERRAIN_MS = 10_000;

const known = (id: LayerId, text: string, rgba: Rgba): PinValue => ({
  id,
  text,
  color: rgba[3] > 0 ? `rgb(${rgba.slice(0, 3).join(', ')})` : null,
  isKnown: true,
});

export const missingPinValue = (id: LayerId, isLoading: boolean): PinValue => ({
  id,
  text: isLoading ? '…' : 'No data',
  color: null,
  isKnown: false,
});

/** Rounds without ever writing "-0". */
const fixed = (v: number, digits = 0) => v.toFixed(digits).replace(/^-(0(\.0+)?)$/, '$1').replace('-', '−');

export function precipPinValue(sky: PrecipSky): PinValue {
  const { mmh, cloudPct, snowMmh, lightning } = sky;
  let text: string;
  if (mmh <= DRY_BELOW_MMH) {
    text = `${cloudPct < 50 ? 'Sun' : 'Cloud'}, ${fixed(cloudPct)}% cloud`;
  } else {
    const kind = lightning >= 0.5 ? 'Lightning' : snowMmh >= mmh / 2 ? 'Snow' : 'Rain';
    text = `${kind} ${mmh < WET_FROM_MMH ? '<0.1' : fixed(mmh, 1)} mm/h`;
  }
  return known('precip', text, precipSkyToRgba(sky));
}

/** Null outside the forecast area. */
export function cloudPinValue(field: CloudField, lng: number, lat: number, groundM: number): PinValue | null {
  if (!bboxContains(ALPS_WEATHER_BBOX, lng, lat)) return null;
  const covered = new Uint8Array(1);
  const x = mercatorXfromLng(lng) - CLOUD_ORIGIN_X;
  const y = mercatorYfromLat(lat) - CLOUD_ORIGIN_Y;
  lookUpRow(field, x, 1e-7, y, 1, true, Float32Array.of(groundM), covered);
  return covered[0]
    ? known('cloud', 'Cloud above', CLOUD_ABOVE_RED_RGBA)
    : known('cloud', 'No cloud above', CLOUD_CLEAR_GREEN_RGBA);
}

export function sunPinValue(share: number): PinValue {
  return known('sun', share >= 0.5 ? 'Sun' : 'Shadow', sunShareToRgba(share));
}

export const slopePinValue = (deg: number) => known('slope', `${fixed(deg)}°`, slopeAngleToRgba(deg));

const TIER_LABELS: Record<SlabsBreakdown['tier'], string> = {
  lower: 'Lower',
  elevated: 'Elevated',
  high: 'High',
  extreme: 'Extreme',
  unavailable: 'No bulletin',
};

export function slabsPinValue(s: SlabsBreakdown): PinValue {
  const id = 'avalanche-detail';
  const { exposureScore, msa40Deg, dangerLevel, available, snowlineMaskFactor } = s;
  const rgba = slabsExposureToRgba(exposureScore, msa40Deg, dangerLevel, available, snowlineMaskFactor);
  if (!available) return known(id, TIER_LABELS.unavailable, rgba);
  // Uncolored never means safe, so it says why there is no color
  if (rgba[3] === 0) {
    const minDeg = dangerLevel >= 5 ? 22 : 26;
    return known(id, msa40Deg <= minDeg ? `Not rated below ${minDeg}°` : 'Not rated, little snow', rgba);
  }
  return known(id, `${TIER_LABELS[s.tier]} ${fixed(exposureScore * 100)}%`, rgba);
}

export function bulletinPinValue(avalanche: AvalancheRegionData): PinValue {
  return {
    id: 'avalanche-official',
    text: avalanche.dangerLabel,
    color: avalanche.fillColor,
    isKnown: true,
  };
}

export const HIDDEN_FROM_SATELLITE: PinValue = { id: 'satellite-snow', text: 'Hidden by clouds or shade', color: null, isKnown: true };

export function seenSnowPinValue({ hasSnow, date }: SeenSnow): PinValue {
  return known('satellite-snow', `${hasSnow ? 'Snow' : 'No snow seen'}, ${formatShortDay(date)}`, hasSnow ? SEEN_SNOW_RGBA : BARE_GROUND_RGBA);
}

/** The strictest rule at the pin on the selected day. */
export function zonesPinValue(zones: Zone[], date: string): PinValue {
  const zone = zones.find((z) => isZoneActive(z, date));
  return {
    id: 'zones',
    text: zone ? ZONE_CATEGORY_TEXT[categoryOf(zone)] : 'None known',
    color: zone ? ZONE_COLORS[categoryOf(zone)] : null,
    isKnown: true,
  };
}

interface PointTerrain {
  window: TerrainWindow | null;
  loading: boolean;
  failedAt: number | null;
}

/**
 * Weather and snow at one place, from the same functions as the overlay at its
 * finest zoom. The result does not depend on the zoom of the map.
 */
export class SurfacePoint {
  private readonly tile: { z: number; x: number; y: number; px: number; py: number };
  private readonly terrain = new Map<SurfaceLayerId, PointTerrain>();
  private readonly days = new Map<SurfaceLayerId, { version: number; day: SurfaceDay }>();

  constructor(
    lng: number,
    lat: number,
    private readonly store: Pick<SurfaceWeatherStore, 'daySampler' | 'getVersion'>,
    private readonly loadDem: DemLoader,
    /** Called when terrain has arrived or failed, after which `read` answers differently. */
    private readonly onChange: () => void
  ) {
    const z = SURFACE_MAX_ZOOM;
    this.tile = { z, ...lngLatToTilePixel(lng, lat, z, SURFACE_TILE_SIZE) };
  }

  isLoading(layer: SurfaceLayerId): boolean {
    return this.terrain.get(layer)?.loading ?? false;
  }

  /** Null while there is no value. `hour` may lie between two full hours. */
  read(layer: SurfaceLayerId, date: string, hour: number): PinValue | null {
    const { px, py } = this.tile;
    const terrain = this.terrainOf(layer);
    // The overlay is not drawn without terrain either
    if (needsTerrain(layer) && !terrain) return null;
    const day = this.dayOf(layer, date);
    const value = surfaceValueAt(day, terrain, hour, px, py);
    if (Number.isNaN(value)) return null;
    switch (layer) {
      case 'temp':
        return known(layer, `${fixed(value, 1)} °C`, groundTempToRgba(value));
      case 'wind': {
        const from = windFromDegAt(day, hour, px, py);
        const direction = Number.isNaN(from) ? '' : ` ${aspectDegToCardinal((from + 360) % 360)}`;
        return known(layer, `${fixed(value)} km/h${direction}`, windSpeedToRgba(value));
      }
      case 'precip':
        return precipPinValue(precipSkyAt(day, hour, px, py));
      case 'snow-height':
        return known(layer, `${fixed(value)} cm`, snowHeightToRgba(value));
      case 'snow-quality':
        return known(layer, `${fixed(value)}/100`, snowQualityToRgba(value));
      case 'new-snow-24':
      case 'new-snow-72':
        return known(layer, `${fixed(value)} cm`, newSnowToRgba(value));
    }
  }

  private dayOf(layer: SurfaceLayerId, date: string): SurfaceDay {
    const version = this.store.getVersion();
    const kept = this.days.get(layer);
    if (kept?.version === version && kept.day.date === date) return kept.day;
    const day = buildSurfaceDay({ ...this.tile, layer, date, store: this.store });
    this.days.set(layer, { version, day });
    return day;
  }

  private terrainOf(layer: SurfaceLayerId): TerrainWindow | null {
    if (!needsTerrain(layer)) return null;
    const kept = this.terrain.get(layer);
    const retry = kept && kept.failedAt !== null && Date.now() - kept.failedAt > RETRY_TERRAIN_MS;
    if (kept && !retry) return kept.window;
    const entry: PointTerrain = { window: null, loading: true, failedAt: null };
    this.terrain.set(layer, entry);
    const { z, x, y } = this.tile;
    void loadTerrainWindow(layer, z, x, y, this.loadDem)
      .then((window) => {
        entry.window = window;
      })
      .catch(() => {
        entry.failedAt = Date.now();
      })
      .then(() => {
        entry.loading = false;
        this.onChange();
      });
    return null;
  }
}
