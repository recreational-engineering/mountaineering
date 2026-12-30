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
  normalShare,
  PATCH_CELLS,
  PATCH_STRIDE_FLOATS,
  selectPatches,
  type CloudPatches,
} from './cloud-3d-geometry';
import { createProgram, glslFloat, glslNoiseMatrix, LATITUDE_GLSL } from './cloud-gl';
import { buildNoiseMipmaps, getNoiseValues, NOISE_SIZE } from './cloud-noise';

const f = glslFloat;
const noiseMatrix = glslNoiseMatrix;
const S = CLOUD_SHAPE;
const [WEST, SOUTH, EAST, NORTH] = ALPS_WEATHER_BBOX;

/** No value of the noise is further from 0. */
const MAX_NOISE = 4.7;

/** Noise texels per Mercator unit as a level of detail. */
const lodOf = (layer: number) => Math.log2(NOISE_LAYERS[layer].perUnit * NOISE_SIZE);

/** Quads per side of a tile, the smallest part of the mesh that is drawn or left out. Even. */
const TILE_CELLS = 2;

/** What one draw does with the pixels of the surface. */
const MODE = { solidDepth: 0, edgeDepth: 1, solidColor: 2, edgeColor: 3 } as const;

/**
 * How far the depth of pass 1 lies behind the surface, in normalized device coordinates. Phones
 * calculate the depth of the same surface slightly differently in pass 2, by some steps of 6e-8.
 * Without this distance single pixels would count as hidden, which shows as flickering holes.
 */
export const DEPTH_PUSH = 4e-6;

/** The same formula as `lookUpRow`, which decides the color of the ground. Keep the two alike. */
const CLOUD_GLSL = `
uniform sampler2D u_noise_value;
uniform sampler2D u_field;
uniform vec2 u_offset;
uniform bool u_edge_detail;
uniform bool u_underside;
const mat2 M0 = ${noiseMatrix(NOISE_LAYERS[0])};
const mat2 M1 = ${noiseMatrix(NOISE_LAYERS[1])};
const mat2 M2 = ${noiseMatrix(NOISE_LAYERS[2])};

// The value alone, which is what decides where a cloud is. Always in full detail, like on the ground.
float noiseValueAt(mat2 m, vec2 p) {
  return textureLod(u_noise_value, m * p + u_offset, 0.0).x;
}

float patternOf(float broad, float single, float edge) {
  return (${f(NOISE_LAYERS[0].weight)} * broad + ${f(NOISE_LAYERS[1].weight)} * single +
    ${f(NOISE_LAYERS[2].weight)} * edge) * (u_edge_detail ? ${f(1 / NOISE_NORM.all)} : ${f(1 / NOISE_NORM.withoutEdge)});
}

float shareOf(float n) {
  return 1.0 / (1.0 + exp(-n * (1.5976 + 0.07056 * n * n)));
}

// Above 0 within the cloud, counted from its edge
float insideOf(float cover, float share) {
  return cover > 0.0 ? share - (1.0 - cover) : -1.0;
}

float closedOf(float cover) {
  return clamp((cover - ${f(S.closedFrom)}) * ${f(1 / (1 - S.closedFrom))}, 0.0, 1.0);
}

float swellOf(float billow) {
  return 1.0 + ${f(S.billow)} * clamp(billow, -${f(S.billowLimit)}, ${f(S.billowLimit)});
}
`;

const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;
precision highp sampler2D;
${LATITUDE_GLSL}
${CLOUD_GLSL}
in vec2 a_grid;   // 0 to ${TILE_CELLS}
in vec4 a_patch;  // corner x, y, cell size, reach of this cell size

uniform mat4 u_matrix;     // From offsets to u_center
uniform vec2 u_center;
uniform float u_z_scale;
uniform float u_push;

invariant gl_Position;

out vec2 v_pos;
out vec2 v_field;    // Texture coordinates of the forecast
out float v_per_km;  // Mercator units

