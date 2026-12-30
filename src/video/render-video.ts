import type { MapController } from '../map/map-controller';
import type { LayerId } from '../types';
import { VIDEO_WIDTH, VideoComposer } from './composer';
import { startVideoEncoder, type EncodedVideo } from './encoder';
import { framesPerStep, type VideoStep } from './timeline';

export interface RenderVideoOptions {
  map: MapController;
  /** Recording square relative to the map, in CSS pixels. */
  square: { x: number; y: number; size: number };
  steps: VideoStep[];
  layers: LayerId[];
  credits: string[];
  /** Puts the overlays on the given forecast step. Returns a warning to show with it, or ''. */
  showStep: (step: VideoStep) => Promise<string>;
  onProgress: (done: number, total: number) => void;
  signal: AbortSignal;
}

export async function renderVideo(opts: RenderVideoOptions): Promise<EncodedVideo> {
  const { map, square, steps, signal } = opts;
  await Promise.all(
    ['500 17px Inter', '600 25px Inter', '700 56px Inter'].map((f) => document.fonts.load(f))
  ).catch(() => undefined);

  const composer = new VideoComposer(opts.layers, opts.credits);
  const encoder = await startVideoEncoder(composer.canvas);
  const hold = framesPerStep(steps.length);
  const endCapture = map.beginCapture(VIDEO_WIDTH / square.size);
  try {
    for (let i = 0; i < steps.length; i++) {
      signal.throwIfAborted();
      const warning = await opts.showStep(steps[i]);
      await map.captureWhenSettled(opts.layers, signal, (canvas, scale) => {
        composer.draw(
          canvas,
          { x: square.x * scale, y: square.y * scale, size: square.size * scale },
          steps[i],
          steps.length > 1 ? i / (steps.length - 1) : 1,
          warning
        );
      });
      await encoder.hold(hold);
      opts.onProgress(i + 1, steps.length);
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
