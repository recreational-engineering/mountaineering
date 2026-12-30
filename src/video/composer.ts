import { LAYER_LEGENDS, type LayerLegendSpec } from '../config/scales';
import type { BasemapId, LayerId, SeasonMode } from '../types';
import type { VideoStep } from './timeline';

export const VIDEO_WIDTH = 1080;
const PAD = 36;
const CLOCK_H = 104;
const LEGEND_H = 78;
const FOOT_LINE_H = 24;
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

export function buildVideoCredits(opts: {
  basemap: BasemapId;
  season: SeasonMode;
  layers: LayerId[];
  inSwitzerland: boolean;
}): string[] {
  const { basemap, season, layers, inSwitzerland } = opts;
  const avalanche = layers.some((id) => id === 'avalanche-detail' || id === 'avalanche-official');
  const credits = [
    basemap === 'topo' ? '© OpenTopoMap (CC-BY-SA)' : '© Esri World Imagery',
    '© OpenStreetMap contributors',
    ...(inSwitzerland ? ['© swisstopo'] : []),
    '© Mapterhorn',
    '© OpenFreeMap / OpenMapTiles',
    season === 'summer' ? '© Waymarked Trails' : '© OpenSnowMap',
    'Weather: Open-Meteo.com (CC BY 4.0)',
    ...(avalanche ? ['Avalanche: EAWS / Euregio (CC BY 4.0), SLF'] : []),
  ];
  const lines = [credits.join(' · ').replaceAll('© ', '©\u00a0')];
  if (avalanche) {
    lines.push('Avalanche danger is the latest bulletin available for each day. Green ≠ safe.');
  }
  lines.push('Planning aid only. Check official bulletins and conditions on site.');
  return lines;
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

/** Draws the square map view with the date, time and legends attached below it. */
export class VideoComposer {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly legends: LayerLegendSpec[];
  private readonly footLines: string[];

  constructor(layers: LayerId[], credits: string[]) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = VIDEO_WIDTH;
    this.ctx = this.canvas.getContext('2d', { alpha: false })!;
    this.legends = layers.map((id) => LAYER_LEGENDS[id]);
    this.ctx.font = `500 17px ${FONT}`;
    this.footLines = credits.flatMap((c) => wrap(this.ctx, c, VIDEO_WIDTH - 2 * PAD));
    const panelH =
      CLOCK_H + this.legends.length * LEGEND_H + this.footLines.length * FOOT_LINE_H + 24;
    // Video encoders need even dimensions
    this.canvas.height = VIDEO_WIDTH + panelH + (panelH % 2);
  }

  draw(
    map: HTMLCanvasElement,
    crop: SquareCrop,
    step: VideoStep,
    progress01: number,
    warning = ''
  ): void {
    const { ctx, canvas } = this;
    const W = VIDEO_WIDTH;
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, W, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(map, crop.x, crop.y, crop.size, crop.size, 0, 0, W, W);

    ctx.fillStyle = '#cbd5e1';
    ctx.fillRect(0, W, W, 8);
    ctx.fillStyle = '#0369a1';
    ctx.fillRect(0, W, Math.round(W * Math.max(0, Math.min(1, progress01))), 8);

    const clock = formatVideoClock(step);
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#0f172a';
    ctx.textAlign = 'left';
    ctx.font = `600 38px ${FONT}`;
    ctx.fillText(clock.date, PAD, W + (warning ? 46 : 60), W - 2 * PAD - 200);
    if (warning) {
      ctx.fillStyle = '#b45309';
      ctx.font = `600 21px ${FONT}`;
      ctx.fillText(warning, PAD, W + 84, W - 2 * PAD - 200);
      ctx.fillStyle = '#0f172a';
    }
    ctx.textAlign = 'right';
    ctx.font = `700 56px ${FONT}`;
    ctx.fillText(clock.time, W - PAD, W + 60);

    let y = W + CLOCK_H;
    for (const spec of this.legends) {
      this.drawLegend(spec, y);
      y += LEGEND_H;
    }

    ctx.textAlign = 'left';
    ctx.font = `500 17px ${FONT}`;
    ctx.fillStyle = '#475569';
    y += FOOT_LINE_H / 2 + 6;
    for (const line of this.footLines) {
      ctx.fillText(line, PAD, y, W - 2 * PAD);
      y += FOOT_LINE_H;
    }
  }

  private drawLegend(spec: LayerLegendSpec, y: number): void {
    const { ctx } = this;
    const x = 300;
    const w = VIDEO_WIDTH - PAD - x;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#0f172a';
    ctx.font = `600 25px ${FONT}`;
    ctx.fillText(spec.title, PAD, y + 20, x - PAD - 16);

    const stops = parseLegendGradient(spec.gradientCss);
    const grad = ctx.createLinearGradient(x, 0, x + w, 0);
    for (const s of stops) grad.addColorStop(Math.max(0, Math.min(1, s.offset)), s.color);
    ctx.fillStyle = grad;
    ctx.fillRect(x, y + 8, w, 24);

    const labels = [spec.lowLabel, spec.midLabel ?? '', spec.highLabel];
    ctx.fillStyle = '#334155';
    ctx.font = `600 21px ${FONT}`;
    // Clouds have three solid classes, so each label sits under its own block
    const centred = spec.id === 'cloud';
    labels.forEach((label, i) => {
      ctx.textAlign = centred || i === 1 ? 'center' : i === 0 ? 'left' : 'right';
      ctx.fillText(label, x + w * (centred ? (i + 0.5) / 3 : i / 2), y + 50);
    });
  }
}