float altitudeKm(vec2 p, vec4 forecast) {
  float single = noiseValueAt(M1, p);
  float edge = u_edge_detail ? noiseValueAt(M2, p) : 0.0;
  float share = shareOf(patternOf(noiseValueAt(M0, p), single, edge));
  float depth = max(0.0, insideOf(forecast.x, share)) + closedOf(forecast.x) * ${f(S.closedThickness)};
  float thickness = forecast.z - forecast.y;
  if (u_underside) {
    return forecast.y + thickness * ${f(S.rim)} * (1.0 - min(1.0, depth * ${f(1 / S.baseWidth)}));
  }
  float rest = 1.0 - min(1.0, depth * ${f(1 / S.domeWidth)});
  float swell = swellOf(${f(S.billowWeights[0])} * single + ${f(S.billowWeights[1])} * edge);
  return min(${f(CLOUD_3D_MAX_ALT_M / 1000)},
    forecast.y + thickness * (${f(S.rim)} + ${f(1 - S.rim)} * (1.0 - rest * rest) * swell));
}

void main() {
  // Towards the next larger cells every second vertex slides onto its neighbour, so that patches
  // of different cell size meet without a crack
  vec2 p = a_patch.xy + a_grid * a_patch.z;
  vec2 d = abs(p - u_center);
  float blend = clamp((max(d.x, d.y) / a_patch.w - 0.8) / 0.2, 0.0, 1.0);
  p -= mod(a_grid, 2.0) * blend * a_patch.z;

  // The latitude bends so little within a cell that the pixels can interpolate it
  float lat = latitudeOf(p.y);
  vec2 cell = vec2(((p.x + ${f(CLOUD_ORIGIN_X)}) * 360.0 - ${f(180 + WEST)}) / ${f(EAST - WEST)},
    (degrees(lat) - ${f(SOUTH)}) / ${f(NORTH - SOUTH)});
  const vec2 grid = vec2(${f(FIELD_COLS)}, ${f(FIELD_ROWS)});
  v_field = (cell * (grid - 1.0) + 0.5) / grid;
  v_per_km = 1000.0 / (40075016.68557849 * cos(lat));
  v_pos = p;
  float z = altitudeKm(p, textureLod(u_field, v_field, 0.0)) * v_per_km;
  // Counted from the centre of the view, because large numbers would make the depth inexact
  gl_Position = u_matrix * vec4(p - u_center, z * u_z_scale, 1.0);
  gl_Position.z += u_push * gl_Position.w;
}
`;

const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;
precision highp sampler2D;
${CLOUD_GLSL}
uniform sampler2D u_noise;       // Value and slope along u and v
uniform sampler2D u_noise_far;   // The same with smaller versions for the distance
uniform float u_opacity;
uniform int u_mode;

in vec2 v_pos;
in vec2 v_field;
in float v_per_km;
out vec4 fragColor;

// Outside the area with a forecast
bool isOutside() {
  const vec2 first = 0.5 / vec2(${f(FIELD_COLS)}, ${f(FIELD_ROWS)});
  return any(lessThan(v_field, first)) || any(greaterThan(v_field, 1.0 - first));
}

// Value and slope along x and y. Only the light on the clouds gets smoother with distance.
vec3 noiseAt(mat2 m, float lod) {
  vec2 uv = m * v_pos + u_offset;
  if (lod <= 0.0) {
    vec3 noise = textureLod(u_noise, uv, 0.0).xyz;
    return vec3(noise.x, noise.yz * m);
  }
  return vec3(noiseValueAt(m, v_pos), textureLod(u_noise_far, uv, lod).yz * m);
}

void main() {
  fragColor = vec4(0.0);
  if (u_mode == ${MODE.solidDepth}) return;

  vec4 forecast = textureLod(u_field, v_field, 0.0);
  float cover = forecast.x;
  if (u_mode == ${MODE.edgeDepth}) {
    if (cover <= 0.0 || isOutside()) discard;
    float smoothValue = patternOf(noiseValueAt(M0, v_pos), noiseValueAt(M1, v_pos), 0.0);
    float edgeValue = 0.0;
    if (u_edge_detail) {
      // In most places the ragged edge is too far away to matter
      const float reach = ${f((NOISE_LAYERS[2].weight * MAX_NOISE) / NOISE_NORM.all)};
      if (insideOf(cover, shareOf(smoothValue + reach)) <= 0.0) discard;
      if (insideOf(cover, shareOf(smoothValue - reach)) > 0.0) return;
      edgeValue = patternOf(0.0, 0.0, noiseValueAt(M2, v_pos));
    }
    if (insideOf(cover, shareOf(smoothValue + edgeValue)) <= 0.0) discard;
    return;
  }

  vec2 dx = dFdx(v_pos);
  vec2 dy = dFdy(v_pos);
  float lod = 0.5 * log2(max(dot(dx, dx), dot(dy, dy)));

  vec3 broad = noiseAt(M0, lod + ${f(lodOf(0))});
  vec3 single = noiseAt(M1, lod + ${f(lodOf(1))});
  vec3 edge = u_edge_detail ? noiseAt(M2, lod + ${f(lodOf(2))}) : vec3(0.0);
  float n = patternOf(broad.x, single.x, edge.x);
  float share = shareOf(n);
  float inside = insideOf(cover, share);

  // A little wider than in pass 1, so that rounding leaves no pixel with a depth but without color
  if (u_mode == ${MODE.edgeColor} && (inside <= -0.0005 || isOutside())) discard;
  float closed = closedOf(cover);
  float depth = max(0.0, inside) + closed * ${f(S.closedThickness)};
  float thickness = forecast.z - forecast.y;
  float rise = min(1.0, depth * (u_underside ? ${f(1 / S.baseWidth)} : ${f(1 / S.domeWidth)}));
  vec2 slope = vec2(0.0);  // Of the altitude, in km per Mercator unit
  if (!u_underside || rise < 1.0) {
    vec2 shareSlope = share * (1.0 - share) * (1.5976 + 0.21168 * n * n) *
      vec2(patternOf(broad.y, single.y, edge.y), patternOf(broad.z, single.z, edge.z));
    // Slopes are steepened, because real cloud tops are far rougher than the forecast can tell
    if (u_underside) {
      slope = -1.5 * thickness * ${f(S.rim / S.baseWidth)} * shareSlope;
    } else {
      float rest = 1.0 - rise;
      float swell = swellOf(${f(S.billowWeights[0])} * single.x + ${f(S.billowWeights[1])} * edge.x);
      vec2 billow = ${f(S.billowWeights[0])} * single.yz + ${f(S.billowWeights[1])} * edge.yz;
      slope = thickness * (${f(1.5 * (1 - S.rim))} * ((1.0 - rest * rest) * ${f(S.billow)} * billow +
        swell * rest * ${f(2 / S.domeWidth)} * shareSlope) + 0.1 * edge.yz);
    }
  }
  vec3 normal = normalize(vec3(-slope * v_per_km, 1.0)) * (u_underside ? -1.0 : 1.0);
  // Light also passes through a cloud, so the side away from the sun is not dark
  float sun = max((dot(normal, normalize(vec3(-0.5, -0.5, 0.75))) + 0.4) / 1.4, 0.0);
  float sky = 0.5 + 0.5 * normal.z;

  vec3 shadow = vec3(0.50, 0.55, 0.62);
  vec3 lit = vec3(0.97, 0.98, 0.99);
  float shade = clamp(0.05 + 0.25 * sky + 0.62 * sun + 0.12 * rise, 0.0, 1.0);
  vec3 color = mix(shadow, lit, shade);

  // As dense at a cloud's edge as within it. Only the nearest surface is drawn, so a thin edge in
  // front of another cloud would let the ground through both, as a row of small holes.
  float alpha = min(1.3 * u_opacity, 0.92);
  fragColor = vec4(color * alpha, alpha); // Premultiplied, as MapLibre expects
}
`;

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
  minZ?: number;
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
    const z = (i & 4 ? box.maxZ : (box.minZ ?? 0)) * zScale;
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

