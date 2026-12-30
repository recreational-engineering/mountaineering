import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl';
import {
  PUFF_INSTANCE_STRIDE_FLOATS,
  PUFF_TEMPLATE,
  PUFF_VERTEX_STRIDE_FLOATS,
  type CloudBlock,
  type CloudField,
} from './cloud-3d-geometry';

/** Below this zoom a whole cloud is only a few pixels wide, so fewer triangles look the same. */
const FAR_DETAIL_BELOW_ZOOM = 9;

const VERTEX_SHADER_SRC = `
precision highp float;
attribute vec3 a_shape;       // PUFF_TEMPLATE: x, y, h
attribute vec3 a_normal;
attribute vec4 a_center_radius; // cx, cy, rx, ry
attribute vec4 a_z_rot;         // base z, top z, cos, sin
attribute vec3 a_look;          // deck height at base, at top, density

uniform mat4 u_matrix;
uniform float u_z_scale;

varying vec3 v_normal;
varying vec2 v_meta;

vec2 rotate(vec2 p) {
  return vec2(p.x * a_z_rot.z - p.y * a_z_rot.w, p.x * a_z_rot.w + p.y * a_z_rot.z);
}

void main() {
  vec2 xy = a_center_radius.xy + rotate(a_shape.xy) * a_center_radius.zw;
  float z = mix(a_z_rot.x, a_z_rot.y, a_shape.z);
  gl_Position = u_matrix * vec4(xy, z * u_z_scale, 1.0);
  v_normal = vec3(rotate(a_normal.xy), a_normal.z);
  v_meta = vec2(mix(a_look.x, a_look.y, a_shape.z), a_look.z);
}
`;

