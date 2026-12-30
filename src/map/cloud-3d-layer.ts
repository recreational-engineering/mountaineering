import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from 'maplibre-gl';
import type { WeatherGrid } from '../types';
import {
  buildCloud3DMesh,
  CLOUD_VERTEX_STRIDE_FLOATS,
  type Cloud3DMeshData,
} from './cloud-3d-geometry';

const VERTEX_SHADER_SRC = `
precision highp float;
attribute vec3 a_pos;
attribute vec3 a_normal;
attribute vec2 a_meta;

uniform mat4 u_matrix;
uniform float u_z_scale;

varying vec3 v_normal;
varying vec2 v_meta;

void main() {
  vec3 pos = vec3(a_pos.xy, a_pos.z * u_z_scale);
  gl_Position = u_matrix * vec4(pos, 1.0);
  v_normal = a_normal;
  v_meta = a_meta;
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
  vec3 baseCol = vec3(0.46, 0.50, 0.55); // #75808d
  vec3 topCol = vec3(0.85, 0.87, 0.90);  // #d8dee6
  float shade = clamp(0.32 + 0.36 * hemi + 0.24 * ndl + 0.16 * height01, 0.0, 1.0);
  vec3 col = mix(baseCol, topCol, shade);

  // Translucent so map details and mountain silhouettes remain visible through cloud banks
  float rimSoftness = mix(0.82, 1.0, abs(n.z));
  float alpha = clamp((0.34 + 0.30 * density01) * rimSoftness * u_opacity, 0.0, 0.74);

  // MapLibre custom layers use premultiplied alpha blending (ONE, ONE_MINUS_SRC_ALPHA)
  gl_FragColor = vec4(col * alpha, alpha);
}
`;

interface GpuChunk {
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  indexCount: number;
}