/** Smallest and largest noise value in squares of `1 << level` texels. */
let noiseRanges: Array<{ size: number; min: Float32Array; max: Float32Array }> | null = null;

function getNoiseRanges(): NonNullable<typeof noiseRanges> {
  if (noiseRanges) return noiseRanges;
  let size = NOISE_SIZE;
  let min = getNoiseValues();
  let max = min;
  const levels = [{ size, min, max }];
  while (size > 1) {
    const half = size / 2;
    const lo = new Float32Array(half * half);
    const hi = new Float32Array(half * half);
    for (let i = 0; i < lo.length; i++) {
      const o = Math.floor(i / half) * 2 * size + (i % half) * 2;
      lo[i] = Math.min(min[o], min[o + 1], min[o + size], min[o + size + 1]);
      hi[i] = Math.max(max[o], max[o + 1], max[o + size], max[o + size + 1]);
    }
    [size, min, max] = [half, lo, hi];
    levels.push({ size, min, max });
  }
  noiseRanges = levels;
  return levels;
}

/** Lower and upper limit of the pattern in a square of Mercator offsets. */
export function patternRange(
  x: number,
  y: number,
  size: number,
  offset: readonly number[],
  edgeDetail: boolean
): [number, number] {
  const levels = getNoiseRanges();
  let lo = 0;
  let hi = 0;
  for (const { perUnit, angle, weight } of edgeDetail ? NOISE_LAYERS : NOISE_LAYERS.slice(0, 2)) {
    const scale = perUnit * NOISE_SIZE;
    const cos = Math.cos(angle) * scale;
    const sin = Math.sin(angle) * scale;
    const mx = x + size / 2;
    const my = y + size / 2;
    const u = mx * cos - my * sin + offset[0] * NOISE_SIZE;
    const v = mx * sin + my * cos + offset[1] * NOISE_SIZE;
    // Half the width of the rotated square, and the half texel to the neighbours that are blended in
    const reach = (Math.abs(cos) + Math.abs(sin)) * (size / 2) + 0.55;
    const level = Math.min(levels.length - 1, Math.max(0, Math.ceil(Math.log2(reach / 4))));
    const { size: side, min, max } = levels[level];
    const cell = NOISE_SIZE / side;
    const u0 = Math.floor((u - reach) / cell);
    const u1 = Math.min(u0 + side - 1, Math.floor((u + reach) / cell));
    const v0 = Math.floor((v - reach) / cell);
    const v1 = Math.min(v0 + side - 1, Math.floor((v + reach) / cell));
    let low = Infinity;
    let high = -Infinity;
    for (let r = v0; r <= v1; r++) {
      for (let c = u0; c <= u1; c++) {
        const i = (r & (side - 1)) * side + (c & (side - 1));
        if (min[i] < low) low = min[i];
        if (max[i] > high) high = max[i];
      }
    }
    lo += weight * low;
    hi += weight * high;
  }
  const norm = edgeDetail ? NOISE_NORM.all : NOISE_NORM.withoutEdge;
  return [lo / norm, hi / norm];
}

