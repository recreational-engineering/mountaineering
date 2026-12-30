import type { MapController } from '../map/map-controller';
import type { LayerId } from '../types';
import { VIDEO_WIDTH, VideoComposer } from './composer';
import { startVideoEncoder, type EncodedVideo } from './encoder';
import {
  clockAt,
  HOLD_FRAMES,
  lastFrame,
  momentAtFrame,
  type VideoMoment,
  type VideoStep,
} from './timeline';

export interface RenderVideoOptions {
  map: MapController;
  /** Recording square relative to the map, in CSS pixels. */
  square: { x: number; y: number; size: number };
  steps: VideoStep[];
  layers: LayerId[];
  notes: string[];
  /**
   * Puts the overlays on the given moment. `warning` is shown with it ('' for none). `settle` is
   * true when tiles must load first; otherwise the map can be drawn and copied at once.
   */
  showMoment: (moment: VideoMoment) => Promise<{ warning: string; settle: boolean }>;
  onProgress: (done: number, total: number) => void;
  signal: AbortSignal;
}

/** Longest time without letting the page paint, take input and show progress. */
const YIELD_AFTER_MS = 60;

/** Lets waiting events run. Unlike timers and animation frames, it is not slowed in background tabs. */
function yieldToPage(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

export async function renderVideo(opts: RenderVideoOptions): Promise<EncodedVideo> {
  const { map, square, steps, signal } = opts;
  await Promise.all(
    ['500 17px Inter', '600 25px Inter', '700 56px Inter'].map((f) => document.fonts.load(f))
  ).catch(() => undefined);

  const composer = new VideoComposer(opts.layers, opts.notes);
  const encoder = await startVideoEncoder(composer.canvas);
  const last = lastFrame(steps.length);
  const endCapture = map.beginCapture(VIDEO_WIDTH / square.size);
  try {
    // Every frame is drawn from its own forecast state. Blending two drawn frames would be faster,
    // but leaves a double edge around moving clouds.
    let lastYield = -Infinity;
    for (let frame = 0; frame <= last; frame++) {
      signal.throwIfAborted();
      const moment = momentAtFrame(steps, frame);
      const { warning, settle } = await opts.showMoment(moment);
      const draw = (canvas: HTMLCanvasElement, scale: number) =>
        composer.draw(
          canvas,
          { x: square.x * scale, y: square.y * scale, size: square.size * scale },
          clockAt(moment),
          last > 0 ? frame / last : 1,
          warning
        );
      if (settle) await map.captureWhenSettled(opts.layers, signal, draw);
      else map.captureNow(draw);
      await encoder.hold(frame === 0 || frame === last ? 1 + HOLD_FRAMES : 1);
      if (frame === last || performance.now() - lastYield >= YIELD_AFTER_MS) {
        opts.onProgress(frame, last);
        await yieldToPage();
        lastYield = performance.now();
      }
    }
    signal.throwIfAborted();
    return await encoder.finish();
  } catch (err) {
    await encoder.cancel().catch(() => undefined);
    throw err;
  } finally {
    endCapture();
  }
}
