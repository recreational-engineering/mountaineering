import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  CustomTerrainRenderInput,
  Map as MapLibreMap,
} from 'maplibre-gl';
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
import { createProgram, glslFloat, glslNoiseMatrix, LATITUDE_GLSL } from './cloud-gl';
import { getNoiseValues, NOISE_SIZE } from './cloud-noise';

const DEM_MAX_ZOOM = 14;
/** Terrain textures (2 MB each) that stay loaded besides those of the current view. */
const MAX_KEPT_GROUNDS = 24;
/** Terrain that failed to load is asked for again after this time. */
const RETRY_GROUND_MS = 10_000;
/** Width of a tile in the coordinates of MapLibre's tile matrices. */
const TILE_EXTENT = 8192;

const ANISOTROPIC_MIN_PITCH = 20;
const ANISOTROPY = 16;

const f = glslFloat;
const S = CLOUD_SHAPE;
const B = CLOUD_BOUNDS;
const [, SOUTH, , NORTH] = ALPS_WEATHER_BBOX;
const vec2 = ([a, b]: readonly number[]) => `vec2(${f(a)}, ${f(b)})`;
const color = ([r, g, b]: readonly number[]) => `vec3(${f(r / 255)}, ${f(g / 255)}, ${f(b / 255)})`;
const [N0, N1, N2] = NOISE_LAYERS;
const [H0, H1] = HIGH_NOISE_WEIGHTS;

/** Covers the whole framebuffer. */
const TILE_VERTEX_SRC = `#version 300 es
void main() {
  gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0);
}
`;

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

const DRAW_VERTEX_SRC = `#version 300 es
uniform mat4 u_matrix;
uniform vec4 u_rect;  // Tile x, y (south-east positive) and size
uniform vec3 u_part;  // Shown part of the texture: north-west corner and size
out vec2 v_uv;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  v_uv = u_part.xy + corner * u_part.z;
  gl_Position = u_matrix * vec4(u_rect.xy + corner * u_rect.zw, 0.0, 1.0);
}
`;

