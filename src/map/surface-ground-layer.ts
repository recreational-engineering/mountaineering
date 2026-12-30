import { DRY_BELOW_MMH, LIGHTNING_RGBA, WET_FROM_MMH } from '../config/scales';
import type { DemTile } from '../data/dem';
import {
  buildSurfaceDay,
  COLOR_TABLE_SIZE,
  COLOR_TABLES,
  loadTerrainWindow,
  SKY_TABLE,
  SNOW_TABLE,
  STATS_BLOCKS,
  SURFACE_MAX_ZOOM,
  SURFACE_TILE_SIZE,
  surfaceRange,
  windReachPixels,
  type SurfaceDay,
  type SurfaceRange,
  type TerrainWindow,
} from '../data/surface-tile';
import {
  DAY_STEPS,
  LAPSE_C_PER_M,
  type SurfaceLayerId,
  type SurfaceWeatherStore,
} from '../data/surface-weather';
import { glslFloat } from './cloud-gl';
import { GpuTileLayer, keyOf, type TileId, type Uniforms } from './gpu-tile-layer';

/** Tiles (about 1 MB each) that stay loaded besides those of the current view. */
const MAX_KEPT_SOURCES = 12;
/** Terrain that failed to load is asked for again after this time. */
const RETRY_MS = 10_000;
const COLOR_COLS = 64;
/** Stands for "no forecast", because shaders need not support NaN. */
const NO_VALUE = -10_000;

const f = glslFloat;

/** The same formulas as `surfaceValueAt` and `precipColorAt`. Keep them alike. */
const FRAGMENT_SRC = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
uniform sampler2DArray u_day;  // Value, then for wind the east and north part of where it comes from,
                               // for precipitation cloud cover, snow and lightning
uniform sampler2D u_terrain;   // Altitude in m
uniform sampler2D u_colors;
uniform float u_field_step;    // Pixels between two points of the day
uniform float u_hour;
uniform vec2 u_scale;          // First value of the colors, and colors per unit
uniform int u_kind;            // 0 as it is, 1 temperature, 2 wind, 3 precipitation
uniform int u_halo;
uniform int u_reach;           // Pixels to the terrain that wind is compared with
uniform float u_meters;        // Per pixel

out vec4 fragColor;

vec4 pointsAt(int hour) {
  vec2 at = gl_FragCoord.xy / u_field_step;
  ivec2 cell = ivec2(floor(at));
  vec2 t = at - vec2(cell);
  vec4 a = texelFetch(u_day, ivec3(cell, hour), 0);
  vec4 b = texelFetch(u_day, ivec3(cell + ivec2(1, 0), hour), 0);
  vec4 c = texelFetch(u_day, ivec3(cell + ivec2(0, 1), hour), 0);
  vec4 d = texelFetch(u_day, ivec3(cell + ivec2(1, 1), hour), 0);
  if (min(min(a.x, b.x), min(c.x, d.x)) < ${f(NO_VALUE / 2)}) return vec4(${f(NO_VALUE)}, 0.0, 0.0, 0.0);
  return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
}

float altitude(int dx, int dy) {
  return texelFetch(u_terrain, ivec2(gl_FragCoord.xy) + u_halo + ivec2(dx, dy) * u_reach, 0).r;
}

float windFactor(vec2 from) {
  float strength = length(from);
  if (strength < 1e-6) return 1.0;
  float dist = float(u_reach) * u_meters;
  float c = altitude(0, 0);
  float n = altitude(0, -1);
  float s = altitude(0, 1);
  float w = altitude(-1, 0);
  float o = altitude(1, 0);
  float nw = altitude(-1, -1);
  float ne = altitude(1, -1);
  float sw = altitude(-1, 1);
  float se = altitude(1, 1);
  float rise = -dot(vec2(o - w, n - s) / (2.0 * dist), from / strength);
  float diag = dist * ${f(Math.SQRT2)};
  float curvature = ((c - (w + o) * 0.5) / (2.0 * dist) + (c - (n + s) * 0.5) / (2.0 * dist) +
    (c - (nw + se) * 0.5) / (2.0 * diag) + (c - (ne + sw) * 0.5) / (2.0 * diag)) * 0.25;
  return 1.0 + 0.58 * clamp(rise * 0.5, -0.5, 0.5) + 0.42 * clamp(curvature * 2.0, -0.5, 0.5);
}

/** Color of a value scaled to the entries of a table. */
vec4 colorAt(int table, float entry) {
  int c = int(clamp(floor(entry + 0.5), 0.0, ${f(COLOR_TABLE_SIZE - 1)})) + table * ${COLOR_TABLE_SIZE};
  return texelFetch(u_colors, ivec2(c % ${COLOR_COLS}, c / ${COLOR_COLS}), 0);
}

