import { CLOUD_ORIGIN_Y, NOISE_LAYERS } from './cloud-3d-geometry';

/** Shader parts that the 3D clouds and the ground below them share. */
export const glslFloat = (v: number) => v.toFixed(8);

/** Rotation and scale from Mercator offsets to texture coordinates (column-major). */
export const glslNoiseMatrix = ({ angle, perUnit }: (typeof NOISE_LAYERS)[number]) => {
  const c = Math.cos(angle) * perUnit;
  const s = Math.sin(angle) * perUnit;
  return `mat2(${glslFloat(c)}, ${glslFloat(s)}, ${glslFloat(-s)}, ${glslFloat(c)})`;
};

/** Latitude in radians of a Mercator offset from the origin. */
export const LATITUDE_GLSL = `
const float PI = 3.14159265;

float latitudeOf(float y) {
  return atan(sinh(PI * (1.0 - 2.0 * (y + ${glslFloat(CLOUD_ORIGIN_Y)}))));
}
`;

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  src: string,
  label: string
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    console.warn(`[${label}] shader compile error:`, gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

export function createProgram(
  gl: WebGL2RenderingContext,
  vertexSrc: string,
  fragmentSrc: string,
  label: string
): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertexSrc, label);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSrc, label);
  const prog = vs && fs ? gl.createProgram() : null;
  if (!vs || !fs || !prog) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    console.warn(`[${label}] program link error:`, gl.getProgramInfoLog(prog));
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}