const DRAW_FRAGMENT_SRC = `#version 300 es
precision highp float;
uniform sampler2D u_tile;
uniform float u_opacity;
in vec2 v_uv;
out vec4 fragColor;
void main() {
  fragColor = texture(u_tile, v_uv) * u_opacity;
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
const DRAW_UNIFORMS = ['u_matrix', 'u_rect', 'u_part', 'u_tile', 'u_opacity'] as const;

type Uniforms<T extends readonly string[]> = Record<T[number], WebGLUniformLocation | null>;

interface Gpu {
  tileProgram: WebGLProgram;
  tileUniforms: Uniforms<typeof TILE_UNIFORMS>;
  drawProgram: WebGLProgram;
  drawUniforms: Uniforms<typeof DRAW_UNIFORMS>;
  framebuffer: WebGLFramebuffer;
  noise: WebGLTexture;
  low: WebGLTexture;
  mid: WebGLTexture;
}

export type LoadDem = (z: number, x: number, y: number) => Promise<DemTile>;

export interface TileId {
  z: number;
  x: number;
  y: number;
}

/** Terrain of one DEM tile. `data` waits for its upload; both are null while loading or if it `failedAt` a time. */
interface Ground {
  size: number;
  data: Float32Array | null;
  texture: WebGLTexture | null;
  loading: Promise<void> | null;
  failedAt: number | null;
}

interface DrawnTile {
  id: TileId;
  texture: WebGLTexture | null;
  /** What the texture shows: the field and whether the terrain was there. */
  field: CloudField | null;
  hadGround: boolean;
  hasMipmaps: boolean;
}

/** A drawn tile, or a part of it, on its place on the map. */
interface PlacedTile {
  tile: DrawnTile;
  area: TileId;
  part: readonly [x: number, y: number, size: number];
  wrap: number;
}

const WHOLE = [0, 0, 1] as const;

const keyOf = ({ z, x, y }: TileId) => `${z}/${x}/${y}`;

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

/**
 * Where `tile` lies in the clip space of `target`, where (-1, -1) is the south-west corner: north-west
 * corner x, y, width and (negative) height. Null when the two do not overlap.
 */
export function rectInTile(tile: TileId, target: TileId): [number, number, number, number] | null {
  const size = 2 ** (target.z - tile.z);
  const x = tile.x * size - target.x;
  const y = tile.y * size - target.y;
  if (x >= 1 || y >= 1 || x + size <= 0 || y + size <= 0) return null;
  return [x * 2 - 1, 1 - y * 2, size * 2, -size * 2];
}

/** Where `tile` lies inside `ancestor`, as a share of its size. Null when it does not. */
export function partOfTile(tile: TileId, ancestor: TileId): readonly [number, number, number] | null {
  const up = tile.z - ancestor.z;
  if (up < 0 || tile.x >> up !== ancestor.x || tile.y >> up !== ancestor.y) return null;
  const size = 1 / 2 ** up;
  return [tile.x * size - ancestor.x, tile.y * size - ancestor.y, size];
}

/**
 * What to show in the place of a tile whose terrain is still loading: a part of the drawn tile
 * around it, or else the drawn tiles inside it. Never two on top of each other.
 */
export function findStandIns<T extends { id: TileId }>(
  id: TileId,
  drawn: readonly T[]
): Array<{ tile: T; area: TileId; part: readonly [number, number, number] }> {
  const fineFirst = [...drawn].sort((a, b) => b.id.z - a.id.z);
  for (const tile of fineFirst) {
    const part = partOfTile(id, tile.id);
    if (part) return [{ tile, area: id, part }];
  }
  const inside: T[] = [];
  for (const tile of fineFirst.reverse()) {
    if (partOfTile(tile.id, id) && !inside.some((t) => partOfTile(tile.id, t.id))) inside.push(tile);
  }
  return inside.map((tile) => ({ tile, area: tile.id, part: WHOLE }));
}

/** False for tiles that lie entirely outside the area with a forecast. */
export function hasForecast({ z, x, y }: TileId): boolean {
  const size = 1 / 2 ** z;
  const west = x * size - CLOUD_ORIGIN_X;
  const north = y * size - CLOUD_ORIGIN_Y;
  return west < B.maxX && west + size > B.minX && north < B.maxY && north + size > B.minY;
}

/** Still loading for the first time. After a failure the tile is drawn without terrain. */
const isAwaited = (ground: Ground) => ground.loading !== null && ground.failedAt === null;

const IDENTITY = Float32Array.from({ length: 16 }, (_, i) => (i % 5 === 0 ? 1 : 0));

/**
 * The red and green ground of `renderCloudTileRgba`, drawn on the GPU, so that the clouds can change
 * with every frame without loading tiles. `prerender` draws the tiles that a raster layer would show,
 * and both render methods then only place them on the map.
 */
export class CloudGroundLayer implements CustomLayerInterface {
  readonly id = 'layer-cloud';
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  terrainTileRevision = 0;

  private map: MapLibreMap | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private gpu: Gpu | null = null;
  private field: CloudField | null = null;
  private fieldDirty = false;
  private has = { low: false, mid: false, high: false };
  private opacity = 0.65;
  private tiles = new Map<string, DrawnTile>();
  /** Tiles that cover the view. */
  private needed: DrawnTile[] = [];
  private visible: PlacedTile[] = [];
  private readonly grounds = new Map<string, Ground>();

  constructor(private readonly getDem: LoadDem) {}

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

  setOpacity(opacity: number): void {
    const clamped = Math.max(0, Math.min(1, opacity));
    if (this.opacity === clamped) return;
    this.opacity = clamped;
    this.redraw();
  }

  /** Null when all tiles in view had their terrain when they were drawn last. Draw again after it resolves. */
  whenGroundLoaded(): Promise<void> | null {
    const loading = new Set<Promise<void>>();
    for (const tile of this.needed) {
      const ground = this.grounds.get(keyOf(groundTileOf(tile.id)));
      if (ground?.loading) loading.add(ground.loading);
    }
    return loading.size > 0 ? Promise.all(loading).then(() => undefined) : null;
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.gl = gl;
    const canvas = map.getCanvas();
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.redraw);
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    const canvas = map.getCanvas();
    canvas.removeEventListener('webglcontextlost', this.onContextLost);
    canvas.removeEventListener('webglcontextrestored', this.redraw);
    this.freeTiles();
    if (this.gpu) {
      gl.deleteProgram(this.gpu.tileProgram);
      gl.deleteProgram(this.gpu.drawProgram);
      gl.deleteFramebuffer(this.gpu.framebuffer);
      for (const texture of [this.gpu.noise, this.gpu.low, this.gpu.mid]) gl.deleteTexture(texture);
      this.gpu = null;
    }
    this.fieldDirty = this.field !== null;
    this.map = null;
    this.gl = null;
  }

  /** Draws the tiles in view whose clouds or terrain changed. */
  prerender(gl: WebGL2RenderingContext): void {
    const { map, field } = this;
    if (!map || !field || this.opacity <= 0) return;
    if (!this.initGpu(gl) || !this.gpu) return;
    const { gpu } = this;
    this.selectTiles(map);

    gl.bindVertexArray(null); // Never mutate a MapLibre VAO
    const useMipmaps = !map.getTerrain();
    let begun = false;
    for (const tile of this.tiles.values()) {
      const source = groundTileOf(tile.id);
      const ground = this.getGround(source);
      if (!tile.texture && isAwaited(ground)) continue;
      const hasGround = ground.data !== null || ground.texture !== null;
      const isCurrent = tile.texture && tile.field === field && tile.hadGround === hasGround;
      if (isCurrent && (tile.hasMipmaps || !useMipmaps)) continue;

      if (!begun) {
        this.beginTiles(gl, gpu, field);
        begun = true;
      }
      if (ground.data) {
        ground.texture = this.createTexture(gl, gl.NEAREST);
        this.upload(gl, gl.RG32F, gl.RG, ground.size, ground.size, ground.data);
        ground.data = null;
      }
      gl.activeTexture(gl.TEXTURE4);
      if (!tile.texture) {
        tile.texture = this.createTexture(gl, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, CLOUD_TILE_SIZE, CLOUD_TILE_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tile.texture, 0);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, ground.texture);

      const { z, x, y } = tile.id;
      const u = gpu.tileUniforms;
      gl.uniform1i(u.u_has_ground, hasGround ? 1 : 0);
      if (hasGround) gl.uniform3f(u.u_ground_rect, ...source.rect(ground.size));
      gl.uniform2f(u.u_origin, x / 2 ** z - CLOUD_ORIGIN_X, y / 2 ** z - CLOUD_ORIGIN_Y);
      gl.uniform1f(u.u_step, 1 / (2 ** z * CLOUD_TILE_SIZE));
      gl.uniform1i(u.u_edge_detail, z >= EDGE_DETAIL_MIN_ZOOM ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      if (useMipmaps) {
        gl.activeTexture(gl.TEXTURE4);
        gl.bindTexture(gl.TEXTURE_2D, tile.texture);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_NEAREST);
      }
      tile.field = field;
      tile.hadGround = hasGround;
      tile.hasMipmaps = useMipmaps;
    }
    if (begun) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.unbindTextures(gl);
    }
    this.evictGrounds(gl);
  }

  renderToTerrainTile(gl: WebGL2RenderingContext, { tileID }: CustomTerrainRenderInput): void {
    if (!this.beginDraw(gl)) return;
    gl.uniformMatrix4fv(this.gpu!.drawUniforms.u_matrix, false, IDENTITY);
    for (const placed of this.visible) {
      const rect = placed.wrap === (tileID.wrap ?? 0) ? rectInTile(placed.area, tileID.canonical) : null;
      if (rect) this.drawTile(gl, placed, rect);
    }
    this.unbindTextures(gl);
  }

  /** The flat map. With terrain, MapLibre calls `renderToTerrainTile` instead. */
  render(gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (!this.beginDraw(gl)) return;
    // Keeps the edges sharp on a tilted map, like MapLibre does for its raster layers
    const anisotropic =
      (this.map?.getPitch() ?? 0) > ANISOTROPIC_MIN_PITCH ? gl.getExtension('EXT_texture_filter_anisotropic') : null;
    for (const placed of this.visible) {
      const { tile, area, wrap } = placed;
      if (anisotropic && tile.texture) {
        gl.bindTexture(gl.TEXTURE_2D, tile.texture);
        gl.texParameterf(gl.TEXTURE_2D, anisotropic.TEXTURE_MAX_ANISOTROPY_EXT, ANISOTROPY);
      }
      const { mainMatrix } = options.getProjectionData({
        tileID: { canonical: area, wrap },
        aligned: !this.map?.isMoving(),
      });
      gl.uniformMatrix4fv(this.gpu!.drawUniforms.u_matrix, false, mainMatrix as Float32Array);
      this.drawTile(gl, placed, [0, 0, TILE_EXTENT, TILE_EXTENT]);
    }
    this.unbindTextures(gl);
  }

  private readonly onContextLost = (): void => {
    this.gpu = null;
    this.tiles.clear();
    this.needed = [];
    this.visible = [];
    this.grounds.clear();
    this.fieldDirty = this.field !== null;
  };

  private readonly redraw = (): void => {
    this.terrainTileRevision += 1;
    this.map?.triggerRepaint();
  };

  /** The tiles that a raster source would show in this view. */
  private selectTiles(map: MapLibreMap): void {
    const options = {
      tileSize: CLOUD_TILE_SIZE,
      maxzoom: CLOUD_TILE_MAX_ZOOM,
      roundZoom: true,
      // Not in the public type. MapLibre's own sources pass it, so that no slope in view is missed.
      terrain: map.terrain,
    };
    const old = this.tiles;
    this.tiles = new Map();
    this.needed = [];
    this.visible = [];
    const drawn = [...old.values()].filter((tile) => tile.texture);
    let changed = false;
    for (const { canonical, wrap } of map.coveringTiles(options)) {
      const { z, x, y } = canonical;
      if (!hasForecast(canonical)) continue;
      const key = keyOf(canonical);
      let tile = this.tiles.get(key) ?? old.get(key);
      if (!tile) {
        tile = { id: { z, x, y }, texture: null, field: null, hadGround: false, hasMipmaps: false };
        changed = true;
      }
      this.tiles.set(key, tile);
      this.needed.push(tile);
      if (tile.texture || !isAwaited(this.getGround(groundTileOf(tile.id)))) {
        this.visible.push({ tile, area: tile.id, part: WHOLE, wrap });
        continue;
      }
      // Until its terrain is there, the tiles of the view before stay up in its place
      for (const standIn of findStandIns(tile.id, drawn)) {
        this.tiles.set(keyOf(standIn.tile.id), standIn.tile);
        this.visible.push({ ...standIn, wrap });
      }
    }
    for (const [key, tile] of old) {
      if (this.tiles.has(key)) continue;
      this.gl?.deleteTexture(tile.texture);
      changed = true;
    }
    // The terrain tiles keep what was drawn into them until the revision changes
    if (changed) this.redraw();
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

  private evictGrounds(gl: WebGL2RenderingContext): void {
    if (this.grounds.size <= MAX_KEPT_GROUNDS) return;
    const used = new Set([...this.tiles.values()].map(({ id }) => keyOf(groundTileOf(id))));
    for (const [key, ground] of this.grounds) {
      if (this.grounds.size <= MAX_KEPT_GROUNDS) return;
      if (used.has(key)) continue;
      gl.deleteTexture(ground.texture);
      this.grounds.delete(key);
    }
  }

  private freeTiles(): void {
    for (const { texture } of [...this.tiles.values(), ...this.grounds.values()]) this.gl?.deleteTexture(texture);
    this.tiles.clear();
    this.needed = [];
    this.visible = [];
    this.grounds.clear();
  }

  private initGpu(gl: WebGL2RenderingContext): boolean {
    if (this.gpu) return true;
    const tileProgram = createProgram(gl, TILE_VERTEX_SRC, TILE_FRAGMENT_SRC, this.id);
    const drawProgram = createProgram(gl, DRAW_VERTEX_SRC, DRAW_FRAGMENT_SRC, this.id);
    if (!tileProgram || !drawProgram) {
      gl.deleteProgram(tileProgram);
      gl.deleteProgram(drawProgram);
      return false;
    }
    const locate = <T extends readonly string[]>(program: WebGLProgram, names: T) =>
      Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(program, n)])) as Uniforms<T>;

    gl.activeTexture(gl.TEXTURE0);
    // Half floats can always be interpolated
    const noise = this.createTexture(gl, gl.LINEAR, gl.REPEAT);
    this.upload(gl, gl.R16F, gl.RED, NOISE_SIZE, NOISE_SIZE, getNoiseValues());
    const fieldTexture = () => {
      const texture = this.createTexture(gl, gl.NEAREST);
      this.upload(gl, gl.RGBA32F, gl.RGBA, FIELD_COLS, FIELD_ROWS, null);
      return texture;
    };
    this.gpu = {
      tileProgram,
      tileUniforms: locate(tileProgram, TILE_UNIFORMS),
      drawProgram,
      drawUniforms: locate(drawProgram, DRAW_UNIFORMS),
      framebuffer: gl.createFramebuffer(),
      noise,
      low: fieldTexture(),
      mid: fieldTexture(),
    };
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.fieldDirty = true;
    return true;
  }

  private createTexture(gl: WebGL2RenderingContext, filter: number, wrap: number = gl.CLAMP_TO_EDGE): WebGLTexture {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    return texture;
  }

  private upload(
    gl: WebGL2RenderingContext,
    internalFormat: number,
    format: number,
    width: number,
    height: number,
    data: Float32Array | null
  ): void {
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    // MapLibre tracks these and sets them before its own uploads
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, gl.FLOAT, data);
  }

  private beginTiles(gl: WebGL2RenderingContext, gpu: Gpu, field: CloudField): void {
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gpu.noise);
    for (const [unit, texture, data] of [
      [gl.TEXTURE1, gpu.low, field.low],
      [gl.TEXTURE2, gpu.mid, field.mid],
    ] as const) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (this.fieldDirty) this.upload(gl, gl.RGBA32F, gl.RGBA, FIELD_COLS, FIELD_ROWS, data);
    }
    this.fieldDirty = false;

    gl.useProgram(gpu.tileProgram);
    const u = gpu.tileUniforms;
    gl.uniform1i(u.u_noise, 0);
    gl.uniform1i(u.u_low, 1);
    gl.uniform1i(u.u_mid, 2);
    gl.uniform1i(u.u_ground, 3);
    gl.uniform3i(u.u_has, this.has.low ? 1 : 0, this.has.mid ? 1 : 0, this.has.high ? 1 : 0);

    gl.bindFramebuffer(gl.FRAMEBUFFER, gpu.framebuffer);
    gl.viewport(0, 0, CLOUD_TILE_SIZE, CLOUD_TILE_SIZE);
    gl.colorMask(true, true, true, true);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
    // Uploads of terrain go to this unit
    gl.activeTexture(gl.TEXTURE3);
  }

  private beginDraw(gl: WebGL2RenderingContext): boolean {
    if (!this.field || !this.gpu || this.opacity <= 0 || this.visible.length === 0) return false;
    gl.bindVertexArray(null);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.gpu.drawProgram);
    gl.uniform1i(this.gpu.drawUniforms.u_tile, 0);
    gl.uniform1f(this.gpu.drawUniforms.u_opacity, this.opacity);
    gl.activeTexture(gl.TEXTURE0);
    return true;
  }

  private drawTile(
    gl: WebGL2RenderingContext,
    { tile, part }: PlacedTile,
    rect: [number, number, number, number]
  ): void {
    if (!tile.texture) return;
    gl.bindTexture(gl.TEXTURE_2D, tile.texture);
    gl.uniform4f(this.gpu!.drawUniforms.u_rect, ...rect);
    gl.uniform3f(this.gpu!.drawUniforms.u_part, ...part);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private unbindTextures(gl: WebGL2RenderingContext): void {
    for (let unit = 4; unit >= 0; unit--) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }
}