/** A square of the mesh with what does not depend on the forecast. */
interface Tile {
  /** As in `CloudPatches`. */
  corner: [x: number, y: number, cell: number, reach: number];
  /** Columns and rows of the forecast where its values within the tile can be lowest or highest. */
  cols: number[];
  rows: number[];
  /** Partly outside the area with a forecast. */
  crossesBounds: boolean;
  /** Lowest and highest share of the pattern, for the low and the middle clouds. */
  shares: [[number, number], [number, number]];
}

/** Cuts the patches into tiles, leaving out those outside the area with a forecast. */
export function buildTiles(patches: CloudPatches, edgeDetail: boolean): Tile[] {
  const b = CLOUD_BOUNDS;
  const latOf = (y: number) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + CLOUD_ORIGIN_Y)))) * 180) / Math.PI;
  const colOf = (x: number) => ((x - b.minX) / (b.maxX - b.minX)) * (FIELD_COLS - 1);
  const rowOf = (y: number) => ((latOf(y) - SOUTH) / (NORTH - SOUTH)) * (FIELD_ROWS - 1);
  // Between forecast points the values change steadily, so the extremes are at the sides or at a point.
  // A little wider, because the GPU rounds.
  const stopsOf = (from: number, to: number, count: number) => {
    const first = Math.max(0, Math.min(count - 1, from - 0.02));
    const last = Math.max(0, Math.min(count - 1, to + 0.02));
    const stops = [first];
    for (let i = Math.floor(first) + 1; i < last; i++) stops.push(i);
    stops.push(last);
    return stops;
  };
  const tiles: Tile[] = [];
  for (let i = 0; i < patches.count * PATCH_STRIDE_FLOATS; i += PATCH_STRIDE_FLOATS) {
    const [px, py, cell, reach] = patches.data.subarray(i, i + PATCH_STRIDE_FLOATS);
    const size = TILE_CELLS * cell;
    for (let k = 0; k < (PATCH_CELLS / TILE_CELLS) ** 2; k++) {
      const x = px + (k % (PATCH_CELLS / TILE_CELLS)) * size;
      const y = py + Math.floor(k / (PATCH_CELLS / TILE_CELLS)) * size;
      if (x >= b.maxX || y >= b.maxY || x + size <= b.minX || y + size <= b.minY) continue;
      const shares = [NOISE_OFFSETS.low, NOISE_OFFSETS.mid].map((offset) =>
        patternRange(x, y, size, offset, edgeDetail).map(normalShare)
      ) as Tile['shares'];
      tiles.push({
        corner: [x, y, cell, reach],
        cols: stopsOf(colOf(x), colOf(x + size), FIELD_COLS),
        rows: stopsOf(rowOf(y + size), rowOf(y), FIELD_ROWS),
        crossesBounds: x <= b.minX || y <= b.minY || x + size >= b.maxX || y + size >= b.maxY,
        shares,
      });
    }
  }
  return tiles;
}

