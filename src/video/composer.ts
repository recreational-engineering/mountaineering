import { APP_ADDRESS, LOGO_PATHS } from '../config/brand';
import { LAYER_LEGENDS, type LayerLegendSpec } from '../config/scales';
import type { LayerId } from '../types';
import type { VideoStep } from './timeline';

export const VIDEO_WIDTH = 1080;
const PAD = 36;
const CLOCK_H = 104;
const LEGEND_H = 78;
const BRAND_H = 92;
const FOOT_LINE_H = 24;
const PROGRESS_H = 8;
const BACKGROUND = '#0f1114';
const FONT = "Inter, -apple-system, 'Segoe UI', Roboto, sans-serif";

export interface GradientStop {
  offset: number;
  color: string;
}

/** Reads the `linear-gradient(90deg, #hex a% [b%], …)` strings that the on-screen legend uses. */
export function parseLegendGradient(css: string): GradientStop[] {
  const stops: GradientStop[] = [];
  for (const m of css.matchAll(/(#[0-9a-f]{3,8}|rgba?\([^)]*\))\s+([\d.]+)%(?:\s+([\d.]+)%)?/gi)) {
    stops.push({ offset: Number(m[2]) / 100, color: m[1] });
    if (m[3] !== undefined) stops.push({ offset: Number(m[3]) / 100, color: m[1] });
  }
  return stops;
}

/** Safety notes below the legend. Data credits and the interpolation note are left out on request of the owner. */
export function buildVideoNotes(layers: LayerId[]): string[] {
  return layers.some((id) => id === 'avalanche-detail' || id === 'avalanche-official')
    ? ['Latest avalanche bulletin available for each day. Green ≠ safe.']
    : [];
}

function wrap(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (line && ctx.measureText(next).width > maxWidth) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function formatVideoClock(step: VideoStep): { date: string; time: string } {
  const [y, m, d] = step.date.split('-').map(Number);
  return {
    date: new Date(y, m - 1, d).toLocaleDateString(undefined, {
      weekday: 'long',
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }),
    time: step.time.slice(11, 16),
  };
}

export interface SquareCrop {
  x: number;
  y: number;
  size: number;
}

/** Draws the square map view with the date, time, legends and app name attached below it. */
export class VideoComposer {
  readonly canvas: HTMLCanvasElement;
  private readonly out: CanvasRenderingContext2D;
  /** Everything below the map. Drawn once, except the clock, and copied into each frame. */
  private readonly panel: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private clockKey = '';
  private readonly legends: LayerLegendSpec[];
  private readonly footLines: string[];

  constructor(layers: LayerId[], notes: string[]) {
    this.canvas = document.createElement('canvas');
    this.panel = document.createElement('canvas');
    this.canvas.width = this.panel.width = VIDEO_WIDTH;
    this.out = this.canvas.getContext('2d', { alpha: false })!;
    this.ctx = this.panel.getContext('2d', { alpha: false })!;
    this.legends = layers.map((id) => LAYER_LEGENDS[id]);
    this.ctx.font = `500 17px ${FONT}`;
    this.footLines = notes.flatMap((c) => wrap(this.ctx, c, VIDEO_WIDTH - 2 * PAD));
    // Without notes, the space below the logo equals the side margin
    const footH = this.footLines.length > 0 ? this.footLines.length * FOOT_LINE_H + 24 : 14;
    const panelH = CLOCK_H + this.legends.length * LEGEND_H + BRAND_H + footH;
    // Video encoders need even dimensions
    this.panel.height = panelH + (panelH % 2);
    this.canvas.height = VIDEO_WIDTH + this.panel.height;
    this.drawPanel();
  }

  draw(
    map: HTMLCanvasElement,
    crop: SquareCrop,
    step: VideoStep,
    progress01: number,
    warning = ''
  ): void {
    this.drawClock(step, warning);
    const { out } = this;
    const W = VIDEO_WIDTH;
    out.fillStyle = BACKGROUND;
    out.fillRect(0, 0, W, W);
    out.imageSmoothingQuality = 'high';
    out.drawImage(map, crop.x, crop.y, crop.size, crop.size, 0, 0, W, W);
    out.drawImage(this.panel, 0, W);
    out.fillStyle = '#2f343b';
    out.fillRect(0, W, W, PROGRESS_H);
    out.fillStyle = '#f4f5f7';
    out.fillRect(0, W, Math.round(W * Math.max(0, Math.min(1, progress01))), PROGRESS_H);
  }

  private drawPanel(): void {
    const { ctx, panel } = this;
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, VIDEO_WIDTH, panel.height);
    ctx.textBaseline = 'middle';
    let y = CLOCK_H;
    for (const spec of this.legends) {
      this.drawLegend(spec, y);
      y += LEGEND_H;
    }
    this.drawBrand(y);
    y += BRAND_H;

    ctx.textAlign = 'left';
    ctx.font = `500 17px ${FONT}`;
    ctx.fillStyle = '#8f97a2';
    y += FOOT_LINE_H / 2 + 6;
    for (const line of this.footLines) {
      ctx.fillText(line, PAD, y, VIDEO_WIDTH - 2 * PAD);
      y += FOOT_LINE_H;
    }
  }

  /** Text is slow to draw, so the clock is only redrawn when its reading changes. */
  private drawClock(step: VideoStep, warning: string): void {
    const key = `${step.time}|${warning}`;
    if (key === this.clockKey) return;
    this.clockKey = key;
    const { ctx } = this;
    const W = VIDEO_WIDTH;
    ctx.fillStyle = BACKGROUND;
    ctx.fillRect(0, 0, W, CLOCK_H);
    const clock = formatVideoClock(step);
    ctx.fillStyle = '#f4f5f7';
    ctx.textAlign = 'left';
    ctx.font = `600 38px ${FONT}`;
    ctx.fillText(clock.date, PAD, warning ? 46 : 60, W - 2 * PAD - 200);
    if (warning) {
      ctx.fillStyle = '#fbbf24';
      ctx.font = `600 21px ${FONT}`;
      ctx.fillText(warning, PAD, 84, W - 2 * PAD - 200);
      ctx.fillStyle = '#f4f5f7';
    }
    ctx.textAlign = 'right';
    ctx.font = `700 56px ${FONT}`;
    ctx.fillText(clock.time, W - PAD, 60);
  }

  private drawBrand(y: number): void {
    const { ctx } = this;
    const logo = 56;
    ctx.save();
    ctx.translate(PAD, y + 14);
    ctx.scale(logo / 24, logo / 24);
    ctx.strokeStyle = '#f4f5f7';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const d of LOGO_PATHS) ctx.stroke(new Path2D(d));
    ctx.restore();

    const x = PAD + logo + 20;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#f4f5f7';
    ctx.font = `600 25px ${FONT}`;
    ctx.fillText('MOUNTAINEERING WEB APP', x, y + 28);
    ctx.fillStyle = '#c3c8cf';
    ctx.font = `500 21px ${FONT}`;
    ctx.fillText(APP_ADDRESS, x, y + 60, VIDEO_WIDTH - PAD - x);
  }

  private drawLegend(spec: LayerLegendSpec, y: number): void {
    const { ctx } = this;
    const x = 300;
    const w = VIDEO_WIDTH - PAD - x;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#f4f5f7';
    ctx.font = `600 25px ${FONT}`;
    ctx.fillText(spec.title, PAD, y + 20, x - PAD - 16);

    const stops = parseLegendGradient(spec.gradientCss);
    const grad = ctx.createLinearGradient(x, 0, x + w, 0);
    for (const s of stops) grad.addColorStop(Math.max(0, Math.min(1, s.offset)), s.color);
    ctx.fillStyle = grad;
    ctx.fillRect(x, y + 8, w, 24);

    ctx.fillStyle = '#c3c8cf';
    ctx.font = `600 21px ${FONT}`;
    if (spec.segments) {
      const total = spec.segments.reduce((sum, s) => sum + s.weight, 0);
      let from = x;
      for (const s of spec.segments) {
        const width = (w * s.weight) / total;
        const label = s.ends ? `${s.label} ${s.ends[0]}–${s.ends[1]}` : s.label;
        ctx.textAlign = 'center';
        ctx.fillText(label, from + width / 2, y + 50, width - 6);
        from += width;
      }
      return;
    }

    const labels = [spec.lowLabel, spec.midLabel ?? '', spec.highLabel];
    // Clouds have three solid classes, so each label sits under its own block
    const centred = spec.id === 'cloud';
    labels.forEach((label, i) => {
      ctx.textAlign = centred || i === 1 ? 'center' : i === 0 ? 'left' : 'right';
      ctx.fillText(label, x + w * (centred ? (i + 0.5) / 3 : i / 2), y + 50);
    });
  }
}
