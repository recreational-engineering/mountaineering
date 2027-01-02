import { readPrecipFile } from '../data/measured-precip-files';
import type { PrecipPicture, PrecipSourceId } from '../data/measured-precip-sources';

export type PrecipWorkerRequest = { id: number; source: PrecipSourceId; url: string };
export type PrecipWorkerResponse = { id: number; pictures?: Array<[number, PrecipPicture]>; error?: string };

self.onmessage = async ({ data }: MessageEvent<PrecipWorkerRequest>) => {
  const { id, source, url } = data;
  let answer: PrecipWorkerResponse;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(40_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    answer = { id, pictures: readPrecipFile(source, await res.arrayBuffer()) };
  } catch (err) {
    answer = { id, error: String(err) };
  }
  self.postMessage(answer);
};
