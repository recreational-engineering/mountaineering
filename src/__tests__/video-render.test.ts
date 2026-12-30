import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MapController } from '../map/map-controller';
import type { SquareCrop } from '../video/composer';
import { renderVideo, type RenderVideoOptions } from '../video/render-video';
import { buildVideoSteps, HOLD_FRAMES, lastFrame, toStepTime } from '../video/timeline';

const log: string[] = [];
const encoder = {
  hold: vi.fn(async (_frames: number) => {}),
  finish: vi.fn(async () => ({ blob: new Blob(), extension: '.mp4' })),
  cancel: vi.fn(async () => {}),
};
const drawn: { crop: unknown; progress: number; warning: string }[] = [];

vi.mock('maplibre-gl', () => ({ setWorkerUrl: () => {} }));
vi.mock('maplibre-gl/dist/maplibre-gl-worker.mjs?url', () => ({ default: '' }));
vi.mock('../video/encoder', () => ({ startVideoEncoder: async () => encoder }));
vi.mock('../video/composer', () => ({
  VIDEO_WIDTH: 1080,
  VideoComposer: class {
    canvas = {};
    draw(_map: unknown, crop: unknown, _step: unknown, progress: number, warning: string) {
      log.push('draw');
      drawn.push({ crop, progress, warning });
    }
  },
}));

const times = Array.from({ length: 24 }, (_, h) => toStepTime('2026-12-31', h));
const steps = buildVideoSteps(times, times[0], times[4]);
const last = lastFrame(steps.length);
const endCapture = vi.fn();
const beginCapture = vi.fn(() => endCapture);
const crop: SquareCrop = { x: 3, y: 4, size: 1080 };

