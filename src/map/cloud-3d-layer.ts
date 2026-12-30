import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl';
import { ALPS_WEATHER_BBOX } from '../config/alps';
import {
  CLOUD_3D_MAX_ALT_M,
  FIELD_COLS,
  FIELD_ROWS,
  type CloudField,
} from '../data/cloud-field';
import {
  CLOUD_BOUNDS,
  CLOUD_ORIGIN_X,
  CLOUD_ORIGIN_Y,
  CLOUD_SHAPE,
  EDGE_DETAIL_MIN_ZOOM,
  mercatorXfromLng,
  mercatorYfromLat,
  mercatorZfromAltitude,
  meshCellSize,
  NOISE_LAYERS,
  NOISE_NORM,
  NOISE_OFFSETS,
  PATCH_CELLS,
  PATCH_STRIDE_FLOATS,
  selectPatches,
  type CloudPatches,
} from './cloud-3d-geometry';
import { buildNoiseMipmaps } from './cloud-noise';

const f = (v: number) => v.toFixed(8);
/** Rotation and scale from Mercator offsets to texture coordinates (column-major). */
const noiseMatrix = ({ angle, perUnit }: (typeof NOISE_LAYERS)[number]) => {
  const c = Math.cos(angle) * perUnit;
  const s = Math.sin(angle) * perUnit;
  return `mat2(${f(c)}, ${f(s)}, ${f(-s)}, ${f(c)})`;
};
const S = CLOUD_SHAPE;
const [WEST, SOUTH, EAST, NORTH] = ALPS_WEATHER_BBOX;

/** The same formula as `lookUpRow`, which decides the color of the ground. Keep the two alike. */
const CLOUD_GLSL = `
uniform sampler2D u_noise;
uniform sampler2D u_field;
uniform vec2 u_offset;
uniform bool u_edge_detail;
uniform bool u_underside;

const float PI = 3.14159265;

float latitudeOf(float y) {
  return atan(sinh(PI * (1.0 - 2.0 * (y + ${f(CLOUD_ORIGIN_Y)}))));
}

// Noise value and its slope along x and y
vec3 noiseAt(mat2 m, vec2 p) {
  vec2 uv = m * p + u_offset;
  // The value is always read in full detail like on the ground. Only the light on the clouds gets
  // smoother with distance.
  return vec3(textureLod(u_noise, uv, 0.0).x, texture(u_noise, uv).yz * m);
}

struct Cloud {
  float inside;    // Above 0 within the cloud, counted from its edge
  float altitudeKm;
  vec2 slope;      // Of the altitude, in km per Mercator unit
  float cover;
  float rise;
  vec2 puffs;      // Slope of small puffs, for the light only
};

Cloud cloudAt(vec2 p) {
  float lat = degrees(latitudeOf(p.y));
  float lng = (p.x + ${f(CLOUD_ORIGIN_X)}) * 360.0 - 180.0;
  vec2 cell = vec2((lng - ${f(WEST)}) / ${f(EAST - WEST)}, (lat - ${f(SOUTH)}) / ${f(NORTH - SOUTH)});
  vec2 grid = vec2(${f(FIELD_COLS)}, ${f(FIELD_ROWS)});
  vec4 forecast = texture(u_field, (cell * (grid - 1.0) + 0.5) / grid);
  float cover = forecast.x;

  vec3 broad = noiseAt(${noiseMatrix(NOISE_LAYERS[0])}, p);
  vec3 single = noiseAt(${noiseMatrix(NOISE_LAYERS[1])}, p);
  vec3 edge = u_edge_detail ? noiseAt(${noiseMatrix(NOISE_LAYERS[2])}, p) : vec3(0.0);
  vec3 n = (${f(NOISE_LAYERS[0].weight)} * broad + ${f(NOISE_LAYERS[1].weight)} * single +
    ${f(NOISE_LAYERS[2].weight)} * edge) / (u_edge_detail ? ${f(NOISE_NORM.all)} : ${f(NOISE_NORM.withoutEdge)});
  float share = 1.0 / (1.0 + exp(-n.x * (1.5976 + 0.07056 * n.x * n.x)));
  vec2 shareSlope = share * (1.0 - share) * (1.5976 + 0.21168 * n.x * n.x) * n.yz;

  Cloud c;
  c.cover = cover;
  c.puffs = vec2(0.0);
  c.inside = cover > 0.0 ? share - (1.0 - cover) : -1.0;
  if (any(lessThan(cell, vec2(0.0))) || any(greaterThan(cell, vec2(1.0)))) c.inside = -1.0;
  float closed = clamp((cover - ${f(S.closedFrom)}) / ${f(1 - S.closedFrom)}, 0.0, 1.0);
  float depth = max(0.0, c.inside) + closed * ${f(S.closedThickness)};
  float thickness = forecast.z - forecast.y;
  if (u_underside) {
    c.rise = min(1.0, depth / ${f(S.baseWidth)});
    c.altitudeKm = forecast.y + thickness * ${f(S.rim)} * (1.0 - c.rise);
    c.slope = c.rise < 1.0 ? -thickness * ${f(S.rim / S.baseWidth)} * shareSlope : vec2(0.0);
    return c;
  }
  c.rise = min(1.0, depth / ${f(S.domeWidth)});
  float dome = 1.0 - (1.0 - c.rise) * (1.0 - c.rise);
  vec3 billow = ${f(S.billowWeights[0])} * single + ${f(S.billowWeights[1])} * edge;
  float swell = 1.0 + ${f(S.billow)} * clamp(billow.x, -${f(S.billowLimit)}, ${f(S.billowLimit)});
  c.altitudeKm = min(${f(CLOUD_3D_MAX_ALT_M / 1000)},
    forecast.y + thickness * (${f(S.rim)} + ${f(1 - S.rim)} * dome * swell));
  c.puffs = thickness * 0.1 * edge.yz;
  c.slope = thickness * ${f(1 - S.rim)} * (dome * ${f(S.billow)} * billow.yz +
    swell * 2.0 * (1.0 - c.rise) * ${f(1 / S.domeWidth)} * shareSlope);
  return c;
}
`;

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
precision highp sampler2D;
${CLOUD_GLSL}
in vec2 a_grid;   // 0 to ${PATCH_CELLS}
in vec4 a_patch;  // corner x, y, cell size, reach of this cell size

