import { fetchTrailFile, GOAL_KINDS, GOALS_URL, PackedReader } from '../tour/trail-network';
import type { TourGoal } from '../types';
import { fuzzyScore, normalizeText } from './alps-poi';

export interface TourGoalHit extends TourGoal {
  /** Village or town next to it. */
  subtitle: string;
  /** False for goals that no mapped trail reaches: only a ski tour line, or nothing. */
  onTrail: boolean;
}

interface GoalList {
  goals: TourGoalHit[];
  rank: Int32Array;
  /** Names to look through, without accents. Other names of a goal follow after all main names. */
  keys: string[];
  /** Goal that each key belongs to. */
  owner: Int32Array;
  /** Keys that contain each pair of letters. */
  pairs: Map<string, Int32Array>;
}

const MAX_HITS = 8;
/** Keys that get the slow and exact comparison. */
const MAX_COMPARED = 250;

let list: Promise<GoalList> | null = null;

/** Steps around the world in goals.bin. */
const GRID = 2 ** 23;

async function read(data: ArrayBuffer): Promise<GoalList> {
  const r = await PackedReader.open(data);
  const [count, regionCount, altCount] = r.uints(3);
  const x = r.sums(count);
  const y = r.sums(count);
  const ele = r.uints(count);
  const kind = r.uints(count);
  const rank = r.uints(count);
  const region = r.uints(count);
  const altOf = r.uints(altCount);
  const text = r.lines();
  const goals: TourGoalHit[] = [];
  const keys: string[] = [];
  const owners: number[] = [];
  for (let i = 0; i < count; i++) {
    const name = text[regionCount + i];
    goals.push({
      name,
      kind: GOAL_KINDS[kind[i] & 7],
      lng: ((x[i] + 0.5) / GRID) * 360 - 180,
      lat: (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y[i] + 0.5)) / GRID))) * 180) / Math.PI,
      elevationM: ele[i],
      subtitle: text[region[i]],
      onTrail: kind[i] >> 3 === 0,
    });
    keys.push(normalizeText(name));
    owners.push(i);
  }
  for (let k = 0, i = 0; k < altCount; k++) {
    i += altOf[k];
    for (const name of text[regionCount + count + k].split(';')) {
      keys.push(normalizeText(name));
      owners.push(i);
    }
  }
  const lists = new Map<string, number[]>();
  keys.forEach((key, k) => {
    for (const pair of pairsOf(key)) {
      const found = lists.get(pair);
      if (found) found.push(k);
      else lists.set(pair, [k]);
    }
  });
  const pairs = new Map([...lists].map(([pair, found]) => [pair, Int32Array.from(found)]));
  return { goals, rank, keys, owner: Int32Array.from(owners), pairs };
}

function pairsOf(key: string): Set<string> {
  const text = key.replaceAll(' ', '');
  const out = new Set<string>();
  for (let i = 0; i + 1 < text.length; i++) out.add(text.slice(i, i + 2));
  return out;
}

/** Loads the list once. A failed load is tried again by the next call. */
export async function loadGoals(load: () => Promise<ArrayBuffer> = () => fetchTrailFile(GOALS_URL)): Promise<void> {
  list ??= load().then(read);
  try {
    await list;
  } catch (err) {
    list = null;
    throw err;
  }
}

/** Peaks, huts, saddles and lakes with a name like the query, the best known and nearest first. */
export async function searchGoals(
  query: string,
  near?: { lng: number; lat: number },
  only?: TourGoal['kind']
): Promise<TourGoalHit[]> {
  const q = normalizeText(query);
  if (q.length < 2) return [];
  await loadGoals();
  const { goals, rank, keys, owner, pairs } = await list!;
  const isWanted = (k: number) => !only || goals[owner[k]].kind === only;
  const cosLat = Math.cos(((near?.lat ?? 0) * Math.PI) / 180);
  /** Better known and nearer goals win among like names. */
  const bonus = (k: number): number => {
    const g = goals[owner[k]];
    const km = near ? Math.hypot((g.lng - near.lng) * cosLat, g.lat - near.lat) * 111 : 0;
    // The first keys are the main names
    return (k < goals.length ? 0 : -12) + rank[owner[k]] * 1.5 + (near ? 16 * Math.exp(-km / 60) : 0);
  };

  // "huette" and "hutte" are both common ways to type "hütte"
  const spellings = [...new Set([q, q.replace(/([aou])e/g, '$1')])];
  const rough = new Map<number, number>();
  for (const s of spellings) {
    const words = s.split(' ');
    for (let k = 0; k < keys.length; k++) {
      const key = keys[k];
      if (!key.includes(words[0]) || !isWanted(k) || !words.every((w) => key.includes(w))) continue;
      const at = key.indexOf(s);
      const score = (at === 0 ? 85 + (10 * s.length) / key.length : at > 0 && key[at - 1] === ' ' ? 76 : 58) + bonus(k);
      if (score > (rough.get(k) ?? 0)) rough.set(k, score);
    }
  }
  if (rough.size < MAX_HITS && q.length >= 4) {
    const shared = new Uint8Array(keys.length);
    const asked = pairsOf(spellings.at(-1)!);
    for (const pair of asked) for (const k of pairs.get(pair) ?? []) shared[k]++;
    for (let k = 0; k < keys.length; k++) {
      // One wrong letter breaks two pairs
      if (shared[k] < Math.max(2, asked.size * 0.45) || !isWanted(k)) continue;
      const extra = Math.max(0, keys[k].length - q.length);
      const score = (60 * shared[k]) / asked.size - extra + bonus(k) / 4;
      if (!rough.has(k)) rough.set(k, score);
    }
  }

  const best = new Map<number, number>();
  const compared = [...rough].sort((a, b) => b[1] - a[1]).slice(0, MAX_COMPARED);
  for (const [k] of compared) {
    let score = 0;
    for (const s of spellings) {
      score = Math.max(score, fuzzyScore(s, keys[k]), fuzzyScore(s.replaceAll(' ', ''), keys[k].replaceAll(' ', '')) - 3);
    }
    if (score <= 0) continue;
    if (spellings.includes(keys[k])) score += 15;
    score += bonus(k);
    if (score > (best.get(owner[k]) ?? 0)) best.set(owner[k], score);
  }
  const hits = new Map<string, TourGoalHit>();
  for (const [i] of [...best].sort((a, b) => b[1] - a[1])) {
    // A lake in two parts is one goal
    const id = `${goals[i].name}/${goals[i].kind}/${goals[i].subtitle}`;
    if (!hits.has(id)) hits.set(id, { ...goals[i] });
    if (hits.size === MAX_HITS) break;
  }
  return [...hits.values()];
}
