import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runInIdleTime } from '../utils/idle-jobs';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it('runs one job at a time, waits while busy and can be stopped', () => {
  const done: number[] = [];
  let busy = true;
  const stop = runInIdleTime([1, 2, 3].map((n) => () => void done.push(n)), () => busy);
  vi.advanceTimersByTime(1000);
  expect(done).toEqual([]);
  busy = false;
  vi.advanceTimersByTime(260); // Asked last after 950 ms
  expect(done).toEqual([1]);
  vi.advanceTimersByTime(50);
  expect(done).toEqual([1, 2]);
  stop();
  vi.advanceTimersByTime(1000);
  expect(done).toEqual([1, 2]);
});
