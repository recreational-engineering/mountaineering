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
  /** Puts the overlays on the given moment. Returns a warning to show with it, or ''. */
  showMoment: (moment: VideoMoment) => Promise<string>;
  onProgress: (done: number, total: number) => void;
  signal: AbortSignal;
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
    for (let frame = 0; frame <= last; frame++) {
      signal.throwIfAborted();
      const moment = momentAtFrame(steps, frame);
      const warning = await opts.showMoment(moment);
      await map.captureWhenSettled(opts.layers, signal, (canvas, scale) => {
        composer.draw(
          canvas,
          { x: square.x * scale, y: square.y * scale, size: square.size * scale },
          clockAt(moment),
          last > 0 ? frame / last : 1,
          warning
        );
      });
      await encoder.hold(frame === 0 || frame === last ? 1 + HOLD_FRAMES : 1);
      opts.onProgress(frame, last);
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
