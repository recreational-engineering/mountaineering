import { ALPS_WEATHER_BBOX } from '../config/alps';
import { CLOUD_ABOVE_RED_RGBA, CLOUD_CLEAR_GREEN_RGBA } from '../config/scales';
import {
  CLOUD_3D_MAX_ALT_M,
  FIELD_COLS,
  FIELD_ROWS,
  type CloudField,
} from '../data/cloud-field';
import { CLOUD_TILE_MAX_ZOOM, CLOUD_TILE_SIZE, reliefLight } from '../data/cloud-overlay';
import type { DemTile } from '../data/dem';
import {
  CLOUD_BOUNDS,
  CLOUD_ORIGIN_X,
  CLOUD_ORIGIN_Y,
  CLOUD_SHAPE,
  EDGE_DETAIL_MIN_ZOOM,
  HIGH_NOISE_WEIGHTS,
  NOISE_LAYERS,
  NOISE_NORM,
  NOISE_OFFSETS,
} from './cloud-3d-geometry';
import { glslFloat, glslNoiseMatrix, LATITUDE_GLSL } from './cloud-gl';
import { getNoiseValues, NOISE_SIZE } from './cloud-noise';
import { GpuTileLayer, keyOf, type TileId, type Uniforms } from './gpu-tile-layer';

const DEM_MAX_ZOOM = 14;
/** Terrain textures (2 MB each) that stay loaded besides those of the current view. */
const MAX_KEPT_GROUNDS = 24;
/** Terrain that failed to load is asked for again after this time. */
const RETRY_GROUND_MS = 10_000;

const f = glslFloat;
const S = CLOUD_SHAPE;
const B = CLOUD_BOUNDS;
const [, SOUTH, , NORTH] = ALPS_WEATHER_BBOX;
const vec2 = ([a, b]: readonly number[]) => `vec2(${f(a)}, ${f(b)})`;
const color = ([r, g, b]: readonly number[]) => `vec3(${f(r / 255)}, ${f(g / 255)}, ${f(b / 255)})`;
const [N0, N1, N2] = NOISE_LAYERS;
const [H0, H1] = HIGH_NOISE_WEIGHTS;

/** One tile with the northernmost row first. The same formula as `lookUpRow`. Keep the two alike. */
const TILE_FRAGMENT_SRC = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D u_noise;
uniform sampler2D u_low;
uniform sampler2D u_mid;
uniform sampler2D u_ground;  // Altitude in m, relief light
uniform bool u_has_ground;
uniform vec3 u_ground_rect;  // First texel x, y and texels per pixel
uniform vec2 u_origin;       // North-west corner of the tile
uniform float u_step;        // Mercator units per pixel
uniform bool u_edge_detail;
uniform bvec3 u_has;         // Any low, middle, high cloud at all

out vec4 fragColor;
${LATITUDE_GLSL}
float noiseAt(mat2 m, vec2 p, vec2 offset) {
  return textureLod(u_noise, m * p + offset, 0.0).r;
}

float shareOf(float n) {
  return 1.0 / (1.0 + exp(-n * (1.5976 + 0.07056 * n * n)));
}

// Exact, while a texture unit blends in 256 steps only
vec4 bilinear(sampler2D tex, vec2 at) {
  ivec2 last = textureSize(tex, 0) - 1;
  vec2 cell = floor(at);
  vec2 t = at - cell;
  ivec2 a = ivec2(cell);
  ivec2 b = min(a + 1, last);
  return mix(
    mix(texelFetch(tex, a, 0), texelFetch(tex, ivec2(b.x, a.y), 0), t.x),
    mix(texelFetch(tex, ivec2(a.x, b.y), 0), texelFetch(tex, b, 0), t.x),
    t.y);
}