/** More than half floats and a texture unit, which blends in 256 steps, can change a share or cover. */
const SHARE_MARGIN = 0.01;
/** The same for an altitude. */
const ALTITUDE_MARGIN_M = 30;

/** The tiles of one cloud layer to draw, as instances in the order of `TILE_GROUPS`. */
export interface LayerTiles {
  data: Float32Array;
  /** Number of tiles in each group. */
  counts: number[];
}

/** Closed tiles are cloud everywhere. The edge of a cloud may lie within the others. */
const TILE_GROUPS = [
  { underside: 0, depth: MODE.solidDepth, color: MODE.solidColor },
  { underside: 0, depth: MODE.edgeDepth, color: MODE.edgeColor },
  { underside: 1, depth: MODE.solidDepth, color: MODE.solidColor },
  { underside: 1, depth: MODE.edgeDepth, color: MODE.edgeColor },
] as const;

/**
 * Which undersides can be seen. From above the clouds only those near an edge: deep within a cloud
 * the base is flat and hidden by the top.
 */
export type Undersides = 'none' | 'nearEdges' | 'all';

/** Leaves out the tiles without cloud and finds those without a gap, so that few need a look per pixel. */
export function sortTiles(
  tiles: readonly Tile[],
  values: Float32Array,
  layer: 0 | 1,
  isVisible: (box: Box) => boolean = () => true,
  undersides: Undersides = 'all'
): LayerTiles {
  const groups: number[][] = TILE_GROUPS.map(() => []);
  for (const { corner, cols, rows, crossesBounds, shares } of tiles) {
    const [minShare, maxShare] = shares[layer];
    let minCover = 1;
    let maxCover = 0;
    let base = Infinity;
    let top = -Infinity;
    for (const row of rows) {
      const r = Math.min(FIELD_ROWS - 2, Math.floor(row));
      const v = row - r;
      for (const col of cols) {
        const c = Math.min(FIELD_COLS - 2, Math.floor(col));
        const u = col - c;
        const south = (r * FIELD_COLS + c) * 4;
        const north = south + FIELD_COLS * 4;
        const valueAt = (k: number) =>
          (values[south + k] * (1 - u) + values[south + k + 4] * u) * (1 - v) +
          (values[north + k] * (1 - u) + values[north + k + 4] * u) * v;
        const cover = valueAt(0);
        minCover = Math.min(minCover, cover);
        maxCover = Math.max(maxCover, cover);
        base = Math.min(base, valueAt(1));
        top = Math.max(top, valueAt(2));
      }
    }
    if (maxCover <= 0 || maxShare + maxCover < 1 - SHARE_MARGIN) continue;
    const [x, y, cell] = corner;
    const size = TILE_CELLS * cell;
    const box = {
      minX: x,
      minY: y,
      maxX: x + size,
      maxY: y + size,
      minZ: mercatorZfromAltitude(Math.max(0, base * 1000 - ALTITUDE_MARGIN_M), SOUTH),
      // Swelling parts rise above the top of the forecast
      maxZ: mercatorZfromAltitude(
        Math.min(CLOUD_3D_MAX_ALT_M, (top + Math.max(0, top - base) * S.billow * S.billowLimit) * 1000 + ALTITUDE_MARGIN_M),
        NORTH
      ),
    };
    if (!isVisible(box)) continue;
    const minInside = minShare + minCover - 1 - SHARE_MARGIN;
    const closed = Math.max(0, minCover - SHARE_MARGIN - S.closedFrom) / (1 - S.closedFrom);
    const hasEdge = crossesBounds || (minInside <= 0 && minCover < 0.9999);
    const isDeep = !hasEdge && minInside + closed * S.closedThickness >= 2 * S.baseWidth;
    groups[hasEdge ? 1 : 0].push(...corner);
    if (undersides === 'all' || (undersides === 'nearEdges' && !isDeep)) groups[hasEdge ? 3 : 2].push(...corner);
  }
  return {
    data: Float32Array.from(groups.flat()),
    counts: groups.map((g) => g.length / PATCH_STRIDE_FLOATS),
  };
}

