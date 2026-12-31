import { SHADOW_RGBA, SUN_RGBA } from '../config/scales';
import { sliderTimeToUtc, sunPointAt, type SunPoint } from '../data/sun';
import {
  CURVATURE,
  FINEST_M,
  HIDDEN_SHIFT,
  HIDDEN_SPREAD,
  MAX_STEPS,
  STEP_SHARE,
  SUN_MAX_ZOOM,
  SUN_RADIUS,
  SUN_TILE_SIZE,
  type ShadowTerrain,
  type ShadowTerrainLoader,
  type ShadowWindow,
} from '../data/sun-shadow';
import { glslFloat } from './cloud-gl';
import { GpuTileLayer, keyOf, type TileId, type Uniforms } from './gpu-tile-layer';

/** Tiles that stay loaded besides those of the current view. */
const MAX_KEPT_SOURCES = 8;
/** Terrain that failed to load is asked for again after this time. */
const RETRY_MS = 10_000;
const MAX_WINDOWS = 3;

const f = glslFloat;
const color = (rgba: readonly number[]) => `vec4(${rgba.map((c) => f(c / 255)).join(', ')})`;

/** The same steps as `sunShareAt`. Keep them alike. */
const FRAGMENT_SRC = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D u_near;
uniform sampler2D u_mid;
uniform sampler2D u_far;
uniform vec4 u_windows[${MAX_WINDOWS}];  // Position of the tile's corner in the window, window pixels per tile pixel, reach in m
uniform int u_count;
uniform vec3 u_tile;       // North-west corner of the tile and size of a pixel, 0 to 1 over the world
uniform vec2 u_sun;        // Where the sun stands straight above, in radians
uniform float u_meters;    // Per pixel of the tile
uniform float u_step;      // Metres per pixel of the near terrain
uniform float u_highest;   // Altitude in m that no terrain around exceeds

out vec4 fragColor;

const float PI = 3.141592653589793;

float bilinear(sampler2D heights, vec2 at) {
  ivec2 size = textureSize(heights, 0);
  at = clamp(at - 0.5, vec2(0.0), vec2(size) - 1.001);
  ivec2 cell = ivec2(at);
  vec2 t = at - vec2(cell);
  float a = texelFetch(heights, cell, 0).r;
  float b = texelFetch(heights, cell + ivec2(1, 0), 0).r;
  float c = texelFetch(heights, cell + ivec2(0, 1), 0).r;
  float d = texelFetch(heights, cell + ivec2(1, 1), 0).r;
  return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
}

float heightAt(int level, vec2 pixel) {
  vec2 at = u_windows[level].xy + pixel * u_windows[level].z;
  if (level == 0) return bilinear(u_near, at);
  return level == 1 ? bilinear(u_mid, at) : bilinear(u_far, at);
}