bool isBelow(vec4 cloud, vec2 p, vec2 offset, float groundKm) {
  float cover = cloud.x;
  if (cover <= 0.0) return false;
  float thickness = cloud.z - cloud.y;
  if (groundKm >= cloud.y + thickness * ${f(1 + S.billow * S.billowLimit)}) return false;
  // A closed layer has no gaps, and its top is nowhere below the rim
  if (cover > 0.999999 && groundKm < min(${f(CLOUD_3D_MAX_ALT_M / 1000)}, cloud.y + thickness * ${f(S.rim)})) return true;

  float broad = noiseAt(${glslNoiseMatrix(N0)}, p, offset);
  float single = noiseAt(${glslNoiseMatrix(N1)}, p, offset);
  float edge = u_edge_detail ? noiseAt(${glslNoiseMatrix(N2)}, p, offset) : 0.0;
  float n = (${f(N0.weight)} * broad + ${f(N1.weight)} * single + ${f(N2.weight)} * edge) /
    (u_edge_detail ? ${f(NOISE_NORM.all)} : ${f(NOISE_NORM.withoutEdge)});
  float inside = shareOf(n) - (1.0 - cover);
  if (inside <= 0.0) return false;

  float closed = clamp((cover - ${f(S.closedFrom)}) / ${f(1 - S.closedFrom)}, 0.0, 1.0);
  float rise = min(1.0, (inside + closed * ${f(S.closedThickness)}) / ${f(S.domeWidth)});
  float billow = clamp(${f(S.billowWeights[0])} * single + ${f(S.billowWeights[1])} * edge,
    -${f(S.billowLimit)}, ${f(S.billowLimit)});
  float dome = (1.0 - (1.0 - rise) * (1.0 - rise)) * (1.0 + ${f(S.billow)} * billow);
  return min(${f(CLOUD_3D_MAX_ALT_M / 1000)},
    cloud.y + thickness * (${f(S.rim)} + ${f(1 - S.rim)} * dome)) > groundKm;
}

bool isCovered(vec2 p, float groundKm) {
  float lat = degrees(latitudeOf(p.y));
  vec2 at = vec2((p.x - ${f(B.minX)}) * ${f((FIELD_COLS - 1) / (B.maxX - B.minX))},
    (lat - ${f(SOUTH)}) * ${f((FIELD_ROWS - 1) / (NORTH - SOUTH))});
  at = clamp(at, vec2(0.0), vec2(${f(FIELD_COLS - 1)}, ${f(FIELD_ROWS - 1)}));
  vec4 low = u_has.x || u_has.z ? bilinear(u_low, at) : vec4(0.0);
  if (low.w > 0.0) {
    if (low.w > 0.999999) return true;
    float n = (${f(H0)} * noiseAt(${glslNoiseMatrix(N0)}, p, ${vec2(NOISE_OFFSETS.high)}) +
      ${f(H1)} * noiseAt(${glslNoiseMatrix(N1)}, p, ${vec2(NOISE_OFFSETS.high)})) / ${f(Math.hypot(H0, H1))};
    if (shareOf(n) > 1.0 - low.w) return true;
  }
  if (u_has.x && isBelow(low, p, ${vec2(NOISE_OFFSETS.low)}, groundKm)) return true;
  return u_has.y && isBelow(bilinear(u_mid, at), p, ${vec2(NOISE_OFFSETS.mid)}, groundKm);
}