function run(over: Partial<RenderVideoOptions> = {}) {
  const canvas = {} as HTMLCanvasElement;
  const map = {
    beginCapture,
    captureNow: (draw: (c: HTMLCanvasElement, s: SquareCrop) => void) => {
      log.push('now');
      draw(canvas, crop);
    },
    captureWhenSettled: async (
      _l: unknown,
      _s: unknown,
      draw: (c: HTMLCanvasElement, s: SquareCrop) => void
    ) => {
      log.push('settled');
      draw(canvas, crop);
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

  it('shrinks the map to the square once and copies the part that the map reports', async () => {
    await run({ square: { x: 8, y: 160, size: 374 } });
    expect(beginCapture.mock.calls).toEqual([[{ x: 8, y: 160, size: 374 }, 1080]]);
    expect(drawn.every((d) => d.crop === crop)).toBe(true);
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

/** The parts of a MapLibre map that a recording touches, with MapLibre's rules for size, view and padding. */
function fakeMap(padding = { top: 0, bottom: 0, left: 0, right: 0 }) {
  const attrs = { style: null as string | null };
  const style: Record<string, string> = {};
  const el = {
    style,
    offsetLeft: 0,
    offsetTop: 0,
    get clientWidth() {
      return style.width ? parseFloat(style.width) : 390;
    },
    get clientHeight() {
      return style.height ? parseFloat(style.height) : 752;
    },
    getAttribute: () => attrs.style,
    setAttribute: () => {},
    removeAttribute: () => Object.keys(style).forEach((k) => delete style[k]),
  };
  const state = { fov: 36.87, padding, ratio: 2, bounds: 'alps' as unknown, camera: {} as object };
  const canvas = { width: 780, getContext: () => null };
  const sources: Record<string, { calculateTileZoom?: (...a: number[]) => number }> = { dem: {}, topo: {} };
  const seenFov: number[] = [];
  // Methods sit on the prototype, as in MapLibre
  const terrainTiles = Object.create({
    update(camera: { fov: number }) {
      seenFov.push(camera.fov);
    },
  }) as { update: (camera: { fov: number }) => void };
  const methods = {
    _fadeDuration: 300,
    style: { tileManagers: sources },
    terrain: { tileManager: terrainTiles },
    getContainer: () => el,
    getCanvas: () => canvas,
    getBounds: () => ({ getWest: () => el.clientWidth, getSouth: () => 2, getEast: () => 3, getNorth: () => 4 }),
    getPixelRatio: () => state.ratio,
    setPixelRatio: (r: number) => {
      state.ratio = r;
      canvas.width = Math.round(r * el.clientWidth);
    },
    getVerticalFieldOfView: () => state.fov,
    setVerticalFieldOfView: (f: number) => void (state.fov = f),
    getMaxBounds: () => state.bounds,
    setMaxBounds: (b: unknown) => void (state.bounds = b),
    getCenter: () => 'centre',
    getZoom: () => 11,
    getPadding: () => ({ ...state.padding }),
    setPadding: (p: typeof padding) => void (state.padding = p),
    jumpTo: (c: { padding: typeof padding }) => {
      state.camera = c;
      state.padding = c.padding;
    },
    getSource: (id: string) => sources[id],
    setSourceTileLodParams: (_a: number, _b: number, id: string) => {
      sources[id].calculateTileZoom = (_z, _d, _h, _c, fov) => fov;
    },
    coveringTiles: (o: { calculateTileZoom?: (...a: number[]) => number }) => o.calculateTileZoom?.(1, 1, 1, 1, state.fov),
    redraw: () => {},
  };
  const map = Object.create(methods) as typeof methods;
  const controller = Object.assign(Object.create(MapController.prototype), { map }) as MapController;
  /** Distance from the camera to the point it looks at, and where that point is on the page. */
  const view = () => ({
    distance: el.clientHeight / 2 / Math.tan((state.fov * Math.PI) / 360),
    x: parseFloat(style.left ?? '0') + (state.padding.left + el.clientWidth - state.padding.right) / 2,
    y: parseFloat(style.top ?? '0') + (state.padding.top + el.clientHeight - state.padding.bottom) / 2,
  });
  return { map, el, state, canvas, sources, terrainTiles, seenFov, controller, view };
}

describe('map size while recording', () => {
  const square = { x: 8, y: 160, size: 374 };

  it.each([
    ['a plain view', { top: 0, bottom: 0, left: 0, right: 0 }, 374],
    ['a view that looks at a point above the square', { top: 50, bottom: 461, left: 40, right: 40 }, 374],
  ])('draws only the square of %s, with the camera where it was', (_name, padding, width) => {
    const f = fakeMap(padding);
    const before = f.view();
    const end = f.controller.beginCapture(square, 1080);
    const during = f.view();
    expect(during.distance).toBeCloseTo(before.distance, 6);
    expect(during.x).toBeCloseTo(before.x, 6);
    expect(during.y).toBeCloseTo(before.y, 6);
    expect(Object.values(f.state.padding).every((p) => p >= 0)).toBe(true);
    expect(f.el.clientWidth).toBe(width);
    expect(f.el.clientHeight).toBeLessThan(400);
    let crop: SquareCrop | undefined;
    f.controller.captureNow((_c, c) => (crop = c));
    expect(crop!.size).toBe(1080);
    // The copied part starts at the corner of the square
    expect(parseFloat(f.el.style.left) + crop!.x / f.state.ratio).toBeCloseTo(square.x, 0);
    expect(parseFloat(f.el.style.top) + crop!.y / f.state.ratio).toBeCloseTo(square.y, 0);
    end();
    expect(f.view()).toEqual(before);
  });

  it('keeps the detail of tiles and the area used for labels of the whole view', () => {
    const f = fakeMap();
    const bbox = f.controller.getViewportBbox();
    const end = f.controller.beginCapture(square, 1080);
    expect(f.state.fov).toBeLessThan(30);
    f.terrainTiles.update({ fov: f.state.fov });
    expect(f.seenFov).toEqual([36.87]);
    expect(f.map.coveringTiles({})).toBe(36.87);
    for (const s of Object.values(f.sources)) expect(s.calculateTileZoom!(1, 1, 1, 1, f.state.fov)).toBe(36.87);
    expect(f.controller.getViewportBbox()).toEqual(bbox);
    end();
  });

  it.each(['after a recording', 'when the start fails'])('gives the whole map back %s', (when) => {
    const f = fakeMap();
    if (when === 'after a recording') {
      f.controller.beginCapture(square, 1080)();
    } else {
      f.map.setPadding = () => {
        throw new Error('no');
      };
      expect(() => f.controller.beginCapture(square, 1080)).toThrow('no');
    }
    expect(f.el.style).toEqual({});
    expect(f.state).toMatchObject({ fov: 36.87, ratio: 2, bounds: 'alps', camera: { center: 'centre', zoom: 11 } });
    expect(f.map._fadeDuration).toBe(300);
    expect(f.canvas.width).toBe(780);
    expect(Object.values(f.sources).every((s) => s.calculateTileZoom === undefined)).toBe(true);
    expect(Object.hasOwn(f.map, 'coveringTiles')).toBe(false);
    expect(Object.hasOwn(f.terrainTiles, 'update')).toBe(false);
    expect(Object.hasOwn(f.controller, 'getViewportBbox')).toBe(false);
  });
});