float sunShare(vec2 pixel) {
  vec2 world = u_tile.xy + pixel * u_tile.z;
  float n = PI * (1.0 - 2.0 * world.y);
  float lat = atan(0.5 * (exp(n) - exp(-n)));
  float h = (world.x * 2.0 - 1.0) * PI - u_sun.x;
  float up = sin(lat) * sin(u_sun.y) + cos(lat) * cos(u_sun.y) * cos(h);
  vec2 dir = vec2(-cos(u_sun.y) * sin(h), cos(lat) * sin(u_sun.y) - sin(lat) * cos(u_sun.y) * cos(h));
  float flatPart = max(1e-6, length(dir));
  float height = atan(up, flatPart);
  float deg = max(-1.0, degrees(height));
  height += radians(0.017) / tan(radians(deg + 10.3 / (deg + 5.11)));
  if (height <= -${f(SUN_RADIUS)}) return 0.0;
  float tanHeight = tan(height);
  // Pixels per metre towards the sun, with south down
  vec2 stepPx = vec2(dir.x, -dir.y) / (flatPart * u_meters);
  float ground = heightAt(0, pixel);
  vec2 windowPx = vec2(1.0 / u_windows[0].z, 0.0);
  float slope = length(vec2(
    heightAt(0, pixel + windowPx.xy) - heightAt(0, pixel - windowPx.xy),
    heightAt(0, pixel + windowPx.yx) - heightAt(0, pixel - windowPx.yx)
  )) / (2.0 * u_step);
  float hidden = max(0.0, log2(u_step / ${f(FINEST_M)})) * slope;
  float from = ${f(HIDDEN_SHIFT)} * hidden;
  float soft = ${f(SUN_RADIUS)} + ${f(HIDDEN_SPREAD)} * hidden;
  float least = height;
  float d = u_step;
  int level = 0;
  for (int i = 0; i < ${MAX_STEPS}; i++) {
    while (level < u_count && d > u_windows[level].w) level++;
    if (level >= u_count) break;
    float ray = ground + d * tanHeight + d * d * ${f(CURVATURE)};
    if (ray > u_highest + d * (from + soft)) break;
    least = min(least, (ray - heightAt(level, pixel + stepPx * d)) / d);
    if (least <= from - soft) return 0.0;
    d += max(u_step, d * ${f(STEP_SHARE)});
  }
  return smoothstep(from - soft, from + soft, least);
}