void main() {
  vec2 p = u_origin + gl_FragCoord.xy * u_step;
  if (p.x < ${f(B.minX)} || p.x > ${f(B.maxX)} || p.y < ${f(B.minY)} || p.y > ${f(B.maxY)}) {
    fragColor = vec4(0.0);
    return;
  }
  // Without terrain every cloud counts as above the ground
  vec2 ground = vec2(-1e6, 1.0);
  if (u_has_ground) {
    vec2 at = u_ground_rect.xy + gl_FragCoord.xy * u_ground_rect.z;
    ground = u_ground_rect.z == 1.0
      ? texelFetch(u_ground, ivec2(at), 0).xy
      : bilinear(u_ground, clamp(at - 0.5, vec2(0.0), vec2(textureSize(u_ground, 0) - 1))).xy;
  }
  vec3 c = isCovered(p, ground.x * 0.001) ? ${color(CLOUD_ABOVE_RED_RGBA)} : ${color(CLOUD_CLEAR_GREEN_RGBA)};
  // Darker away from the sun, paler towards it
  c *= min(1.0, ground.y);
  fragColor = vec4(mix(c, vec3(1.0), max(0.0, ground.y - 1.0)), 1.0);
}
`;

const TILE_UNIFORMS = [
  'u_noise',
  'u_low',
  'u_mid',
  'u_ground',
  'u_has_ground',
  'u_ground_rect',
  'u_origin',
  'u_step',
  'u_edge_detail',
  'u_has',
] as const;

export type LoadDem = (z: number, x: number, y: number) => Promise<DemTile>;

/** Terrain of one DEM tile. `data` waits for its upload; both are null while loading or if it `failedAt` a time. */
interface Ground {
  size: number;
  data: Float32Array | null;
  texture: WebGLTexture | null;
  loading: Promise<void> | null;
  failedAt: number | null;
}

/** The DEM tile below a map tile, and where the map tile starts in it (texel edges) at a given size. */
export function groundTileOf(id: TileId): TileId & { rect: (size: number) => [number, number, number] } {
  const up = Math.max(0, id.z - DEM_MAX_ZOOM);
  const dem = { z: id.z - up, x: id.x >> up, y: id.y >> up };
  const span = 2 ** up;
  return {
    ...dem,
    rect: (size) => [
      (id.x / span - dem.x) * size,
      (id.y / span - dem.y) * size,
      size / (span * CLOUD_TILE_SIZE),
    ],
  };
}

/** Still loading for the first time. After a failure the tile is drawn without terrain. */
const isAwaited = (ground: Ground) => ground.loading !== null && ground.failedAt === null;

/**
 * The red and green ground of `renderCloudTileRgba`, drawn on the GPU, so that the clouds can change
 * with every frame without loading tiles.
 */
export class CloudGroundLayer extends GpuTileLayer {
  private field: CloudField | null = null;
  private fieldDirty = false;
  private has = { low: false, mid: false, high: false };
  private textures: { noise: WebGLTexture; low: WebGLTexture; mid: WebGLTexture } | null = null;
  private readonly grounds = new Map<string, Ground>();

  constructor(private readonly getDem: LoadDem) {
    super({
      id: 'layer-cloud',
      fragmentSrc: TILE_FRAGMENT_SRC,
      uniforms: TILE_UNIFORMS,
      tileSize: CLOUD_TILE_SIZE,
      maxZoom: CLOUD_TILE_MAX_ZOOM,
      opacity: 0.65,
    });
  }

  /** Null frees the tiles and the terrain. */
  setField(field: CloudField | null): void {
    if (this.field === field) return;
    this.field = field;
    this.fieldDirty = field !== null;
    if (field) {
      const any = (values: Float32Array, k: number) => {
        for (let i = k; i < values.length; i += 4) if (values[i] > 0) return true;
        return false;
      };
      this.has = { low: any(field.low, 0), mid: any(field.mid, 0), high: any(field.low, 3) };
    } else {
      this.freeTiles();
    }
    this.redraw();
  }

  /** Null when all tiles in view had their terrain when they were drawn last. Draw again after it resolves. */
  whenLoaded(): Promise<void> | null {
    const loading = new Set<Promise<void>>();
    for (const tile of this.needed) {
      const ground = this.grounds.get(keyOf(groundTileOf(tile.id)));
      if (ground?.loading) loading.add(ground.loading);
    }
    return loading.size > 0 ? Promise.all(loading).then(() => undefined) : null;
  }

  protected isActive(): boolean {
    return this.field !== null;
  }

  protected isAwaited(id: TileId): boolean {
    return isAwaited(this.getGround(groundTileOf(id)));
  }

  protected contentOf(id: TileId): readonly unknown[] {
    const ground = this.getGround(groundTileOf(id));
    return [this.field, ground.data !== null || ground.texture !== null];
  }

  protected beginTiles(gl: WebGL2RenderingContext, u: Uniforms): void {
    if (!this.textures) {
      gl.activeTexture(gl.TEXTURE0);
      // Half floats can always be interpolated
      const noise = this.createTexture(gl, gl.LINEAR, gl.REPEAT);
      this.upload(gl, gl.R16F, gl.RED, NOISE_SIZE, NOISE_SIZE, getNoiseValues());
      this.textures = {
        noise,
        low: this.createTexture(gl, gl.NEAREST),
        mid: this.createTexture(gl, gl.NEAREST),
      };
      this.fieldDirty = true;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.textures.noise);
    for (const [unit, texture, data] of [
      [gl.TEXTURE1, this.textures.low, this.field!.low],
      [gl.TEXTURE2, this.textures.mid, this.field!.mid],
    ] as const) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (this.fieldDirty) this.upload(gl, gl.RGBA32F, gl.RGBA, FIELD_COLS, FIELD_ROWS, data);
    }
    this.fieldDirty = false;

    gl.uniform1i(u.u_noise, 0);
    gl.uniform1i(u.u_low, 1);
    gl.uniform1i(u.u_mid, 2);
    gl.uniform1i(u.u_ground, 3);
    gl.uniform3i(u.u_has, this.has.low ? 1 : 0, this.has.mid ? 1 : 0, this.has.high ? 1 : 0);
  }

  protected bindTile(gl: WebGL2RenderingContext, u: Uniforms, id: TileId): void {
    const source = groundTileOf(id);
    const ground = this.getGround(source);
    gl.activeTexture(gl.TEXTURE3);
    if (ground.data) {
      ground.texture = this.createTexture(gl, gl.NEAREST);
      this.upload(gl, gl.RG32F, gl.RG, ground.size, ground.size, ground.data);
      ground.data = null;
    }
    gl.bindTexture(gl.TEXTURE_2D, ground.texture);
    const { z, x, y } = id;
    gl.uniform1i(u.u_has_ground, ground.texture ? 1 : 0);
    if (ground.texture) gl.uniform3f(u.u_ground_rect, ...source.rect(ground.size));
    gl.uniform2f(u.u_origin, x / 2 ** z - CLOUD_ORIGIN_X, y / 2 ** z - CLOUD_ORIGIN_Y);
    gl.uniform1f(u.u_step, 1 / (2 ** z * CLOUD_TILE_SIZE));
    gl.uniform1i(u.u_edge_detail, z >= EDGE_DETAIL_MIN_ZOOM ? 1 : 0);
  }

  private getGround(source: TileId): Ground {
    const key = keyOf(source);
    const known = this.grounds.get(key);
    if (known) {
      // Most recently used last
      this.grounds.delete(key);
      this.grounds.set(key, known);
      const retry = known.failedAt !== null && !known.loading && Date.now() - known.failedAt > RETRY_GROUND_MS;
      if (!retry) return known;
    }
    const ground: Ground = known ?? { size: 0, data: null, texture: null, loading: null, failedAt: null };
    ground.loading = this.getDem(source.z, source.x, source.y)
      .then((dem) => {
        const light = reliefLight(dem);
        const data = new Float32Array(dem.size * dem.size * 2);
        for (let i = 0; i < light.length; i++) {
          data[i * 2] = dem.elevations[i];
          data[i * 2 + 1] = light[i];
        }
        ground.size = dem.size;
        ground.data = data;
        ground.failedAt = null;
      })
      // Without terrain the overlay stays usable and treats every cloud as above the ground
      .catch(() => {
        ground.failedAt = Date.now();
      })
      .then(() => {
        ground.loading = null;
        if (this.grounds.get(key) === ground) this.redraw();
      });
    this.grounds.set(key, ground);
    return ground;
  }

  protected evict(gl: WebGL2RenderingContext): void {
    if (this.grounds.size <= MAX_KEPT_GROUNDS) return;
    const used = new Set(this.shownIds().map((id) => keyOf(groundTileOf(id))));
    for (const [key, ground] of this.grounds) {
      if (this.grounds.size <= MAX_KEPT_GROUNDS) return;
      if (used.has(key)) continue;
      gl.deleteTexture(ground.texture);
      this.grounds.delete(key);
    }
  }

  protected freeSources(gl: WebGL2RenderingContext | null): void {
    for (const { texture } of this.grounds.values()) gl?.deleteTexture(texture);
    this.grounds.clear();
  }

  protected freeShared(gl: WebGL2RenderingContext | null): void {
    for (const texture of Object.values(this.textures ?? {})) gl?.deleteTexture(texture);
    this.textures = null;
  }
}
