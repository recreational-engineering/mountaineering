import {
  measureBlock,
  PUFF_INSTANCE_STRIDE_FLOATS as STRIDE,
  type CloudBlock,
  type CloudCluster,
  type CloudField,
} from './cloud-3d-geometry';

/** Decks further apart than this are different clouds, not one that rises or sinks. */
const MAX_DECK_SHIFT_M = 1200;
const EARTH_CIRCUMFERENCE_M = 40075016.68557849;
/** The latest that a new cloud starts to form, as a share of the hour. */
const LATEST_START = 0.4;
/** A cloud forms from, and dissolves into, a low flat patch at its base. */
const SEED_HEIGHT_SHARE = 0.2;

function clusterCentreZ(field: CloudField, cluster: CloudCluster): number {
  let low = Infinity;
  let high = 0;
  for (let i = cluster.start; i < cluster.start + cluster.count; i++) {
    low = Math.min(low, field.instances[i * STRIDE + 4]);
    high = Math.max(high, field.instances[i * STRIDE + 5]);
  }
  return (low + high) / 2;
}

/** Pairs the clouds of one lattice cell by altitude, nearest first. */
function pairClusters(
  a: CloudField,
  inA: CloudCluster[],
  b: CloudField,
  inB: CloudCluster[]
): Array<[CloudCluster | null, CloudCluster | null]> {
  // Mercator heights are stretched by 1/cos(lat), which is about 1.45 across the Alps
  const maxShift = (MAX_DECK_SHIFT_M / EARTH_CIRCUMFERENCE_M) * 1.45;
  const candidates = inA
    .flatMap((ca) =>
      inB.map((cb) => ({
        ca,
        cb,
        shift: Math.abs(clusterCentreZ(a, ca) - clusterCentreZ(b, cb)),
      }))
    )
    .filter((c) => c.shift <= maxShift)
    .sort((p, q) => p.shift - q.shift);

  const pairs: Array<[CloudCluster | null, CloudCluster | null]> = [];
  const used = new Set<CloudCluster>();
  for (const { ca, cb } of candidates) {
    if (used.has(ca) || used.has(cb)) continue;
    used.add(ca).add(cb);
    pairs.push([ca, cb]);
  }
  for (const ca of inA) if (!used.has(ca)) pairs.push([ca, null]);
  for (const cb of inB) if (!used.has(cb)) pairs.push([null, cb]);
  return pairs;
}

function groupByCell(field: CloudField): Map<number, CloudCluster[]> {
  const cells = new Map<number, CloudCluster[]>();
  for (const cluster of field.clusters) {
    const list = cells.get(cluster.cell);
    if (list) list.push(cluster);
    else cells.set(cluster.cell, [cluster]);
  }
  return cells;
}

/**
 * Prepares the change from the clouds of one forecast hour to those of the next. A cloud present
 * in both hours moves, grows, rises or thickens into its later shape. A new cloud forms from a flat
 * patch at its own base, and a vanishing one shrinks back into it. Clouds start to form, or are
 * gone, at different moments within the hour, so that they never change all at once. Growth does
 * not ease out towards the hour, because a stop at every hour would make the motion stutter.
 *
 * At 0 and 1 the result is exactly the field of that hour.
 */
export function createCloudMorph(a: CloudField, b: CloudField): (t: number) => CloudField {
  const from: number[] = [];
  const to: number[] = [];
  /** Per puff: when its change starts and ends within the hour. */
  const starts: number[] = [];
  const ends: number[] = [];
  const blocks: CloudBlock[] = [];
  let cloudCount = 0;

  const read = (field: CloudField, puff: number) =>
    field.instances.subarray(puff * STRIDE, (puff + 1) * STRIDE);
  /** The puff gathered into the centre of its cloud, flat and without extent. */
  const seedOf = (puff: Float32Array, centre: Float32Array): number[] => {
    const seed = Array.from(puff);
    seed[0] = centre[0];
    seed[1] = centre[1];
    seed[2] = 0;
    seed[3] = 0;
    seed[4] = centre[4];
    seed[5] = centre[4] + (puff[5] - centre[4]) * SEED_HEIGHT_SHARE;
    return seed;
  };

  const cellsA = groupByCell(a);
  const cellsB = groupByCell(b);
  const cells = Array.from(new Set([...cellsA.keys(), ...cellsB.keys()])).sort((p, q) => p - q);
  let blockId = -1;
  let blockStart = 0;
  const closeBlock = () => {
    const count = starts.length - blockStart;
    if (count > 0) {
      // Every puff moves on a straight line, so both ends bound all that lies between
      const p = measureBlock(from, blockStart, count);
      const q = measureBlock(to, blockStart, count);
      blocks.push({
        start: blockStart,
        count,
        minX: Math.min(p.minX, q.minX),
        minY: Math.min(p.minY, q.minY),
        maxX: Math.max(p.maxX, q.maxX),
        maxY: Math.max(p.maxY, q.maxY),
        maxZ: Math.max(p.maxZ, q.maxZ),
      });
    }
    blockStart = starts.length;
  };

  for (const cell of cells) {
    const inA = cellsA.get(cell) ?? [];
    const inB = cellsB.get(cell) ?? [];
    const cellBlock = (inA[0] ?? inB[0]).block;
    if (cellBlock !== blockId) {
      closeBlock();
      blockId = cellBlock;
    }
    // A fixed pseudo-random moment per place
    const noise = Math.sin(cell * 12.9898) * 43758.5453;
    const offset = (noise - Math.floor(noise)) * LATEST_START;

    for (const [ca, cb] of pairClusters(a, inA, b, inB)) {
      cloudCount += 1;
      const count = Math.max(ca?.count ?? 0, cb?.count ?? 0);
      for (let i = 0; i < count; i++) {
        const pa = ca && i < ca.count ? read(a, ca.start + i) : null;
        const pb = cb && i < cb.count ? read(b, cb.start + i) : null;
        // The first puff of a cloud sits at its centre
        from.push(...(pa ?? seedOf(pb!, read(ca ? a : b, (ca ?? cb!).start))));
        to.push(...(pb ?? seedOf(pa!, read(cb ? b : a, (cb ?? ca!).start))));
        starts.push(ca ? 0 : offset);
        ends.push(cb ? 1 : 1 - offset);
      }
    }
  }
  closeBlock();

  return (t) => {
    if (t <= 0) return a;
    if (t >= 1) return b;
    const instances = new Float32Array(from.length);
    for (let i = 0; i < starts.length; i++) {
      const k = Math.max(0, Math.min(1, (t - starts[i]) / (ends[i] - starts[i])));
      const o = i * STRIDE;
      for (let f = 0; f < STRIDE; f++) {
        instances[o + f] = from[o + f] + (to[o + f] - from[o + f]) * k;
      }
      // Turn along the shorter way instead of squeezing the puff through its centre
      const angleA = Math.atan2(from[o + 7], from[o + 6]);
      const turn = Math.atan2(
        to[o + 7] * from[o + 6] - to[o + 6] * from[o + 7],
        to[o + 6] * from[o + 6] + to[o + 7] * from[o + 7]
      );
      instances[o + 6] = Math.cos(angleA + turn * k);
      instances[o + 7] = Math.sin(angleA + turn * k);
    }
    return {
      originX: a.originX,
      originY: a.originY,
      instances,
      puffCount: starts.length,
      cloudCount,
      blocks,
      clusters: [],
      highCloudPct: a.highCloudPct.map((v, i) => v + (b.highCloudPct[i] - v) * t),
      grid: a.grid,
      hourIdx: a.hourIdx + (b.hourIdx - a.hourIdx) * t,
    };
  };
}