const FRAGMENT_SHADER_SRC = `
precision mediump float;

uniform float u_opacity;
uniform float u_depth_only;

varying vec3 v_normal;
varying vec2 v_meta;

void main() {
  if (u_depth_only > 0.5) {
    gl_FragColor = vec4(0.0);
    return;
  }

  vec3 n = normalize(v_normal);
  vec3 sunDir = normalize(vec3(0.45, -0.35, 0.82));
  float ndl = max(dot(n, sunDir), 0.0);
  float hemi = 0.5 + 0.5 * n.z;
  float height01 = clamp(v_meta.x, 0.0, 1.0);
  float density01 = clamp(v_meta.y, 0.0, 1.0);

  // Soft sunlit Alpine cloud grey: cooler grey underside, brighter sunlit dome top
  vec3 baseCol = vec3(0.56, 0.60, 0.65); // #8f99a6
  vec3 topCol = vec3(0.93, 0.95, 0.97);  // #edf2f7
  float shade = clamp(0.32 + 0.36 * hemi + 0.24 * ndl + 0.16 * height01, 0.0, 1.0);
  vec3 col = mix(baseCol, topCol, shade);

  // Dense enough that a closed layer reads as cloud, not as bare ground without an overlay,
  // while mountain silhouettes still show through
  float rimSoftness = mix(0.82, 1.0, abs(n.z));
  float alpha = clamp((0.74 + 0.30 * density01) * rimSoftness * u_opacity, 0.0, 0.88);

  // MapLibre custom layers use premultiplied alpha blending (ONE, ONE_MINUS_SRC_ALPHA)
  gl_FragColor = vec4(col * alpha, alpha);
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

/** False only when the whole block lies outside one side of the view. */
export function isBlockInView(
  block: CloudBlock,
  matrix: ArrayLike<number>,
  zScale: number
): boolean {
  let left = 0;
  let right = 0;
  let below = 0;
  let above = 0;
  let behind = 0;
  for (let i = 0; i < 8; i++) {
    const x = i & 1 ? block.maxX : block.minX;
    const y = i & 2 ? block.maxY : block.minY;
    const z = i & 4 ? block.maxZ * zScale : 0;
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

/** [attribute, components, offset in floats] */
type AttributeSpec = readonly [name: string, size: number, offset: number];
const SHAPE_ATTRIBUTES: readonly AttributeSpec[] = [
  ['a_shape', 3, 0],
  ['a_normal', 3, 3],
];
const INSTANCE_ATTRIBUTES: readonly AttributeSpec[] = [
  ['a_center_radius', 4, 0],
  ['a_z_rot', 4, 4],
  ['a_look', 3, 8],
];
const UNIFORMS = ['u_matrix', 'u_z_scale', 'u_opacity', 'u_depth_only'] as const;

interface GpuBuffers {
  shape: WebGLBuffer;
  indicesNear: WebGLBuffer;
  indicesFar: WebGLBuffer;
  instances: WebGLBuffer;
}

export class Cloud3DLayer implements CustomLayerInterface {
  readonly id = 'layer-cloud-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MapLibreMap | null = null;
  private program: WebGLProgram | null = null;
  private locations = new Map<string, number>();
  private uniforms = {} as Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>;
  private buffers: GpuBuffers | null = null;
  private field: CloudField | null = null;
  private fieldDirty = false;
  private visible = false;
  private opacity = 0.85;
  private readonly rtcMatrix = new Float32Array(16);

  private onContextLostBound = () => {
    this.program = null;
    this.buffers = null;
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
    this.fieldDirty = true;
    this.map?.triggerRepaint();
  }

  onAdd(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.initGpu(gl);
    const canvas = map.getCanvas();
    canvas.addEventListener('webglcontextlost', this.onContextLostBound);
    canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound);
  }

  onRemove(map: MapLibreMap, gl: WebGL2RenderingContext): void {
    const canvas = map.getCanvas();
    canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
    canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound);
    if (this.buffers) {
      for (const buffer of Object.values(this.buffers)) gl.deleteBuffer(buffer);
      this.buffers = null;
    }
    if (this.program) {
      gl.deleteProgram(this.program);
      this.program = null;
    }
    this.map = null;
  }

  private initGpu(gl: WebGL2RenderingContext): boolean {
    if (this.program && this.buffers) return true;
    this.program ??= createProgram(gl);
    if (!this.program) return false;
    const program = this.program;
    for (const [name] of [...SHAPE_ATTRIBUTES, ...INSTANCE_ATTRIBUTES]) {
      this.locations.set(name, gl.getAttribLocation(program, name));
    }
    for (const name of UNIFORMS) this.uniforms[name] = gl.getUniformLocation(program, name);

    const shape = gl.createBuffer();
    const indicesNear = gl.createBuffer();
    const indicesFar = gl.createBuffer();
    const instances = gl.createBuffer();
    if (!shape || !indicesNear || !indicesFar || !instances) return false;

    gl.bindVertexArray(null); // Never mutate a MapLibre VAO
    gl.bindBuffer(gl.ARRAY_BUFFER, shape);
    gl.bufferData(gl.ARRAY_BUFFER, PUFF_TEMPLATE.vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indicesNear);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, PUFF_TEMPLATE.indicesNear, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indicesFar);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, PUFF_TEMPLATE.indicesFar, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    this.buffers = { shape, indicesNear, indicesFar, instances };
    this.fieldDirty = true;
    return true;
  }

  render(gl: WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    const field = this.field;
    if (!this.visible || this.opacity <= 0.01 || !field || field.puffCount === 0) return;
    if (!this.initGpu(gl) || !this.program || !this.buffers) return;

    // Unbind any active VAO so MapLibre's internal VAOs are never mutated
    gl.bindVertexArray(null);

    if (this.fieldDirty) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.instances);
      gl.bufferData(gl.ARRAY_BUFFER, field.instances, gl.STATIC_DRAW);
      this.fieldDirty = false;
    }

    buildRtcMatrix(
      options.defaultProjectionData.mainMatrix,
      field.originX,
      field.originY,
      this.rtcMatrix
    );
    const zScale = this.map?.getTerrain()?.exaggeration ?? 1.0;
    const blocks = field.blocks.filter((b) => isBlockInView(b, this.rtcMatrix, zScale));
    if (blocks.length === 0) return;

    const far = (this.map?.getZoom() ?? 0) < FAR_DETAIL_BELOW_ZOOM;
    const indexCount = (far ? PUFF_TEMPLATE.indicesFar : PUFF_TEMPLATE.indicesNear).length;

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.uniforms.u_matrix, false, this.rtcMatrix);
    gl.uniform1f(this.uniforms.u_z_scale, zScale);
    gl.uniform1f(this.uniforms.u_opacity, this.opacity);

    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    const bindAttributes = (
      attributes: readonly AttributeSpec[],
      strideFloats: number,
      divisor: number,
      firstRecord: number
    ) => {
      for (const [name, size, offset] of attributes) {
        const loc = this.locations.get(name) ?? -1;
        if (loc < 0) continue;
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(
          loc,
          size,
          gl.FLOAT,
          false,
          strideFloats * 4,
          (firstRecord * strideFloats + offset) * 4
        );
        gl.vertexAttribDivisor(loc, divisor);
      }
    };

    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.shape);
    bindAttributes(SHAPE_ATTRIBUTES, PUFF_VERTEX_STRIDE_FLOATS, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers.instances);
    gl.bindBuffer(
      gl.ELEMENT_ARRAY_BUFFER,
      far ? this.buffers.indicesFar : this.buffers.indicesNear
    );

    const drawBlocks = () => {
      for (const block of blocks) {
        bindAttributes(INSTANCE_ATTRIBUTES, PUFF_INSTANCE_STRIDE_FLOATS, 1, block.start);
        gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_SHORT, 0, block.count);
      }
    };

    // Pass 1: Depth prepass — lets 3D DEM peaks pierce clouds & hides internal lobe overlap
    gl.colorMask(false, false, false, false);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.uniform1f(this.uniforms.u_depth_only, 1.0);
    drawBlocks();

    // Pass 2: Translucent sunlit grey cloud surfaces against prepass depth
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1f(this.uniforms.u_depth_only, 0.0);
    drawBlocks();

    // Cleanly restore WebGL state for MapLibre's subsequent symbol layers
    gl.depthMask(true);
    for (const loc of this.locations.values()) {
      if (loc < 0) continue;
      gl.vertexAttribDivisor(loc, 0);
      gl.disableVertexAttribArray(loc);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  }
}