/** Height of the camera in the coordinates of `matrix`: x, y and w of the clip space are 0 there. */
export function cameraZ(m: ArrayLike<number>): number {
  const det = (a: number, b: number, c: number) =>
    m[a] * (m[b + 1] * m[c + 3] - m[b + 3] * m[c + 1]) -
    m[b] * (m[a + 1] * m[c + 3] - m[a + 3] * m[c + 1]) +
    m[c] * (m[a + 1] * m[b + 3] - m[a + 3] * m[b + 1]);
  return -det(0, 4, 12) / det(0, 4, 8);
}

const UNIFORMS = [
  'u_matrix',
  'u_center',
  'u_z_scale',
  'u_push',
  'u_opacity',
  'u_mode',
  'u_underside',
  'u_edge_detail',
  'u_offset',
  'u_noise',
  'u_noise_far',
  'u_noise_value',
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
  noiseValue: WebGLTexture;
  low: WebGLTexture;
  mid: WebGLTexture;
  /** Reads a texture in full detail, which is faster than from a texture with smaller versions. */
  fullDetail: WebGLSampler;
}

function buildTileMesh(): { vertices: Float32Array; indices: Uint16Array } {
  const side = TILE_CELLS + 1;
  const vertices = Float32Array.from({ length: side * side * 2 }, (_, i) =>
    i % 2 === 0 ? (i / 2) % side : Math.floor(i / 2 / side)
  );
  const indices: number[] = [];
  for (let r = 0; r < TILE_CELLS; r++) {
    for (let c = 0; c < TILE_CELLS; c++) {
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
  private readonly viewMatrix = new Float32Array(16);
  /** Kept while the camera stands still, as in a video. */
  private tiles: { view: string; list: Tile[] } | null = null;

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
      for (const texture of [this.gpu.noise, this.gpu.noiseValue, this.gpu.low, this.gpu.mid]) gl.deleteTexture(texture);
      gl.deleteSampler(this.gpu.fullDetail);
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
    this.program ??= createProgram(gl, VERTEX_SHADER_SRC, FRAGMENT_SHADER_SRC, 'cloud-3d');
    if (!this.program) return false;
    for (const name of UNIFORMS) this.uniforms[name] = gl.getUniformLocation(this.program, name);
    this.attributes = {
      grid: gl.getAttribLocation(this.program, 'a_grid'),
      patch: gl.getAttribLocation(this.program, 'a_patch'),
    };

    const mesh = buildTileMesh();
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
    const noiseValue = texture(gl.REPEAT);
    this.upload(gl, NOISE_SIZE, NOISE_SIZE, getNoiseValues(), 0, gl.R16F, gl.RED);
    const low = texture(gl.CLAMP_TO_EDGE);
    const mid = texture(gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    const fullDetail = gl.createSampler();
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.samplerParameteri(fullDetail, wrap, gl.REPEAT);
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.samplerParameteri(fullDetail, filter, gl.LINEAR);

    this.gpu = { grid, indices, patches, noise, noiseValue, low, mid, fullDetail };
    this.fieldDirty = true;
    return true;
  }

  /** Half floats, because WebGL 2 can always interpolate those. */
  private upload(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    data: Float32Array,
    level = 0,
    internalFormat: number = gl.RGBA16F,
    format: number = gl.RGBA
  ): void {
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    // MapLibre tracks these and sets them before its own uploads
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, level, internalFormat, width, height, 0, format, gl.FLOAT, data);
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
    const viewX = Math.max(CLOUD_BOUNDS.minX, Math.min(CLOUD_BOUNDS.maxX, centerX));
    const viewY = Math.max(CLOUD_BOUNDS.minY, Math.min(CLOUD_BOUNDS.maxY, centerY));
    const edgeDetail = zoom >= EDGE_DETAIL_MIN_ZOOM;
    const isVisible = (box: Box) => isBoxInView(box, this.rtcMatrix, zScale);
    const view = [viewX, viewY, zoom, zScale, ...this.rtcMatrix].join();
    if (this.tiles?.view !== view) {
      const patches = selectPatches(viewX, viewY, meshCellSize(zoom), (minX, minY, maxX, maxY) =>
        isVisible({ minX, minY, maxX, maxY, maxZ: MAX_CLOUD_Z })
      );
      this.tiles = { view, list: buildTiles(patches, edgeDetail) };
    }
    const { list } = this.tiles;
    const undersides: Undersides =
      map.getPitch() < UNDERSIDE_MIN_PITCH
        ? 'none'
        : cameraZ(this.rtcMatrix) > MAX_CLOUD_Z * zScale
          ? 'nearEdges'
          : 'all';
    const layers = [
      { texture: gpu.low, offset: NOISE_OFFSETS.low, tiles: sortTiles(list, field.low, 0, isVisible, undersides) },
      { texture: gpu.mid, offset: NOISE_OFFSETS.mid, tiles: sortTiles(list, field.mid, 1, isVisible, undersides) },
    ].filter(({ tiles }) => tiles.data.length > 0);
    if (layers.length === 0) return;

    gl.useProgram(this.program);
    buildRtcMatrix(
      options.defaultProjectionData.mainMatrix,
      CLOUD_ORIGIN_X + Math.fround(viewX),
      CLOUD_ORIGIN_Y + Math.fround(viewY),
      this.viewMatrix
    );
    gl.uniformMatrix4fv(uniforms.u_matrix, false, this.viewMatrix);
    gl.uniform2f(uniforms.u_center, viewX, viewY);
    gl.uniform1f(uniforms.u_z_scale, zScale);
    gl.uniform1f(uniforms.u_opacity, this.opacity);
    gl.uniform1i(uniforms.u_edge_detail, edgeDetail ? 1 : 0);
    gl.uniform1i(uniforms.u_noise, 0);
    gl.uniform1i(uniforms.u_field, 1);
    gl.uniform1i(uniforms.u_noise_far, 2);
    gl.uniform1i(uniforms.u_noise_value, 3);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, gpu.noiseValue);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, gpu.noise);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gpu.noise);
    gl.bindSampler(0, gpu.fullDetail);
    gl.activeTexture(gl.TEXTURE1);

    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    const { grid, patch } = this.attributes;
    gl.bindBuffer(gl.ARRAY_BUFFER, gpu.grid);
    gl.enableVertexAttribArray(grid);
    gl.vertexAttribPointer(grid, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(grid, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, gpu.patches);
    let bytes = 0;
    const starts = layers.map(({ tiles }) => {
      const start = bytes;
      bytes += tiles.data.byteLength;
      return start;
    });
    gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.DYNAMIC_DRAW);
    layers.forEach(({ tiles }, i) => gl.bufferSubData(gl.ARRAY_BUFFER, starts[i], tiles.data));
    gl.enableVertexAttribArray(patch);
    gl.vertexAttribDivisor(patch, 1);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.indices);

    const stride = PATCH_STRIDE_FLOATS * Float32Array.BYTES_PER_ELEMENT;
    const drawClouds = (pass: 'depth' | 'color') => {
      gl.uniform1f(uniforms.u_push, pass === 'depth' ? DEPTH_PUSH : 0);
      layers.forEach(({ texture, offset, tiles }, i) => {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform2f(uniforms.u_offset, offset[0], offset[1]);
        let start = starts[i];
        TILE_GROUPS.forEach(({ underside, ...modes }, group) => {
          const count = tiles.counts[group];
          if (count === 0) return;
          gl.uniform1i(uniforms.u_underside, underside);
          gl.uniform1i(uniforms.u_mode, modes[pass]);
          gl.vertexAttribPointer(patch, PATCH_STRIDE_FLOATS, gl.FLOAT, false, 0, start);
          gl.drawElementsInstanced(gl.TRIANGLES, TILE_CELLS * TILE_CELLS * 6, gl.UNSIGNED_SHORT, 0, count);
          start += count * stride;
        });
      });
    };

    // Pass 1: depth only. Summits pierce the clouds, and only the nearest cloud surface is colored.
    gl.colorMask(false, false, false, false);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    drawClouds('depth');

    // Pass 2: the translucent surfaces that pass 1 found nearest. Never test for the exact depth of
    // pass 1, see DEPTH_PUSH. Writing the depth keeps a surface close behind from being added.
    gl.colorMask(true, true, true, true);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    drawClouds('color');

    // Restore the WebGL state for MapLibre's following symbol layers
    gl.vertexAttribDivisor(patch, 0);
    gl.disableVertexAttribArray(grid);
    gl.disableVertexAttribArray(patch);
    gl.bindTexture(gl.TEXTURE_2D, null);
    for (const unit of [gl.TEXTURE3, gl.TEXTURE2, gl.TEXTURE0]) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.bindSampler(0, null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
  }
}
