import type {
  CustomLayerInterface,
  CustomRenderMethodInput,
  CustomTerrainRenderInput,
  Map as MapLibreMap,
} from 'maplibre-gl';
import { CLOUD_BOUNDS, CLOUD_ORIGIN_X, CLOUD_ORIGIN_Y } from './cloud-3d-geometry';
import { createProgram } from './cloud-gl';

/** Width of a tile in the coordinates of MapLibre's tile matrices. */
const TILE_EXTENT = 8192;
const ANISOTROPIC_MIN_PITCH = 20;
const ANISOTROPY = 16;
/** The texture unit of the tile that is drawn. Subclasses use the ones below. */
const TARGET_UNIT = 4;
const B = CLOUD_BOUNDS;

/** Covers the whole framebuffer. */
const TILE_VERTEX_SRC = `#version 300 es
void main() {
  gl_Position = vec4(vec2(gl_VertexID & 1, gl_VertexID >> 1) * 4.0 - 1.0, 0.0, 1.0);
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

const DRAW_UNIFORMS = ['u_matrix', 'u_rect', 'u_part', 'u_tile', 'u_opacity'] as const;

export type Uniforms = Record<string, WebGLUniformLocation | null>;

interface Gpu {
  tileProgram: WebGLProgram;
  tileUniforms: Uniforms;
  drawProgram: WebGLProgram;
  drawUniforms: Uniforms;
  framebuffer: WebGLFramebuffer;
}

export interface TileId {
  z: number;
  x: number;
  y: number;
}

interface DrawnTile {
  id: TileId;
  texture: WebGLTexture | null;
  /** What the texture shows, see `contentOf`. */
  content: readonly unknown[];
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

export const keyOf = ({ z, x, y }: TileId) => `${z}/${x}/${y}`;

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

const IDENTITY = Float32Array.from({ length: 16 }, (_, i) => (i % 5 === 0 ? 1 : 0));

export interface GpuTileOptions {
  id: string;
  /** Colors one tile, its northernmost row first at `gl_FragCoord.y` 0. Premultiplied alpha. */
  fragmentSrc: string;
  uniforms: readonly string[];
  tileSize: number;
  maxZoom: number;
  opacity: number;
}

/**
 * A flat overlay whose tiles are drawn on the GPU, so that it can change with every frame without
 * loading tiles. `prerender` draws the tiles that a raster layer would show, and both render methods
 * then only place them on the map. Subclasses provide what the tiles are drawn from.
 */
export abstract class GpuTileLayer implements CustomLayerInterface {
  readonly id: string;
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;
  terrainTileRevision = 0;

  private map: MapLibreMap | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private gpu: Gpu | null = null;
  private opacity: number;
  private tiles = new Map<string, DrawnTile>();
  /** Tiles that cover the view. */
  protected needed: Array<{ readonly id: TileId }> = [];
  private visible: PlacedTile[] = [];

  constructor(private readonly options: GpuTileOptions) {
    this.id = options.id;
    this.opacity = options.opacity;
  }

  /** Null when nothing in view is still loading. Draw again after it resolves. */
  abstract whenLoaded(): Promise<void> | null;
  /** False while there is nothing to show. */
  protected abstract isActive(): boolean;
  /** The tile cannot be drawn yet. Drawn tiles of the view before stay up in its place. */
  protected abstract isAwaited(id: TileId): boolean;
  /** The tile is drawn again when one of these changes. Null leaves it as it is. */
  protected abstract contentOf(id: TileId): readonly unknown[] | null;
  /** Binds and uploads what all tiles share. The tile program is in use. */
  protected abstract beginTiles(gl: WebGL2RenderingContext, u: Uniforms): void;
  protected abstract bindTile(gl: WebGL2RenderingContext, u: Uniforms, id: TileId): void;
  /** Frees sources that have not been used for long. */
  protected abstract evict(gl: WebGL2RenderingContext): void;
  /** Frees all sources of tiles. Without a context there is nothing to delete. */
  protected abstract freeSources(gl: WebGL2RenderingContext | null): void;
  protected abstract freeShared(gl: WebGL2RenderingContext | null): void;

  setOpacity(opacity: number): void {
    const clamped = Math.max(0, Math.min(1, opacity));
    if (this.opacity === clamped) return;
    this.opacity = clamped;
    this.redraw();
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
    this.freeShared(gl);
    if (this.gpu) {
      gl.deleteProgram(this.gpu.tileProgram);
      gl.deleteProgram(this.gpu.drawProgram);
      gl.deleteFramebuffer(this.gpu.framebuffer);
      this.gpu = null;
    }
    this.map = null;
    this.gl = null;
  }

  /** Draws the tiles in view whose content changed. */
  prerender(gl: WebGL2RenderingContext): void {
    const { map } = this;
    if (!map || !this.isActive() || this.opacity <= 0) return;
    if (!this.initGpu(gl) || !this.gpu) return;
    const { gpu } = this;
    this.selectTiles(map);

    gl.bindVertexArray(null); // Never mutate a MapLibre VAO
    const useMipmaps = !map.getTerrain();
    let begun = false;
    for (const tile of this.tiles.values()) {
      const content = this.contentOf(tile.id);
      if (!content || (!tile.texture && this.isAwaited(tile.id))) continue;
      const isCurrent = tile.texture && content.every((part, i) => part === tile.content[i]);
      if (isCurrent && (tile.hasMipmaps || !useMipmaps)) continue;

      if (!begun) {
        this.beginTarget(gl, gpu);
        begun = true;
      }
      gl.activeTexture(gl.TEXTURE0 + TARGET_UNIT);
      if (!tile.texture) {
        const size = this.options.tileSize;
        tile.texture = this.createTexture(gl, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      }
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tile.texture, 0);
      // The target must not stay bound while it is drawn to
      gl.bindTexture(gl.TEXTURE_2D, null);
      this.bindTile(gl, gpu.tileUniforms, tile.id);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      if (useMipmaps) {
        gl.activeTexture(gl.TEXTURE0 + TARGET_UNIT);
        gl.bindTexture(gl.TEXTURE_2D, tile.texture);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_NEAREST);
      }
      tile.content = content;
      tile.hasMipmaps = useMipmaps;
    }
    if (begun) {
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this.unbindTextures(gl);
    }
    this.evict(gl);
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
    this.gl = null;
    this.freeTiles();
    this.freeShared(null);
  };

  protected readonly redraw = (): void => {
    this.terrainTileRevision += 1;
    this.map?.triggerRepaint();
  };

  /** The tiles that a raster source would show in this view. */
  private selectTiles(map: MapLibreMap): void {
    const options = {
      tileSize: this.options.tileSize,
      maxzoom: this.options.maxZoom,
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
        tile = { id: { z, x, y }, texture: null, content: [], hasMipmaps: false };
        changed = true;
      }
      this.tiles.set(key, tile);
      this.needed.push(tile);
      if (tile.texture || !this.isAwaited(tile.id)) {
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

  /** All tiles in use, including those that stand in for others. */
  protected shownIds(): TileId[] {
    return [...this.tiles.values()].map((tile) => tile.id);
  }

  protected freeTiles(): void {
    for (const { texture } of this.tiles.values()) this.gl?.deleteTexture(texture);
    this.tiles.clear();
    this.needed = [];
    this.visible = [];
    this.freeSources(this.gl);
  }

  private initGpu(gl: WebGL2RenderingContext): boolean {
    if (this.gpu) return true;
    this.gl = gl;
    const tileProgram = createProgram(gl, TILE_VERTEX_SRC, this.options.fragmentSrc, this.id);
    const drawProgram = createProgram(gl, DRAW_VERTEX_SRC, DRAW_FRAGMENT_SRC, this.id);
    if (!tileProgram || !drawProgram) {
      gl.deleteProgram(tileProgram);
      gl.deleteProgram(drawProgram);
      return false;
    }
    const locate = (program: WebGLProgram, names: readonly string[]): Uniforms =>
      Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(program, n)]));
    this.gpu = {
      tileProgram,
      tileUniforms: locate(tileProgram, this.options.uniforms),
      drawProgram,
      drawUniforms: locate(drawProgram, DRAW_UNIFORMS),
      framebuffer: gl.createFramebuffer(),
    };
    return true;
  }

  protected createTexture(gl: WebGL2RenderingContext, filter: number, wrap: number = gl.CLAMP_TO_EDGE): WebGLTexture {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    return texture;
  }

  protected prepareUpload(gl: WebGL2RenderingContext): void {
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    // MapLibre tracks these and sets them before its own uploads
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  }

  protected upload(
    gl: WebGL2RenderingContext,
    internalFormat: number,
    format: number,
    width: number,
    height: number,
    data: Float32Array | null
  ): void {
    this.prepareUpload(gl);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, gl.FLOAT, data);
  }

  private beginTarget(gl: WebGL2RenderingContext, gpu: Gpu): void {
    gl.useProgram(gpu.tileProgram);
    this.beginTiles(gl, gpu.tileUniforms);
    gl.bindFramebuffer(gl.FRAMEBUFFER, gpu.framebuffer);
    gl.viewport(0, 0, this.options.tileSize, this.options.tileSize);
    gl.colorMask(true, true, true, true);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.CULL_FACE);
  }

  private beginDraw(gl: WebGL2RenderingContext): boolean {
    if (!this.isActive() || !this.gpu || this.opacity <= 0 || this.visible.length === 0) return false;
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
    for (let unit = TARGET_UNIT; unit >= 0; unit--) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    }
  }
}
