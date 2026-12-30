import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapController } from '../map/map-controller';
import { renderVideo, type RenderVideoOptions } from '../video/render-video';
import { buildVideoSteps, HOLD_FRAMES, lastFrame, toStepTime } from '../video/timeline';

const log: string[] = [];
const encoder = {
  hold: vi.fn(async (_frames: number) => {}),
  finish: vi.fn(async () => ({ blob: new Blob(), extension: '.mp4' })),
  cancel: vi.fn(async () => {}),
};
const drawn: { progress: number; warning: string }[] = [];

vi.mock('../video/encoder', () => ({ startVideoEncoder: async () => encoder }));
vi.mock('../video/composer', () => ({
  VIDEO_WIDTH: 1080,
  VideoComposer: class {
    canvas = {};
    draw(_map: unknown, _crop: unknown, _step: unknown, progress: number, warning: string) {
      log.push('draw');
      drawn.push({ progress, warning });
    }
  },
}));

const times = Array.from({ length: 24 }, (_, h) => toStepTime('2026-12-31', h));
const steps = buildVideoSteps(times, times[0], times[4]);
const last = lastFrame(steps.length);
const endCapture = vi.fn();

function run(over: Partial<RenderVideoOptions> = {}) {
  const canvas = {} as HTMLCanvasElement;
  const map = {
    beginCapture: () => endCapture,
    captureNow: (draw: (c: HTMLCanvasElement, s: number) => void) => {
      log.push('now');
      draw(canvas, 1);
    },
    captureWhenSettled: async (
      _l: unknown,
      _s: unknown,
      draw: (c: HTMLCanvasElement, s: number) => void
    ) => {
      log.push('settled');
      draw(canvas, 1);
    },
  };
  return renderVideo({
    map: map as unknown as MapController,
    square: { x: 0, y: 0, size: 100 },
    steps,
    layers: ['cloud'],
    notes: [],
    showMoment: async () => ({ warning: '', settle: false }),
    onProgress: () => {},
    signal: new AbortController().signal,
    ...over,
  });
}

beforeEach(() => {
  log.length = 0;
  drawn.length = 0;
  vi.clearAllMocks();
  encoder.hold.mockImplementation(async () => {});
  vi.stubGlobal('document', { fonts: { load: async () => [] } });
});
afterEach(() => vi.unstubAllGlobals());

describe('recording loop', () => {
  it('records without animation frames or timers, which stop or slow down in background tabs', async () => {
    const blocked = () => {
      throw new Error('must not be used');
    };
    vi.stubGlobal('requestAnimationFrame', blocked);
    vi.stubGlobal('setTimeout', blocked);
    await run();
    expect(log.filter((l) => l === 'now')).toHaveLength(last + 1);
    expect(log).not.toContain('settled');
  });

  it('waits for loading only on the frames that need it, and draws their warning', async () => {
    let n = 0;
    await run({
      showMoment: async () => (n++ % 10 === 0 ? { warning: 'old', settle: true } : { warning: '', settle: false }),
    });
    const kinds = log.filter((l) => l !== 'draw');
    expect(kinds).toHaveLength(last + 1);
    kinds.forEach((k, i) => expect(k).toBe(i % 10 === 0 ? 'settled' : 'now'));
    drawn.forEach((d, i) => expect(d.warning).toBe(i % 10 === 0 ? 'old' : ''));
  });

  it('holds the first and last frame and encodes every other one once', async () => {
    await run();
    const held = encoder.hold.mock.calls.map(([f]) => f);
    expect(held).toHaveLength(last + 1);
    expect([held[0], held[last]]).toEqual([1 + HOLD_FRAMES, 1 + HOLD_FRAMES]);
    expect(held.slice(1, -1).every((f) => f === 1)).toBe(true);
    expect([drawn[0].progress, drawn[last].progress]).toEqual([0, 1]);
    expect(encoder.finish).toHaveBeenCalledOnce();
    expect(endCapture).toHaveBeenCalledOnce();
  });

  it('does not start a frame before the encoder has taken the one before', async () => {
    let busy = false;
    encoder.hold.mockImplementation(async () => {
      busy = true;
      await new Promise((r) => setTimeout(r));
      busy = false;
    });
    await run({
      showMoment: async () => {
        expect(busy).toBe(false);
        return { warning: '', settle: false };
      },
    });
  });

  it('shows progress now and then, always ends at the last frame, and lets other events run', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const seen: number[] = [];
    let events = 0;
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      events++;
      channel.port2.postMessage(null);
    };
    channel.port2.postMessage(null);
    await run({
      showMoment: async () => {
        now += 10;
        return { warning: '', settle: false };
      },
      onProgress: (done, total) => {
        expect(total).toBe(last);
        seen.push(done);
      },
    });
    channel.port1.close();
    vi.restoreAllMocks();
    expect(seen[0]).toBe(0);
    expect(seen[seen.length - 1]).toBe(last);
    for (let i = 1; i < seen.length - 1; i++) expect(seen[i] - seen[i - 1]).toBe(6);
    expect(events).toBeGreaterThan(1);
  });

  it('stops at once when cancelled, drops the file and gives the map back', async () => {
    const abort = new AbortController();
    let shown = 0;
    const video = run({
      signal: abort.signal,
      showMoment: async () => {
        if (++shown === 5) abort.abort();
        return { warning: '', settle: false };
      },
    });
    await expect(video).rejects.toMatchObject({ name: 'AbortError' });
    expect(shown).toBe(5);
    expect(encoder.cancel).toHaveBeenCalledOnce();
    expect(encoder.finish).not.toHaveBeenCalled();
    expect(endCapture).toHaveBeenCalledOnce();
  });
});