/** Rate, cloud cover (negative if unknown), snow and lightning. Color last, or rain next to snow turns purple. */
vec4 precipColor(vec4 p) {
  vec4 sky = p.y < 0.0 ? vec4(0.0) : colorAt(2, p.y * ${f(SKY_TABLE.scale)});
  if (p.x <= ${f(DRY_BELOW_MMH)}) return sky;
  float entry = (p.x - u_scale.x) * u_scale.y;
  vec4 wet = p.w >= 0.5
    ? vec4(${LIGHTNING_RGBA.map((c) => f(c / 255)).join(', ')})
    : colorAt(p.z >= p.x * 0.5 ? 1 : 0, entry);
  if (p.x >= ${f(WET_FROM_MMH)} || sky.a == 0.0) return wet;
  return mix(sky, wet, (p.x - ${f(DRY_BELOW_MMH)}) / ${f(WET_FROM_MMH - DRY_BELOW_MMH)});
}

void main() {
  int hour = int(floor(u_hour));
  float t = u_hour - float(hour);
  vec4 p = pointsAt(hour);
  if (t > 0.0) {
    vec4 next = pointsAt(hour + 1);
    p = min(p.x, next.x) < ${f(NO_VALUE / 2)} ? vec4(${f(NO_VALUE)}, 0.0, 0.0, 0.0) : mix(p, next, t);
  }
  if (p.x < ${f(NO_VALUE / 2)}) {
    fragColor = vec4(0.0);
    return;
  }
  float v = p.x;
  if (u_kind == 1) v -= ${f(LAPSE_C_PER_M)} * altitude(0, 0);
  if (u_kind == 2) v *= windFactor(p.yz);
  vec4 color = u_kind == 3 ? precipColor(p) : colorAt(0, (v - u_scale.x) * u_scale.y);
  fragColor = vec4(color.rgb * color.a, color.a);
}
`;

const UNIFORMS = [
  'u_day',
  'u_terrain',
  'u_colors',
  'u_field_step',
  'u_hour',
  'u_scale',
  'u_kind',
  'u_halo',
  'u_reach',
  'u_meters',
] as const;

type LoadDem = (z: number, x: number, y: number) => Promise<DemTile>;

export interface SurfaceSources {
  store: SurfaceWeatherStore;
  loadDem: LoadDem;
  /** Resolves when the page has time for the next piece of work. */
  turn: () => Promise<void>;
}

/** What a tile is drawn from: its terrain and the forecast of a day. */
interface Source {
  terrain: TerrainWindow | null;
  day: SurfaceDay | null;
  /** State of the forecast store that `day` was built from. */
  version: number;
  terrainTexture: WebGLTexture | null;
  dayTexture: WebGLTexture | null;
  /** The day in `dayTexture`. */
  uploaded: SurfaceDay | null;
  loading: Promise<void> | null;
  failedAt: number | null;
  range: { day: SurfaceDay; hour: number; blocks: SurfaceRange } | null;
}

/** The numbers of a day as texels: one channel, or four for wind (the last is unused) and precipitation. */
export function dayTexels(day: SurfaceDay): Float32Array {
  const { values, windFrom, sky } = day;
  if (sky) {
    const out = new Float32Array(values.length * 4);
    for (let i = 0; i < values.length; i++) {
      out[i * 4] = Number.isNaN(values[i]) ? NO_VALUE : values[i];
      out[i * 4 + 1] = Number.isNaN(sky[i * 3]) ? NO_VALUE : sky[i * 3];
      out[i * 4 + 2] = sky[i * 3 + 1] || 0;
      out[i * 4 + 3] = sky[i * 3 + 2] || 0;
    }
    return out;
  }
  if (!windFrom) return values.map((v) => (Number.isNaN(v) ? NO_VALUE : v));
  const out = new Float32Array(values.length * 4);
  for (let i = 0; i < values.length; i++) {
    out[i * 4] = Number.isNaN(values[i]) ? NO_VALUE : values[i];
    // Without a direction the plain forecast is shown
    const known = !Number.isNaN(windFrom[i * 2]);
    out[i * 4 + 1] = known ? windFrom[i * 2] : 0;
    out[i * 4 + 2] = known ? windFrom[i * 2 + 1] : 0;
  }
  return out;
}

/**
 * Temperature, wind or precipitation, drawn on the GPU for any moment of a day. The forecast of the
 * whole day is on the graphics chip, so moving through the day loads and computes nothing.
 */
export class SurfaceGroundLayer extends GpuTileLayer {
  private shown = false;
  private date = '';
  private hour = 0;
  private colors: WebGLTexture | null = null;
  private readonly tileSources = new Map<string, Source>();

  constructor(
    private readonly layer: SurfaceLayerId,
    private readonly sources: SurfaceSources
  ) {
    super({
      id: `layer-${layer}`,
      fragmentSrc: FRAGMENT_SRC,
      uniforms: UNIFORMS,
      tileSize: SURFACE_TILE_SIZE,
      maxZoom: SURFACE_MAX_ZOOM,
      opacity: 0.72,
    });
  }

  /** A hidden layer holds no terrain and no forecast. */
  setVisible(visible: boolean): void {
    if (this.shown === visible) return;
    this.shown = visible;
    if (!visible) this.freeTiles();
    this.redraw();
  }

  /** Shows a moment of a day, also between full hours (0 to below 24). Picks up a changed forecast too. */
  setTime(date: string, hour: number): void {
    this.date = date;
    this.hour = hour;
    if (this.shown) this.redraw();
  }

  whenLoaded(): Promise<void> | null {
    const loading = this.needed.flatMap(({ id }) => this.tileSources.get(keyOf(id))?.loading ?? []);
    return loading.length > 0 ? Promise.all(loading).then(() => undefined) : null;
  }

  /** Lowest and highest value drawn inside the view. */
  getRange(bbox: [number, number, number, number]): { min: number; max: number } | null {
    let min = Infinity;
    let max = -Infinity;
    for (const { id } of this.needed) {
      const source = this.tileSources.get(keyOf(id));
      if (!source?.day || source.day.date !== this.date) continue;
      const { day, terrain } = source;
      if (source.range?.day !== day || source.range.hour !== this.hour) {
        source.range = { day, hour: this.hour, blocks: surfaceRange(day, terrain, this.hour) };
      }
      const { blockMin, blockMax } = source.range.blocks;
      for (let b = 0; b < blockMin.length; b++) {
        if (!blockIntersects(id, b, bbox)) continue;
        min = Math.min(min, blockMin[b]);
        max = Math.max(max, blockMax[b]);
      }
    }
    return Number.isFinite(min) ? { min, max } : null;
  }

  protected isActive(): boolean {
    return this.shown && this.date !== '' && this.sources.store.size > 0;
  }

  protected isAwaited(id: TileId): boolean {
    const source = this.getSource(id);
    return !source.day && source.failedAt === null;
  }

  protected contentOf(id: TileId): readonly unknown[] | null {
    const { day } = this.getSource(id);
    // The day before stays up until the new one is ready, at its last hour
    return day?.date === this.date ? [day, this.hour] : null;
  }

  protected beginTiles(gl: WebGL2RenderingContext, u: Uniforms): void {
    const table = COLOR_TABLES[this.layer];
    gl.activeTexture(gl.TEXTURE2);
    if (this.colors) gl.bindTexture(gl.TEXTURE_2D, this.colors);
    else {
      this.colors = this.createTexture(gl, gl.NEAREST);
      this.prepareUpload(gl);
      const tables = this.layer === 'precip' ? [table, SNOW_TABLE, SKY_TABLE] : [table];
      const rows = (tables.length * COLOR_TABLE_SIZE) / COLOR_COLS;
      const texels = new Uint8Array(tables.length * COLOR_TABLE_SIZE * 4);
      tables.forEach((t, i) => texels.set(t.rgba, i * COLOR_TABLE_SIZE * 4));
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, COLOR_COLS, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, texels);
    }
    gl.uniform1i(u.u_day, 0);
    gl.uniform1i(u.u_terrain, 1);
    gl.uniform1i(u.u_colors, 2);
    gl.uniform1f(u.u_hour, this.hour);
    gl.uniform2f(u.u_scale, table.min, table.scale);
  }

  protected bindTile(gl: WebGL2RenderingContext, u: Uniforms, id: TileId): void {
    const source = this.getSource(id);
    const day = source.day!;
    const { terrain } = source;

    gl.activeTexture(gl.TEXTURE1);
    if (terrain && !source.terrainTexture) {
      source.terrainTexture = this.createTexture(gl, gl.NEAREST);
      const width = terrain.size + 2 * terrain.halo;
      this.upload(gl, gl.R32F, gl.RED, width, width, terrain.elevations);
    }
    gl.bindTexture(gl.TEXTURE_2D, source.terrainTexture);

    gl.activeTexture(gl.TEXTURE0);
    if (source.uploaded !== day) {
      if (source.dayTexture) gl.deleteTexture(source.dayTexture);
      source.dayTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, source.dayTexture);
      for (const [name, value] of [
        [gl.TEXTURE_MIN_FILTER, gl.NEAREST],
        [gl.TEXTURE_MAG_FILTER, gl.NEAREST],
        [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
        [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
      ]) {
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, name, value);
      }
      this.prepareUpload(gl);
      const [internal, format] = day.windFrom || day.sky ? [gl.RGBA16F, gl.RGBA] : [gl.R32F, gl.RED];
      gl.texImage3D(gl.TEXTURE_2D_ARRAY, 0, internal, day.pts, day.pts, DAY_STEPS, 0, format, gl.FLOAT, dayTexels(day));
      source.uploaded = day;
    }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, source.dayTexture);

    gl.uniform1f(u.u_field_step, day.fieldStep);
    gl.uniform1i(u.u_kind, day.sky ? 3 : !terrain ? 0 : this.layer === 'temp' ? 1 : 2);
    gl.uniform1i(u.u_halo, terrain?.halo ?? 0);
    gl.uniform1i(u.u_reach, terrain && this.layer === 'wind' ? windReachPixels(terrain) : 0);
    gl.uniform1f(u.u_meters, terrain?.metersPerPixel ?? 1);
  }

  protected evict(gl: WebGL2RenderingContext): void {
    const shown = new Set(this.shownIds().map(keyOf));
    let spare = this.tileSources.size - shown.size - MAX_KEPT_SOURCES;
    for (const [key, source] of this.tileSources) {
      if (spare <= 0) return;
      if (shown.has(key)) continue;
      this.deleteTextures(gl, source);
      this.tileSources.delete(key);
      spare--;
    }
  }

  protected freeSources(gl: WebGL2RenderingContext | null): void {
    for (const source of this.tileSources.values()) this.deleteTextures(gl, source);
    this.tileSources.clear();
  }

  protected freeShared(gl: WebGL2RenderingContext | null): void {
    gl?.deleteTexture(this.colors);
    this.colors = null;
  }

  private deleteTextures(gl: WebGL2RenderingContext | null, source: Source): void {
    if (source.terrainTexture) gl?.deleteTexture(source.terrainTexture);
    if (source.dayTexture) gl?.deleteTexture(source.dayTexture);
  }

  /** The source of a tile. Starts loading what is missing or out of date. */
  private getSource(id: TileId): Source {
    const key = keyOf(id);
    let source = this.tileSources.get(key);
    if (!source) {
      source = {
        terrain: null,
        day: null,
        version: 0,
        terrainTexture: null,
        dayTexture: null,
        uploaded: null,
        loading: null,
        failedAt: null,
        range: null,
      };
    }
    // Most recently used last
    this.tileSources.delete(key);
    this.tileSources.set(key, source);
    const isCurrent = source.day?.date === this.date && source.version === this.sources.store.getVersion();
    const mayTry = source.failedAt === null || Date.now() - source.failedAt > RETRY_MS;
    const mayBuild = mayTry && this.sources.store.isReady(this.date);
    if (!isCurrent && !source.loading && mayBuild) source.loading = this.load(id, key, source);
    return source;
  }

  private async load(id: TileId, key: string, source: Source): Promise<void> {
    const { layer } = this;
    const { store, loadDem, turn } = this.sources;
    const isWanted = () => this.tileSources.get(key) === source;
    try {
      source.terrain ??= await loadTerrainWindow(layer, id.z, id.x, id.y, loadDem);
      await turn();
      if (isWanted()) {
        source.version = store.getVersion();
        source.day = buildSurfaceDay({ layer, ...id, date: this.date, store });
        source.failedAt = null;
      }
    } catch {
      source.failedAt = Date.now();
    }
    source.loading = null;
    if (isWanted()) this.redraw();
  }
}

function blockIntersects({ z, x, y }: TileId, block: number, bbox: [number, number, number, number]): boolean {
  const size = 1 / 2 ** z;
  const bx = (x + (block % STATS_BLOCKS) / STATS_BLOCKS) * size;
  const by = (y + Math.floor(block / STATS_BLOCKS) / STATS_BLOCKS) * size;
  const span = size / STATS_BLOCKS;
  const mercatorY = (lat: number) => 0.5 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / (2 * Math.PI);
  const west = (bbox[0] + 180) / 360;
  const east = (bbox[2] + 180) / 360;
  return bx <= east && bx + span >= west && by <= mercatorY(bbox[1]) && by + span >= mercatorY(bbox[3]);
}
