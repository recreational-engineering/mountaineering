import type { WeatherPointSample } from '../types';
import { saveBundledTile } from './bundled-tiles';

/**
 * What weather stations measured last, collected by `scripts/build-stations.mjs` for each
 * publication of the app. Every value is missing where the station has no such sensor.
 */
export interface Station {
  id: string;
  source: 'slf' | 'geosphere' | 'euregio';
  /** Who runs it, where the source collects stations of others. */
  operator?: string;
  name: string;
  lng: number;
  lat: number;
  ele: number;
  /** UTC. */
  at: string;
  /** Snow height in cm and its change in 24 hours. */
  snow?: number;
  change24?: number;
  /** New snow of 24 hours in cm, read by hand. */
  new24?: number;
  temp?: number;
  /** km/h. */
  wind?: number;
  gust?: number;
  /** Where the wind comes from, in degrees. */
  dir?: number;
}

export const STATION_SOURCES: Record<Station['source'], { name: string; url: string }> = {
  slf: { name: 'WSL Institute for Snow and Avalanche Research SLF', url: 'https://www.slf.ch/' },
  geosphere: { name: 'GeoSphere Austria', url: 'https://data.hub.geosphere.at/' },
  euregio: { name: 'avalanche.report', url: 'https://avalanche.report/weather/stations' },
};

const LOCAL = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Berlin',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

/** Day and clock of a reading in the Alps, such as "2026-12-31" and "09:30". */
export function stationTime(station: Station): { date: string; clock: string } {
  const [date, clock] = LOCAL.format(new Date(station.at)).split(' ');
  return { date, clock };
}

/** The forecast for the hour next to a reading, from all known hours at the station. */
export function forecastAtReading(station: Station, samples: WeatherPointSample[]): WeatherPointSample | null {
  const [date, clock] = LOCAL.format(new Date(Date.parse(station.at) + 30 * 60_000)).split(' ');
  return samples.find((s) => s.time.startsWith(`${date}T${clock.slice(0, 2)}`)) ?? null;
}

export function stationLabel({ snow, wind }: Station): string {
  return [snow !== undefined && `${snow} cm`, wind !== undefined && `${wind} km/h`].filter(Boolean).join('\n');
}

const URL_OF_FILE = `${import.meta.env.BASE_URL}stations.json`;

export class StationStore {
  stations: Station[] = [];
  private loading: Promise<Station[]> | null = null;

  constructor(private readonly url: string = URL_OF_FILE) {}

  /** Asks again after a failure. */
  load(): Promise<Station[]> {
    this.loading ??= fetch(this.url)
      .then(async (res) => {
        if (!res.ok) throw new Error(`Stations: HTTP ${res.status}`);
        const { v, stations } = (await res.json()) as { v: number; stations: Station[] };
        if (v !== 1) throw new Error(`Stations version ${v}`);
        this.stations = stations;
        return stations;
      })
      .catch((err: unknown) => {
        this.loading = null;
        throw err;
      });
    return this.loading;
  }

  /** For new readings. The last ones stay until they are there. */
  reload(): Promise<Station[]> {
    this.loading = null;
    return this.load();
  }

  near(lng: number, lat: number, withinM: number): Station | null {
    const mLng = 111_320 * Math.cos((lat * Math.PI) / 180);
    let best: Station | null = null;
    let bestM = withinM;
    for (const s of this.stations) {
      const m = Math.hypot((s.lng - lng) * mLng, (s.lat - lat) * 111_320);
      if (m <= bestM) [best, bestM] = [s, m];
    }
    return best;
  }

  features() {
    return {
      type: 'FeatureCollection' as const,
      features: this.stations.map((s) => ({
        type: 'Feature' as const,
        properties: { name: s.name, ele: s.ele, label: stationLabel(s) },
        geometry: { type: 'Point' as const, coordinates: [s.lng, s.lat] },
      })),
    };
  }

  /** Download for use without internet. None when the app was published without readings. */
  async downloads(): Promise<Array<() => Promise<number>>> {
    const isThere = await this.load().then(() => true, () => false);
    return isThere ? [() => saveBundledTile(this.url)] : [];
  }
}

export const stationStore = new StationStore();
