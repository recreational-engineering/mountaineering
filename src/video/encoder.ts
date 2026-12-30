import { VIDEO_FPS } from './timeline';

export interface EncodedVideo {
  blob: Blob;
  extension: string;
}

export interface VideoEncoderSession {
  /** Adds the current canvas content for `frames` video frames. */
  hold(frames: number): Promise<void>;
  finish(): Promise<EncodedVideo>;
  cancel(): Promise<void>;
}

/** Encodes on the device. MP4/H.264 plays and shares everywhere; WebM is the fallback. */
export async function startVideoEncoder(canvas: HTMLCanvasElement): Promise<VideoEncoderSession> {
  if (typeof VideoEncoder === 'undefined') {
    throw new Error('This browser cannot create videos. Please update it or use Chrome, Edge or Safari.');
  }
  const mb = await import('mediabunny');
  const size = { width: canvas.width, height: canvas.height };
  const codec =
    (await mb.getFirstEncodableVideoCodec(['avc'], size)) ??
    (await mb.getFirstEncodableVideoCodec(['vp9', 'vp8'], size));
  if (!codec) throw new Error('This browser has no video encoder for this size.');

  const format =
    codec === 'avc'
      ? new mb.Mp4OutputFormat({ fastStart: 'in-memory' })
      : new mb.WebMOutputFormat();
  const target = new mb.BufferTarget();
  const output = new mb.Output({ format, target });
  // Default latency and hardware settings on purpose: 'realtime' may drop frames, and asking for
  // hardware turns off the browser's own fallback to software
  const source = new mb.VideoSampleSource({ codec, bitrate: 10_000_000, keyFrameInterval: 2 });
  output.addVideoTrack(source, { frameRate: VIDEO_FPS });
  await output.start();

  let frame = 0;
  return {
    async hold(frames) {
      // Read the canvas once; real repeated frames play in more players than one long frame
      const sample = new mb.VideoSample(canvas, {
        timestamp: frame / VIDEO_FPS,
        duration: 1 / VIDEO_FPS,
      });
      try {
        for (let i = 0; i < frames; i++, frame++) {
          sample.setTimestamp(frame / VIDEO_FPS);
          // Waits while the encoder is behind, so memory stays bounded
          await source.add(sample);
        }
      } finally {
        sample.close();
      }
    },
    async finish() {
      await output.finalize();
      if (!target.buffer) throw new Error('The video file came out empty.');
      return {
        blob: new Blob([target.buffer], { type: format.mimeType }),
        extension: format.fileExtension,
      };
    },
    async cancel() {
      if (output.state === 'pending' || output.state === 'started') await output.cancel();
    },
  };
}