void main() {
  vec2 corner = floor(gl_FragCoord.xy);
  float share = 0.25 * (sunShare(corner + 0.25) + sunShare(corner + vec2(0.75, 0.25)) +
    sunShare(corner + vec2(0.25, 0.75)) + sunShare(corner + 0.75));
  vec4 c = mix(${color(SHADOW_RGBA)}, ${color(SUN_RGBA)}, share);
  fragColor = vec4(c.rgb * c.a, c.a);
}
`;

const SAMPLERS = ['u_near', 'u_mid', 'u_far'] as const;
const UNIFORMS = [...SAMPLERS, 'u_windows', 'u_count', 'u_tile', 'u_sun', 'u_meters', 'u_step', 'u_highest'] as const;

interface Source {
  terrain: ShadowTerrain | null;
  loading: Promise<void> | null;
  failedAt: number | null;
}

/**
 * Sunlit ground and the shadows of the mountains at any moment, for a clear sky. Computed from the
 * terrain on the graphics chip, so moving through the day loads nothing.
 */
export class SunGroundLayer extends GpuTileLayer {
  private shown = false;
  private sun: SunPoint | null = null;
  private readonly tileSources = new Map<string, Source>();
  /** Several tiles share the windows for terrain further away. */
  private readonly textures = new Map<ShadowWindow, WebGLTexture>();

  constructor(private readonly loader: ShadowTerrainLoader) {
    super({
      id: 'layer-sun',
      fragmentSrc: FRAGMENT_SRC,
      uniforms: UNIFORMS,
      tileSize: SUN_TILE_SIZE,
      maxZoom: SUN_MAX_ZOOM,
      opacity: 0.8,
    });
  }

  /** A hidden layer holds no terrain. */
  setVisible(visible: boolean): void {
    if (this.shown === visible) return;
    this.shown = visible;
    if (!visible) this.freeTiles();
    this.redraw();
  }

  /** Shows a moment of a day, also between full hours. */
  setTime(date: string, hour: number): void {
    const sun = sunPointAt(sliderTimeToUtc(date, hour));
    if (this.sun?.lng === sun.lng && this.sun.lat === sun.lat) return;
    this.sun = sun;
    if (this.shown) this.redraw();
  }

  whenLoaded(): Promise<void> | null {
    const loading = this.needed.flatMap(({ id }) => this.tileSources.get(keyOf(id))?.loading ?? []);
    return loading.length > 0 ? Promise.all(loading).then(() => undefined) : null;
  }

  protected isActive(): boolean {
    return this.shown && this.sun !== null;
  }

  protected isAwaited(id: TileId): boolean {
    const source = this.getSource(id);
    return !source.terrain && source.failedAt === null;
  }

  protected contentOf(id: TileId): readonly unknown[] | null {
    const { terrain } = this.getSource(id);
    return terrain && [terrain, this.sun];
  }

  protected beginTiles(gl: WebGL2RenderingContext, u: Uniforms): void {
    SAMPLERS.forEach((name, unit) => gl.uniform1i(u[name], unit));
    gl.uniform2f(u.u_sun, this.sun!.lng, this.sun!.lat);
  }

  protected bindTile(gl: WebGL2RenderingContext, u: Uniforms, id: TileId): void {
    const { windows, highestM } = this.getSource(id).terrain!;
    const placed = new Float32Array(MAX_WINDOWS * 4);
    for (let i = 0; i < MAX_WINDOWS; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      // Every sampler needs a texture, also those that are not read
      const w = windows[Math.min(i, windows.length - 1)];
      let texture = this.textures.get(w);
      if (!texture) {
        texture = this.createTexture(gl, gl.NEAREST);
        this.upload(gl, gl.R32F, gl.RED, w.width, w.width, w.elevations);
        this.textures.set(w, texture);
      }
      gl.bindTexture(gl.TEXTURE_2D, texture);
      const scale = 2 ** (w.z - id.z);
      placed.set(
        [id.x * SUN_TILE_SIZE * scale - w.x0, id.y * SUN_TILE_SIZE * scale - w.y0, scale, w.reachM],
        i * 4
      );
    }
    gl.uniform4fv(u.u_windows, placed);
    gl.uniform1i(u.u_count, windows.length);
    const size = 1 / 2 ** id.z;
    gl.uniform3f(u.u_tile, id.x * size, id.y * size, size / SUN_TILE_SIZE);
    gl.uniform1f(u.u_meters, windows[0].metersPerPixel * 2 ** (windows[0].z - id.z));
    gl.uniform1f(u.u_step, windows[0].metersPerPixel);
    gl.uniform1f(u.u_highest, highestM);
  }

  protected evict(gl: WebGL2RenderingContext): void {
    const shown = new Set(this.shownIds().map(keyOf));
    let spare = this.tileSources.size - shown.size - MAX_KEPT_SOURCES;
    let dropped = false;
    for (const key of this.tileSources.keys()) {
      if (spare <= 0) break;
      if (shown.has(key)) continue;
      this.tileSources.delete(key);
      dropped = true;
      spare--;
    }
    if (!dropped) return;
    const used = new Set([...this.tileSources.values()].flatMap((s) => s.terrain?.windows ?? []));
    for (const [w, texture] of this.textures) {
      if (used.has(w)) continue;
      gl.deleteTexture(texture);
      this.textures.delete(w);
    }
  }

  protected freeSources(gl: WebGL2RenderingContext | null): void {
    for (const texture of this.textures.values()) gl?.deleteTexture(texture);
    this.textures.clear();
    this.tileSources.clear();
  }

  protected freeShared(): void {}

  /** The terrain of a tile. Starts loading it when it is missing. */
  private getSource(id: TileId): Source {
    const key = keyOf(id);
    const source = this.tileSources.get(key) ?? { terrain: null, loading: null, failedAt: null };
    // Most recently used last
    this.tileSources.delete(key);
    this.tileSources.set(key, source);
    const mayTry = source.failedAt === null || Date.now() - source.failedAt > RETRY_MS;
    if (!source.terrain && !source.loading && mayTry) source.loading = this.load(id, key, source);
    return source;
  }

  private async load(id: TileId, key: string, source: Source): Promise<void> {
    try {
      source.terrain = await this.loader.load(id.z, id.x, id.y);
      source.failedAt = null;
    } catch {
      source.failedAt = Date.now();
    }
    source.loading = null;
    if (this.tileSources.get(key) === source) this.redraw();
  }
}