function compileShader(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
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
  gl: WebGLRenderingContext | WebGL2RenderingContext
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

export class Cloud3DLayer implements CustomLayerInterface {
  readonly id = 'layer-cloud-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: MapLibreMap | null = null;
  private program: WebGLProgram | null = null;
  private aPos = -1;
  private aNormal = -1;
  private aMeta = -1;
  private uMatrix: WebGLUniformLocation | null = null;
  private uZScale: WebGLUniformLocation | null = null;
  private uOpacity: WebGLUniformLocation | null = null;
  private uDepthOnly: WebGLUniformLocation | null = null;

  private gpuChunks: GpuChunk[] = [];
  private meshData: Cloud3DMeshData | null = null;
  private meshDirty = false;
  private visible = false;
  private opacity = 0.85;
  private readonly rtcMatrix = new Float32Array(16);

  private lastBaseGrid: WeatherGrid | null = null;
  private lastRefinedGrid: WeatherGrid | null = null;
  private lastHourIdx = -1;

  private onContextLostBound = () => {
    this.program = null;
    this.gpuChunks = [];
    this.meshDirty = this.meshData !== null;
  };

  private onContextRestoredBound = () => {
    this.meshDirty = this.meshData !== null;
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

  setWeatherData(
    baseGrid: WeatherGrid | null,
    refinedGrid: WeatherGrid | null,
    hourIdx: number
  ): void {
    if (
      this.lastBaseGrid === baseGrid &&
      this.lastRefinedGrid === refinedGrid &&
      this.lastHourIdx === hourIdx
    ) {
      return;
    }
    this.lastBaseGrid = baseGrid;
    this.lastRefinedGrid = refinedGrid;
    this.lastHourIdx = hourIdx;

    this.meshData = buildCloud3DMesh(baseGrid, refinedGrid, hourIdx);
    this.meshDirty = true;
    if (this.visible) {
      this.map?.triggerRepaint();
    }
  }

  onAdd(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.map = map;
    this.initProgram(gl);
    const canvas = map.getCanvas();
    canvas.addEventListener('webglcontextlost', this.onContextLostBound);
    canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound);
  }

  onRemove(map: MapLibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    const canvas = map.getCanvas();
    canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
    canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound);
    this.disposeBuffers(gl);
    if (this.program) {
      gl.deleteProgram(this.program);
      this.program = null;
    }
    this.map = null;
  }

  private initProgram(gl: WebGLRenderingContext | WebGL2RenderingContext): boolean {
    if (this.program) return true;
    const prog = createProgram(gl);
    if (!prog) return false;
    this.program = prog;
    this.aPos = gl.getAttribLocation(prog, 'a_pos');
    this.aNormal = gl.getAttribLocation(prog, 'a_normal');
    this.aMeta = gl.getAttribLocation(prog, 'a_meta');
    this.uMatrix = gl.getUniformLocation(prog, 'u_matrix');
    this.uZScale = gl.getUniformLocation(prog, 'u_z_scale');
    this.uOpacity = gl.getUniformLocation(prog, 'u_opacity');
    this.uDepthOnly = gl.getUniformLocation(prog, 'u_depth_only');
    return true;
  }

  private disposeBuffers(gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    for (const chunk of this.gpuChunks) {
      gl.deleteBuffer(chunk.vbo);
      gl.deleteBuffer(chunk.ibo);
    }
    this.gpuChunks = [];
  }

  private uploadMesh(gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.disposeBuffers(gl);
    this.meshDirty = false;
    if (!this.meshData || this.meshData.chunks.length === 0) return;

    for (const chunk of this.meshData.chunks) {
      const vbo = gl.createBuffer();
      const ibo = gl.createBuffer();
      if (!vbo || !ibo) {
        if (vbo) gl.deleteBuffer(vbo);
        if (ibo) gl.deleteBuffer(ibo);
        continue;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, chunk.vertices, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, chunk.indices, gl.STATIC_DRAW);
      this.gpuChunks.push({ vbo, ibo, indexCount: chunk.indexCount });
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  }

  render(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
    options: CustomRenderMethodInput
  ): void {
    if (!this.visible || this.opacity <= 0.01) return;
    if (!this.meshData || this.meshData.chunks.length === 0) return;

    if (!this.initProgram(gl) || !this.program) return;

    // Unbind any active WebGL2 VAO so MapLibre's internal VAOs are never mutated
    if ('bindVertexArray' in gl && typeof gl.bindVertexArray === 'function') {
      gl.bindVertexArray(null);
    }

    if (this.meshDirty) {
      this.uploadMesh(gl);
    }
    if (this.gpuChunks.length === 0) return;

    const mainMatrix = options.defaultProjectionData.mainMatrix;
    buildRtcMatrix(mainMatrix, this.meshData.originX, this.meshData.originY, this.rtcMatrix);

    const terrainExaggeration = this.map?.getTerrain()?.exaggeration ?? 1.0;
    const strideBytes = CLOUD_VERTEX_STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT;

    gl.useProgram(this.program);
    gl.uniformMatrix4fv(this.uMatrix, false, this.rtcMatrix);
    gl.uniform1f(this.uZScale, terrainExaggeration);
    gl.uniform1f(this.uOpacity, this.opacity);

    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    const drawAllChunks = () => {
      for (const chunk of this.gpuChunks) {
        gl.bindBuffer(gl.ARRAY_BUFFER, chunk.vbo);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, chunk.ibo);

        if (this.aPos >= 0) {
          gl.enableVertexAttribArray(this.aPos);
          gl.vertexAttribPointer(this.aPos, 3, gl.FLOAT, false, strideBytes, 0);
        }
        if (this.aNormal >= 0) {
          gl.enableVertexAttribArray(this.aNormal);
          gl.vertexAttribPointer(this.aNormal, 3, gl.FLOAT, false, strideBytes, 3 * 4);
        }
        if (this.aMeta >= 0) {
          gl.enableVertexAttribArray(this.aMeta);
          gl.vertexAttribPointer(this.aMeta, 2, gl.FLOAT, false, strideBytes, 6 * 4);
        }

        gl.drawElements(gl.TRIANGLES, chunk.indexCount, gl.UNSIGNED_SHORT, 0);
      }
    };

    // Pass 1: Depth prepass — lets 3D DEM peaks pierce clouds & hides internal lobe overlap
    gl.colorMask(false, false, false, false);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.uniform1f(this.uDepthOnly, 1.0);
    drawAllChunks();

    // Pass 2: Translucent sunlit grey cloud surfaces against prepass depth
    gl.colorMask(true, true, true, true);
    gl.depthMask(false);
    gl.depthFunc(gl.LEQUAL);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform1f(this.uDepthOnly, 0.0);
    drawAllChunks();

    // Cleanly restore WebGL state for MapLibre's subsequent symbol layers
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    if (this.aPos >= 0) gl.disableVertexAttribArray(this.aPos);
    if (this.aNormal >= 0) gl.disableVertexAttribArray(this.aNormal);
    if (this.aMeta >= 0) gl.disableVertexAttribArray(this.aMeta);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  }
}