uniform mat4 u_matrix;
uniform vec2 u_center;
uniform float u_z_scale;

out vec2 v_pos;

void main() {
  // Towards the next larger cells every second vertex slides onto its neighbour, so that patches
  // of different cell size meet without a crack
  vec2 p = a_patch.xy + a_grid * a_patch.z;
  vec2 d = abs(p - u_center);
  float blend = clamp((max(d.x, d.y) / a_patch.w - 0.8) / 0.2, 0.0, 1.0);
  p -= mod(a_grid, 2.0) * blend * a_patch.z;

  float z = cloudAt(p).altitudeKm * 1000.0 / (40075016.68557849 * cos(latitudeOf(p.y)));
  v_pos = p;
  gl_Position = u_matrix * vec4(p, z * u_z_scale, 1.0);
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
precision highp sampler2D;
${CLOUD_GLSL}
uniform float u_opacity;
uniform bool u_depth_only;

in vec2 v_pos;
out vec4 fragColor;

void main() {
  Cloud c = cloudAt(v_pos);
  if (c.inside <= 0.0) discard;
  if (u_depth_only) {
    fragColor = vec4(0.0);
    return;
  }

  // Slopes are steepened, because real cloud tops are far rougher than the forecast can tell
  vec2 slope = (c.slope * 1.5 + c.puffs) * 1000.0 / (40075016.68557849 * cos(latitudeOf(v_pos.y)));
  vec3 normal = normalize(vec3(-slope, 1.0)) * (u_underside ? -1.0 : 1.0);
  // Light also passes through a cloud, so the side away from the sun is not dark
  float sun = max((dot(normal, normalize(vec3(-0.5, -0.5, 0.75))) + 0.4) / 1.4, 0.0);
  float sky = 0.5 + 0.5 * normal.z;

  vec3 shadow = vec3(0.50, 0.55, 0.62);
  vec3 lit = vec3(0.97, 0.98, 0.99);
  float shade = clamp(0.05 + 0.25 * sky + 0.62 * sun + 0.12 * c.rise, 0.0, 1.0);
  vec3 color = mix(shadow, lit, shade);

  // Dense enough that a closed layer reads as cloud, thin only right at a cloud's edge
  float closed = clamp((c.cover - ${f(S.closedFrom)}) / ${f(1 - S.closedFrom)}, 0.0, 1.0);
  float body = smoothstep(0.0, 0.06, c.inside + closed * 0.06);
  float alpha = clamp(mix(0.6, 1.3, body) * u_opacity, 0.0, 0.92);
  fragColor = vec4(color * alpha, alpha); // Premultiplied, as MapLibre expects
}
`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.warn('[cloud-3d] shader compile error:', gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(
  gl: WebGL2RenderingContext
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.warn('[cloud-3d] program link error:', gl.getProgramInfoLog(prog));
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

/**
 * Computes `M_rtc = M * Translate(originX, originY, 0)` in Float64 before narrowing
 * to Float32 so zoomed-in Mercator coordinates never exhibit floating-point jitter.
 */
function buildRtcMatrix(
  mainMatrix: ArrayLike<number>,
  originX: number,
  originY: number,
  out: Float32Array
): Float32Array {
  for (let i = 0; i < 12; i++) {
    out[i] = mainMatrix[i];
  }
  out[12] = mainMatrix[0] * originX + mainMatrix[4] * originY + mainMatrix[12];
  out[13] = mainMatrix[1] * originX + mainMatrix[5] * originY + mainMatrix[13];
  out[14] = mainMatrix[2] * originX + mainMatrix[6] * originY + mainMatrix[14];
  out[15] = mainMatrix[3] * originX + mainMatrix[7] * originY + mainMatrix[15];
  return out;
}

export interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/** False only when the whole box lies outside one side of the view. */
export function isBoxInView(box: Box, matrix: ArrayLike<number>, zScale: number): boolean {
  let left = 0;
  let right = 0;
  let below = 0;
  let above = 0;
  let behind = 0;
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? box.maxX : box.minX;
    const y = i & 2 ? box.maxY : box.minY;
    const z = i & 4 ? box.maxZ * zScale : 0;
    const cx = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
    const cy = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
    const cw = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
    if (cx < -cw) left++;
    if (cx > cw) right++;
    if (cy < -cw) below++;
    if (cy > cw) above++;
    if (cw <= 0) behind++;
  }
  return left < 8 && right < 8 && below < 8 && above < 8 && behind < 8;
}

const UNIFORMS = [
  'u_matrix',
  'u_center',
  'u_z_scale',
  'u_opacity',
  'u_depth_only',
  'u_underside',
  'u_edge_detail',
  'u_offset',
  'u_noise',
  'u_field',
] as const;

/** Looking down steeper than this, no underside of a cloud can be seen. */
const UNDERSIDE_MIN_PITCH = 45;
const MAX_CLOUD_Z = mercatorZfromAltitude(CLOUD_3D_MAX_ALT_M, ALPS_WEATHER_BBOX[3]);

interface GpuResources {
  grid: WebGLBuffer;
  indices: WebGLBuffer;
  patches: WebGLBuffer;
  noise: WebGLTexture;
  low: WebGLTexture;
  mid: WebGLTexture;
}

function buildPatchMesh(): { vertices: Float32Array; indices: Uint16Array } {
  const side = PATCH_CELLS + 1;
  const vertices = Float32Array.from({ length: side * side * 2 }, (_, i) =>
    i % 2 === 0 ? (i / 2) % side : Math.floor(i / 2 / side)
  );
  const indices: number[] = [];
  for (let r = 0; r < PATCH_CELLS; r++) {
    for (let c = 0; c < PATCH_CELLS; c++) {
      const i = r * side + c;
      indices.push(i, i + 1, i + side, i + 1, i + side + 1, i + side);
    }
  }
  return { vertices, indices: new Uint16Array(indices) };
}

export class Cloud3DLayer implements CustomLayerInterface {
  readonly id = 'layer-cloud-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MapLibreMap | null = null;
  private program: WebGLProgram | null = null;
  private uniforms = {} as Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>;
  private attributes = { grid: -1, patch: -1 };
  private gpu: GpuResources | null = null;
  private field: CloudField | null = null;
  private fieldDirty = false;
  private hasLow = false;
  private hasMid = false;
  private visible = false;
  private opacity = 0.85;
  private readonly rtcMatrix = new Float32Array(16);

  private onContextLostBound = () => {
    this.program = null;
    this.gpu = null;
    this.fieldDirty = true;
  };

  private onContextRestoredBound = () => {
    this.map?.triggerRepaint();
  };

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.map?.triggerRepaint();
  }

  setOpacity(opacity: number): void {
    const clamped = Math.max(0, Math.min(1, opacity));
    if (this.opacity === clamped) return;
    this.opacity = clamped;
    this.map?.triggerRepaint();
  }

  setField(field: CloudField): void {
    if (this.field === field) return;
    this.field = field;
    const hasClouds = (values: Float32Array) => values.some((v, i) => i % 4 === 0 && v > 0);
    this.hasLow = hasClouds(field.low);
    this.hasMid = hasClouds(field.mid);
    this.fieldDirty = true;
    this.map?.triggerRepaint();
  }

  onAdd(map: MapLibreMap): void {
    this.map = map;
    const canvas = map.getCanvas();
    canvas.addEventListener('webglcontextlost', this.onContextLostBound);
    canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound);
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    const canvas = map.getCanvas();
    canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
    canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound);
    if (this.gpu) {
      for (const buffer of [this.gpu.grid, this.gpu.indices, this.gpu.patches]) gl.deleteBuffer(buffer);
      for (const texture of [this.gpu.noise, this.gpu.low, this.gpu.mid]) gl.deleteTexture(texture);
      this.gpu = null;
    }
    if (this.program) {
      gl.deleteProgram(this.program);
      this.program = null;
    }
    this.map = null;
  }

  private initGpu(gl: WebGL2RenderingContext): boolean {
    if (this.program && this.gpu) return true;
    this.program ??= createProgram(gl);
    if (!this.program) return false;
    for (const name of UNIFORMS) this.uniforms[name] = gl.getUniformLocation(this.program, name);
    this.attributes = {
      grid: gl.getAttribLocation(this.program, 'a_grid'),
      patch: gl.getAttribLocation(this.program, 'a_patch'),
    };

    const mesh = buildPatchMesh();
    const grid = gl.createBuffer();
    const indices = gl.createBuffer();
    const patches = gl.createBuffer();
    gl.bindVertexArray(null); // Never mutate a MapLibre VAO
    gl.bindBuffer(gl.ARRAY_BUFFER, grid);
    gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    const texture = (wrap: number) => {
      const t = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      return t;
    };
    gl.activeTexture(gl.TEXTURE0);
    const noise = texture(gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    buildNoiseMipmaps().forEach(({ size, data }, level) => this.upload(gl, size, size, data, level));
    const low = texture(gl.CLAMP_TO_EDGE);
    const mid = texture(gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.gpu = { grid, indices, patches, noise, low, mid };
    this.fieldDirty = true;
    return true;
  }

  /** Half floats, because WebGL 2 can always interpolate those. */
  private upload(gl: WebGL2RenderingContext, width: number, height: number, data: Float32Array, level = 0): void {
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    // MapLibre tracks these and sets them before its own uploads
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA16F, width, height, 0, gl.RGBA, gl.FLOAT, data);
  }

  render(gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    const { field, map } = this;
    if (!this.visible || this.opacity <= 0.01 || !field || !map) return;
    if (!this.hasLow && !this.hasMid) return;
    if (!this.initGpu(gl) || !this.program || !this.gpu) return;
    const { gpu, uniforms } = this;

    gl.bindVertexArray(null); // Unbind any active VAO so MapLibre's internal VAOs are never mutated

    if (this.fieldDirty) {
      gl.activeTexture(gl.TEXTURE1);
      for (const [texture, data] of [[gpu.low, field.low], [gpu.mid, field.mid]] as const) {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        this.upload(gl, FIELD_COLS, FIELD_ROWS, data);
      }
      this.fieldDirty = false;
    }

    buildRtcMatrix(
      options.defaultProjectionData.mainMatrix,
      CLOUD_ORIGIN_X,
      CLOUD_ORIGIN_Y,
      this.rtcMatrix
    );
    const zScale = map.getTerrain()?.exaggeration ?? 1.0;
    const zoom = map.getZoom();
    const { lng, lat } = map.getCenter();
    const centerX = mercatorXfromLng(lng) - CLOUD_ORIGIN_X;
    const centerY = mercatorYfromLat(lat) - CLOUD_ORIGIN_Y;
    const patches: CloudPatches = selectPatches(
      Math.max(CLOUD_BOUNDS.minX, Math.min(CLOUD_BOUNDS.maxX, centerX)),
      Math.max(CLOUD_BOUNDS.minY, Math.min(CLOUD_BOUNDS.maxY, centerY)),
      meshCellSize(zoom),
      (minX, minY, maxX, maxY) =>
        isBoxInView({ minX, minY, maxX, maxY, maxZ: MAX_CLOUD_Z }, this.rtcMatrix, zScale)
    );
    if (patches.count === 0) return;

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(uniforms.u_matrix, false, this.rtcMatrix);
    gl.uniform2f(
      uniforms.u_center,
      Math.max(CLOUD_BOUNDS.minX, Math.min(CLOUD_BOUNDS.maxX, centerX)),
      Math.max(CLOUD_BOUNDS.minY, Math.min(CLOUD_BOUNDS.maxY, centerY))
    );
    gl.uniform1f(uniforms.u_z_scale, zScale);
    gl.uniform1f(uniforms.u_opacity, this.opacity);
    gl.uniform1i(uniforms.u_edge_detail, zoom >= EDGE_DETAIL_MIN_ZOOM ? 1 : 0);
    gl.uniform1i(uniforms.u_noise, 0);
    gl.uniform1i(uniforms.u_field, 1);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gpu.noise);
    gl.activeTexture(gl.TEXTURE1);

    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    const { grid, patch } = this.attributes;
    gl.bindBuffer(gl.ARRAY_BUFFER, gpu.grid);
    gl.enableVertexAttribArray(grid);
    gl.vertexAttribPointer(grid, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(grid, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, gpu.patches);
    gl.bufferData(gl.ARRAY_BUFFER, patches.data, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(patch);
    gl.vertexAttribPointer(patch, PATCH_STRIDE_FLOATS, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(patch, 1);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.indices);

    const sides = map.getPitch() >= UNDERSIDE_MIN_PITCH ? [0, 1] : [0];
    const drawClouds = () => {
      for (const [texture, offset, hasClouds] of [
        [gpu.low, NOISE_OFFSETS.low, this.hasLow],
        [gpu.mid, NOISE_OFFSETS.mid, this.hasMid],
      ] as const) {
        if (!hasClouds) continue;
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform2f(uniforms.u_offset, offset[0], offset[1]);
        for (const underside of sides) {
          gl.uniform1i(uniforms.u_underside, underside);
          gl.drawElementsInstanced(
            gl.TRIANGLES,
            PATCH_CELLS * PATCH_CELLS * 6,
            gl.UNSIGNED_SHORT,
            0,
            patches.count
          );
        }
      }
    };

    // Pass 1: depth only. Summits pierce the clouds, and only the nearest cloud surface is colored.
    gl.colorMask(false, false, false, false);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.uniform1i(uniforms.u_depth_only, 1);
    drawClouds();

    // Pass 2: the translucent surfaces
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1i(uniforms.u_depth_only, 0);
    drawClouds();

    // Restore the WebGL state for MapLibre's following symbol layers
    gl.depthMask(true);
    gl.vertexAttribDivisor(patch, 0);
    gl.disableVertexAttribArray(grid);
    gl.disableVertexAttribArray(patch);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  }
}
