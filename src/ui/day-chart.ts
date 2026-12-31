import type { WeatherPointSample } from '../types';
import { escapeHtml } from '../utils/html';
import { LAST_HOUR } from './hour-scrubber';

const HOURS = LAST_HOUR + 1;
const ROW_H = 26;

const hourOf = (time: string) => Number(time.slice(11, 13));

interface Row {
  title: string;
  /** The day in one short text, beside the row. */
  summary: string;
  /** SVG marks in a box of 24 x 1, with the largest value at the top. */
  marks: string;
}

/** Position of values between 0 at the bottom and 1 at the top. A flat day lies in the middle. */
function scaled(values: number[], from = Math.min(...values), to = Math.max(...values)): number[] {
  return values.map((v) => (to - from < 1e-6 ? 0.5 : (v - from) / (to - from)));
}

const lineMarks = (hours: number[], heights: number[]) =>
  `<polyline points="${hours.map((h, i) => `${h + 0.5},${(0.92 - heights[i] * 0.84).toFixed(3)}`).join(' ')}"/>`;

const barMarks = (hours: number[], heights: number[]) =>
  hours
    .map((h, i) =>
      heights[i] > 0.004
        ? `<rect x="${h + 0.12}" y="${(1 - heights[i]).toFixed(3)}" width="0.76" height="${heights[i].toFixed(3)}"/>`
        : ''
    )
    .join('');

const rangeText = (values: number[], unit: string) => {
  const [low, high] = [Math.round(Math.min(...values)), Math.round(Math.max(...values))];
  return `${low === high ? low : `${low} to ${high}`} ${unit}`.replace(/-/g, '−');
};

/** Time with direct sun, past the mountains around and for a clear sky. */
function sunRow(minutes: number[]): Row {
  const total = minutes.reduce((a, b) => a + b, 0) / 60;
  return {
    title: 'Sun',
    summary: `up to ${total.toFixed(1)} h`,
    marks: barMarks(
      minutes.map((_, h) => h),
      scaled(minutes, 0, 60)
    ),
  };
}

function weatherRows(day: WeatherPointSample[]): Row[] {
  const hours = day.map((s) => hourOf(s.time));
  const temps = day.map((s) => s.temperatureC);
  const gusts = day.map((s) => s.windGustsKmh);
  const precip = day.map((s) => s.precipMm);
  const clouds = day.map((s) => s.cloudTotal);
  const total = precip.reduce((a, b) => a + b, 0);

  return [
    { title: 'Temp', summary: rangeText(temps, '°C'), marks: lineMarks(hours, scaled(temps)) },
    // From 0, so that a calm day looks calm
    { title: 'Gusts', summary: rangeText(gusts, 'km/h'), marks: lineMarks(hours, scaled(gusts, 0, Math.max(60, ...gusts))) },
    { title: 'Precip', summary: `${total.toFixed(1)} mm`, marks: barMarks(hours, scaled(precip, 0, Math.max(2, ...precip))) },
    { title: 'Cloud', summary: rangeText(clouds, '%'), marks: barMarks(hours, scaled(clouds, 0, 100)) },
  ];
}

/** The hours of one day at the pin. Pressing an hour selects it. */
export function buildDayChartHtml(day: WeatherPointSample[], selectedHour: number, sunMinutes?: number[]): string {
  if (day.length < 2 && !sunMinutes) return '';
  const rows = day.length < 2 ? [] : weatherRows(day);
  if (sunMinutes) rows.push(sunRow(sunMinutes));
  const hours = Array.from({ length: HOURS }, (_, h) => h);

  const buttons = hours
    .map((h) => {
      const s = day.find((d) => hourOf(d.time) === h);
      const text = [
        `${String(h).padStart(2, '0')}:00`,
        ...(s
          ? [
              `${s.temperatureC.toFixed(0)} °C`,
              `gusts ${Math.round(s.windGustsKmh)} km/h`,
              `${s.precipMm.toFixed(1)} mm`,
              `cloud ${Math.round(s.cloudTotal)}%`,
            ]
          : []),
        ...(sunMinutes ? [`sun ${Math.round(sunMinutes[h])} min`] : []),
      ].join(' · ');
      const isSelected = h === selectedHour;
      return `<button type="button" class="day-hour" data-hour="${h}" style="left:${(h / HOURS) * 100}%" title="${escapeHtml(text)}" aria-label="${escapeHtml(text)}" aria-pressed="${isSelected}"${isSelected ? '' : ' tabindex="-1"'}></button>`;
    })
    .join('');

  return `
    <div class="day-chart">
      <div class="day-labels">
        ${rows.map((r) => `<div class="day-label"><span>${r.title}</span><strong>${escapeHtml(r.summary)}</strong></div>`).join('')}
      </div>
      <div class="day-plot">
        ${rows
          .map(
            (r) =>
              `<svg viewBox="0 0 ${HOURS} 1" height="${ROW_H}" preserveAspectRatio="none" aria-hidden="true">${r.marks}</svg>`
          )
          .join('')}
        <div class="day-axis" aria-hidden="true">${[0, 6, 12, 18].map((h) => `<span style="left:${(h / HOURS) * 100}%">${h}</span>`).join('')}</div>
        ${buttons}
      </div>
    </div>
  `;
}
