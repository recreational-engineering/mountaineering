import catalog from '../public/huts/catalog.json' with { type: 'json' };
import type { CatalogTour } from '../src/tour/catalog';
import { encodeTour } from '../src/tour/tour-code';
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { FakeInternet, SATELLITE_COLORS } from './fake-internet';

/** Downloads an area once and then uses every feature in it without internet. */
test.describe.configure({ mode: 'serial' });

const SPOT = { lat: 47.3, lng: 11.4 };
const LAYERS = {
  sun: /Sun|Shadow/,
  cloud: /Cloud/i,
  wind: /km\/h/,
  temp: /°C/,
  precip: /mm/,
  'avalanche-detail': /%|exposure/i,
  'avalanche-official': /3|considerable/i,
  slope: /°/,
  'snow-height': /cm/,
  'snow-quality': /\d/,
  'new-snow-24': /cm/,
  'new-snow-72': /cm/,
  zones: /No access/,
  'satellite-snow': /Snow, Mon 28 Dec/,
};

let context: BrowserContext;
let profile: string;
let internet: FakeInternet;
let page: Page;
/** When the download started. */
let downloadedAt: Date;
const errors: string[] = [];

const view = (zoom: number, extra = '') =>
  `./#z=${zoom}&lat=${SPOT.lat}&lng=${SPOT.lng}&p=0&d3=0&season=winter&layers=${extra}`;

/** Opens the app like a closed one, not like a link within it. */
async function open(zoom: number, extra = ''): Promise<void> {
  await page?.close();
  page = await context.newPage();
  await page.goto(view(zoom, extra));
  await expect(page.locator('#layer-card-toggle')).toBeVisible();
}

/** The part of the map that no panel covers on any screen. */
async function picture(): Promise<PNG> {
  const { width, height } = page.viewportSize()!;
  const size = { width: 120, height: 120 };
  const clip = { x: width / 2 - 60, y: height * 0.6 - 60, ...size };
  return PNG.sync.read(await page.screenshot({ clip }));
}

function average({ data }: PNG): [number, number, number] {
  const sum = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) for (let c = 0; c < 3; c++) sum[c] += data[i + c];
  return sum.map((v) => v / (data.length / 4)) as [number, number, number];
}

const distance = (a: number[], b: number[]) => Math.hypot(...a.map((v, i) => v - b[i]));

/** The zoom level whose colour the satellite view shows. */
async function satelliteLevel(near: number): Promise<number> {
  const color = average(await picture());
  const levels = SATELLITE_COLORS.map((_, i) => near - i);
  const off = (z: number) => distance(color, SATELLITE_COLORS[z % SATELLITE_COLORS.length]);
  const best = levels.reduce((a, b) => (off(b) < off(a) ? b : a));
  return off(best) < 110 ? best : -1;
}

const isWater = ([r, , b]: number[]) => b > r + 25;

test.beforeAll(async ({ contextOptions, baseURL }, info) => {
  // A profile on disk like a person's browser. In the private window that Playwright opens by itself,
  // the areas are only in memory, and Chromium 153 crashes on GitHub at the end of the desktop download.
  profile = mkdtempSync(join(tmpdir(), 'offline-area-'));
  context = await chromium.launchPersistentContext(profile, { ...contextOptions, ...info.project.use, baseURL });
  internet = new FakeInternet(context, info.project.name === 'phone' ? 'files' : 'points');
  await internet.start();
  context.on('weberror', (e) => errors.push(e.error().message));
});

test.afterEach(() => {
  expect(errors.splice(0), 'errors on the page').toEqual([]);
});

test.afterAll(async () => {
  await context?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
});

test('downloads the area, and shows how far it is', async () => {
  downloadedAt = new Date();
  await open(13.2);
  await page.locator('#tool-settings-btn').click();
  const button = page.locator('#settings-cache-view-btn');
  await button.scrollIntoViewIfNeeded();
  await button.click();

  await expect(page.locator('.offline-progress-wrap')).toBeInViewport();
  await expect(page.locator('.offline-progress-wrap')).toContainText('%');
  await expect(button).toBeInViewport();

  const status = page.locator('#settings-offline-status');
  await expect(status).toContainText('Saved', { timeout: 150_000 });
  await expect(status).toBeInViewport();
  await expect(status).not.toContainText('Missing');
  await expect(status).not.toContainText('less detail');
  await expect(page.locator('.offline-pack-item')).toHaveCount(1);
  expect([...internet.unknown]).toEqual([]);
});

test('opens without internet and shows the satellite view at every zoom', async () => {
  await internet.cut();
  await open(12, '&base=satellite');
  await expect(page.locator('#top-offline-pill')).toBeVisible();
  // The name of the app stays beside the logo on narrow phones
  const size = page.viewportSize()!;
  for (const width of [320, 375, 390]) {
    await page.setViewportSize({ ...size, width });
    await expect(page.locator('.top-brand-title')).toBeVisible();
    await expect(page.locator('#tool-settings-btn')).toBeInViewport({ ratio: 1 });
  }
  await page.setViewportSize(size);
  // Tiles are half the size of the map's own, so the view shows one level more than its zoom
  for (const [zoom, level] of [[10, 11], [13, 14], [15, 16], [17, 16]]) {
    await open(zoom, '&base=satellite');
    await expect.poll(() => satelliteLevel(level), { message: `satellite at zoom ${zoom}` }).toBe(level);
  }
});

test('shows the topo map in full detail when zooming in without internet', async () => {
  await open(12, '&base=topo');
  await expect.poll(async () => distance(average(await picture()), [36, 40, 43]), { message: 'map at zoom 12' }).toBeGreaterThan(4);
  // The way a person gets there, instead of opening the app at the final zoom
  const { width, height } = page.viewportSize()!;
  await page.mouse.move(width / 2, height / 2);
  for (let i = 0; i < 12 && zoomOf() < 15; i++) {
    await page.mouse.wheel(0, -400);
    await page.waitForTimeout(700);
  }
  expect(zoomOf()).toBeGreaterThanOrEqual(15);
  await expect.poll(async () => isWater(average(await picture())), { message: 'finest map level' }).toBe(true);
});

const zoomOf = () => Number(new URLSearchParams(new URL(page.url()).hash.slice(1)).get('z'));

/** Contour lines are drawn in brown. */
test('draws contour lines without internet', async () => {
  await open(13, '&base=topo');
  const brown = async () => {
    const { data } = await picture();
    let n = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i] > data[i + 2] + 14) n++;
    return n;
  };
  await expect.poll(brown).toBeGreaterThan(40);
});

for (const zoom of [12, 15.5]) {
  test(`shows every overlay and its value at zoom ${zoom} without internet`, async () => {
    await open(zoom, '&base=satellite');
    const { width, height } = page.viewportSize()!;
    await page.waitForTimeout(3000);
    await page.mouse.click(width / 2, height * 0.6);
    await expect(page.locator('#point-inspector')).toContainText(/\d+ m/);
    const plain = await picture();
    await setNewSnow(true);

    for (const [id, value] of Object.entries(LAYERS)) {
      await toggle(id);
      await expect(page.locator('#pin-values'), `${id} at the pin`).toContainText(value);
      await expect
        .poll(async () => changed(plain, await picture()), { message: `${id} on the map` })
        .toBeGreaterThan(0.2);
      await expect(page.locator('#legend-bar-mount > *'), `legend of ${id}`).toBeVisible();
      const full = strength(plain, await picture());
      await setOpacity(15);
      await expect
        .poll(async () => strength(plain, await picture()) / full, { message: `${id} follows the opacity slider` })
        .toBeLessThan(0.6);
      await setOpacity(70);
      await toggle(id);
      await expect.poll(async () => changed(plain, await picture()), { message: `${id} switched off` }).toBeLessThan(0.1);
    }
    await expect(page.locator('#legend-bar-mount > *')).toHaveCount(0);
    await setNewSnow(false);
    await page.locator('#layer-card-toggle').click();
    await expect(page.locator('[id^="layer-toggle-new-snow"]')).toHaveCount(0);
    await page.locator('#layer-card-close').click();
  });
}

/** Share of the picture that differs clearly. */
function changed(a: PNG, b: PNG): number {
  let n = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (distance([...a.data.subarray(i, i + 3)], [...b.data.subarray(i, i + 3)]) > 12) n++;
  }
  return n / (a.data.length / 4);
}

/** Mean difference of the picture. */
function strength(a: PNG, b: PNG): number {
  let sum = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    sum += distance([...a.data.subarray(i, i + 3)], [...b.data.subarray(i, i + 3)]);
  }
  return sum / (a.data.length / 4);
}

/** Lists the new snow layers in the menu. */
async function setNewSnow(on: boolean): Promise<void> {
  await page.locator('#tool-settings-btn').click();
  await page.locator('#settings-new-snow-cb').setChecked(on);
  await page.locator('#settings-close-btn').click();
}

/** Moves the one slider that all overlays share. */
async function setOpacity(percent: number): Promise<void> {
  await page.locator('#layer-card-toggle').click();
  await expect(page.locator('#layer-card-expanded input[type="range"]')).toHaveCount(1);
  await page.locator('#layer-opacity').evaluate((el: HTMLInputElement, value) => {
    el.value = String(value);
    el.dispatchEvent(new Event('input'));
  }, percent);
  await page.locator('#layer-card-close').click();
}

/** A slow computer draws the places some seconds after the map, and only then a tap can find them. */
async function tapUntil(x: number, y: number, name: string): Promise<void> {
  await expect(async () => {
    // A hut from the tap before covers the map
    if (await page.locator('.tl-sheet').isVisible()) return;
    await page.mouse.click(x, y);
    await expect(page.locator('#point-inspector')).toContainText(name, { timeout: 1500 });
  }).toPass({ timeout: 30_000 });
}

async function toggle(id: string): Promise<void> {
  await page.locator('#layer-card-toggle').click();
  const box = page.locator(`#layer-toggle-${id}`);
  await box.evaluate((el: HTMLInputElement) => el.click());
  await page.locator('#layer-card-close').click();
}

test('keeps the legend behind open panels', async () => {
  await open(12, 'temp');
  /** Points of the panel where the legend is drawn on top of it. */
  const blocked = (panel: string) =>
    page.locator(panel).evaluate((el) => {
      const { left, top, width, height } = el.getBoundingClientRect();
      let count = 0;
      for (let x = 5; x < width; x += 10) {
        for (let y = 5; y < height; y += 10) {
          if (document.elementFromPoint(left + x, top + y)?.closest('#legend-bar-mount')) count++;
        }
      }
      return count;
    });
  const reachesBottom = async (panel: string) => {
    const box = (await page.locator(panel).boundingBox())!;
    const bar = (await page.locator('#bottom-bar-mount').boundingBox())!;
    expect(box.y + box.height).toBeCloseTo(bar.y, 0);
  };
  await page.locator('#layer-card-toggle').click();
  await reachesBottom('#layer-card-expanded');
  expect(await blocked('#layer-card-expanded')).toBe(0);
  await page.locator('#layer-card-close').click();
  await page.locator('#tool-settings-btn').click();
  await reachesBottom('#settings-panel');
  expect(await blocked('#settings-panel')).toBe(0);
  await page.locator('#settings-close-btn').click();
});

test('shows one overlay at a time without internet', async () => {
  await open(12, 'temp,slope&base=satellite');
  const on = () =>
    page.locator('.layer-item input[id^="layer-toggle-"]:checked').evaluateAll((els) => els.map((el) => el.id));
  await page.locator('#layer-card-toggle').click();
  expect(await on()).toEqual(['layer-toggle-temp']);
  await page.locator('#layer-card-close').click();

  // What the layer shows and the state of its data are on a card of its own
  await page.locator('#layer-card-toggle').click();
  const terrain = page.locator('#layer-card-expanded .panel-section', { hasText: 'Terrain' });
  await expect(terrain.locator('.layer-item-label')).toHaveText(['Restricted', 'Slope Angle', 'Shadow']);
  const bar = page.locator('.maplibregl-ctrl-scale');
  await expect(bar).toBeHidden();
  await page.locator('#scale-toggle').setChecked(true);
  await expect(bar).toBeVisible();
  await page.locator('#scale-toggle').setChecked(false);
  await page.locator('#layer-info-temp').click();
  await expect(page.locator('#layer-info-card')).toContainText(/2 m above the ground.*Data/s);
  await page.locator('#layer-info-close').click();
  await expect(page.locator('#layer-info-card')).toBeHidden();
  await page.locator('#layer-card-close').click();

  await toggle('slope');
  await page.waitForTimeout(2000);
  const switched = await picture();
  await page.locator('#layer-card-toggle').click();
  expect(await on()).toEqual(['layer-toggle-slope']);
  await page.locator('#layer-card-close').click();

  await open(12, 'slope&base=satellite');
  await expect
    .poll(async () => changed(switched, await picture()), { message: 'only slope on the map' })
    .toBeLessThan(0.05);
});

test('changes hour and day, searches and shows tours without internet', async () => {
  await open(13, 'temp');
  const { width, height } = page.viewportSize()!;
  await page.waitForTimeout(2000);
  await page.mouse.click(width / 2, height * 0.6);
  const degrees = async () =>
    Number((await page.locator('#pin-values').textContent())!.replace('−', '-').match(/(-?[\d.]+)\s*°C/)?.[1]);
  await expect.poll(degrees).not.toBeNaN();
  const noon = await degrees();
  await page.locator('#bottom-bar-mount input[type=range]').first().evaluate((el: HTMLInputElement) => {
    el.value = '4';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect.poll(async () => (await degrees()) - noon).toBeCloseTo(-2, 0);
  await page.locator('#date-next-btn').click();
  await expect.poll(async () => (await degrees()) - noon).toBeCloseTo(1, 0);

  await page.locator('#tool-search-btn').click();
  await page.locator('#unified-search-input').fill('Zugspitze');
  await expect(page.locator('#unified-search-results')).toContainText('Zugspitze');
  await page.locator('#unified-search-input').fill('Becherhaus');
  await expect(page.locator('.search-result-btn')).toHaveCount(1);
  await page.locator('.search-result-btn').click();
  await expect(page.locator('.tl-sheet .tl-hero')).toContainText('Becherhaus');
  await page.screenshot({ path: test.info().outputPath('hut.png') });
  await page.locator('.tl-sheet [data-act=plan]').click();
  await expect(page.locator('#tour-panel [data-tour-id]')).toContainText('Becherhaus');

  await openTourList();
  await expect(page.locator('.tl-card').first()).toBeVisible();
  await page.locator('[data-act=close-page]').click();
  await expect(page.locator('#tour-open-list-btn')).toBeVisible();
});

test('hides the time for overlays without one and brings it back for a forecast, a point and a tour', async () => {
  await open(12, 'satellite-snow');
  const time = page.locator('#time-hour-slider');
  await expect(page.locator('#legend-satellite-snow')).toContainText('Newest image Mon 28 Dec');
  await expect(time).toBeHidden();
  await page.screenshot({ path: test.info().outputPath('satellite-snow.png') });
  await page.locator('#tool-settings-btn').click();
  await expect(page.locator('#settings-panel')).toBeVisible();
  await expect(time).toBeHidden();
  await page.locator('#settings-close-btn').click();
  await page.locator('#tool-tour-btn').click();
  await expect(time).toBeVisible();
  await page.locator('#tour-panel-close').click();
  await expect(time).toBeHidden();
  const { width, height } = page.viewportSize()!;
  await page.mouse.click(width / 2, height * 0.6);
  await page.locator('#inspector-expand-btn').click();
  await expect(time).toBeVisible();
  await page.locator('#inspector-close-btn').click();
  await expect(time).toBeHidden();
  const canvas = page.locator('#map canvas');
  const withoutTime = await canvas.boundingBox();
  await toggle('temp');
  await expect(time).toBeVisible();
  for (const id of ['slope', 'zones']) {
    await toggle(id);
    await expect(time).toBeHidden();
    // The map must not move when the bar comes or goes
    expect(await canvas.boundingBox()).toEqual(withoutTime);
    await page.screenshot({ path: test.info().outputPath(`${id}.png`) });
  }
  await expect(page.locator('#legend-zones')).toContainText(/Rules on \w+ \d+ \w+/);
  await toggle('zones');
  await expect(time).toBeVisible();
  expect(await canvas.boundingBox()).toEqual(withoutTime);
});

/** The list has no button of its own in the top bar. */
async function openTourList() {
  await page.locator('#tool-tour-btn').click();
  const back = page.locator('#tour-back-btn');
  if (await back.isVisible()) await back.click();
  await page.locator('#tour-open-list-btn').click();
}

const setHour = (hour: number) =>
  page.locator('#bottom-bar-mount input[type=range]').first().evaluate((el: HTMLInputElement, value) => {
    el.value = String(value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, hour);

test('shows the clouds that the satellite saw for past hours without internet', async () => {
  await open(12, 'cloud');
  const { width, height } = page.viewportSize()!;
  await page.waitForTimeout(2000);
  await page.mouse.click(width / 2, height * 0.6);
  // The app opens on tomorrow, which is cloudy in the forecast. The satellite saw a clear sky today.
  await setHour(23);
  await expect(page.locator('#pin-values')).toContainText('Cloud above');
  await page.locator('#date-prev-btn').click();
  await setHour(0);
  await expect(page.locator('#pin-values')).toContainText('No cloud above');
  // The time slider says from when the newest picture is, and that tomorrow is forecast
  await expect(page.locator('#time-source')).toContainText(/Satellite \d\d:(00|15|30|45)/);
  await page.screenshot({ path: test.info().outputPath('time-source.png') });
  await page.locator('#date-next-btn').click();
  await expect(page.locator('#time-source')).not.toContainText('Satellite');
  await expect(page.locator('#time-source')).toContainText('Forecast');
});

test('shows the precipitation that was measured in past hours without internet', async ({}, info) => {
  test.skip(info.project.name !== 'phone', 'Only the forecast files take measurements');
  await internet.restore();
  const setToday = async () => {
    await open(12, 'precip');
    const { width, height } = page.viewportSize()!;
    await page.waitForTimeout(2000);
    await page.mouse.click(width / 2, height * 0.6);
    await expect(page.locator('#pin-values')).toContainText('1.5 mm/h');
    await page.locator('#date-prev-btn').click();
    await setHour(0);
  };
  await setToday();
  // Far less fell than the forecast for these hours says
  await expect(page.locator('#pin-values')).toContainText(/0\.[3-8] mm\/h/);
  const measured = await page.locator('#pin-values').textContent();
  await expect(page.locator('#time-source')).toContainText(/Measured \d\d:00/);
  // Back to tomorrow, so that the avalanche bulletin saved for the later cases is again that of tomorrow
  await page.locator('#date-next-btn').click();
  await page.waitForTimeout(2000);
  await internet.cut();
  await setToday();
  await expect(page.locator('#pin-values')).toHaveText(measured!);
  await expect(page.locator('#time-source')).toContainText(/Measured \d\d:00/);
  await page.screenshot({ path: info.outputPath('measured.png') });
});

test('adds a tour by its goal and rates it without internet', async () => {
  await open(12);
  await page.locator('#tool-tour-btn').click();
  await page.locator('#tour-create-btn').click();
  await page.locator('#tour-goal-input').fill('Pfeishütte');
  await page.locator('#tour-goal-results button').first().click();
  await page.locator('#tour-suggest-btn').click();
  const route = page.locator('#tour-panel [data-option]').first();
  await expect(route).toContainText(/Drive 1 h \d+/);
  await expect(route).toContainText(/\+\d+ m/);
  await page.locator('#tour-add-btn').click();
  await expect(page.locator('#tour-panel [data-tour-id]')).toContainText('Pfeishütte');

  await openTourList();
  const card = page.locator('.tl-card[data-id^=tour-]');
  await expect(card).toContainText('Only on this device');
  await expect(card.locator('.tl-score', { hasText: 'Weather' }).locator('b')).toHaveText(/^\d+$/, { timeout: 40_000 });

  await card.locator('[data-act=open]').click();
  const sheet = page.locator('.tl-sheet');
  await sheet.locator('[data-act=pano-3]').click();
  await sheet.locator('[data-act=food-2]').click();
  await expect(sheet.locator('.tl-score', { hasText: 'Cost Benefit' }).locator('b')).toHaveText(/^\d+\.\d$/);
  await page.evaluate(() => {
    window.open = (url) => {
      document.body.dataset.opened = String(url);
      return null;
    };
  });
  await sheet.locator('[data-act=save]').click();
  await expect(page.locator('body')).toHaveAttribute('data-opened', /^https:\/\/github\.com\/.+\/issues\/new\?title=Hut/);
  await page.screenshot({ path: test.info().outputPath('own-hut.png') });
  await sheet.locator('[data-act=close]').click();

  await page.locator('#tool-settings-btn').click();
  await page.locator('#settings-home-input').fill('Innsbruck');
  await page.locator('#settings-home-results button').first().click();
  await expect(page.locator('#settings-home-name')).toHaveText('Innsbruck');
  await openTourList();
  await expect(card).toContainText(/Drive\s*\d+ min/);
});

test('lists the huts, filters and compares them, and plans one without internet', async () => {
  await open(12);
  await openTourList();
  const cards = page.locator('.tl-card');
  await page.locator('[data-chip=hut]').click();
  await expect.poll(() => cards.count()).toBeGreaterThan(35);
  await page.locator('[data-act=weather]').click();
  await expect(page.locator('.tl-day')).toBeHidden();
  await expect(cards.first()).toContainText('Seethalerhütte');
  await expect(cards.first()).toContainText('31.3');

  // The worst hut first, then the shortest climb, which starts with the lowest value by itself
  await page.locator('[data-act=sort-menu]').click();
  await page.locator('[data-dir=asc]').click();
  await expect(cards.first()).not.toContainText('Seethalerhütte');
  await page.locator('[data-sort=climb]').click();
  const climbs = async () =>
    (await cards.locator('.tl-mini', { hasText: 'Climb' }).locator('b').allTextContents()).filter((t) => t !== '–').map(parseFloat);
  const rising = await climbs();
  expect(rising).toEqual([...rising].sort((a, b) => a - b));
  await page.locator('[data-dir=desc]').click();
  expect((await climbs())[0]).toBe(rising.at(-1));
  await page.screenshot({ path: test.info().outputPath('sort.png') });

  // From 1000 to 1500 m
  await page.locator('[data-act=filter]').click();
  await expect(page.locator('.tl-sort-menu')).toBeHidden();
  for (const [end, value] of [['min', '1000'], ['max', '1500']]) {
    await page.locator(`[data-limit=climb][data-end=${end}]`).evaluate((el: HTMLInputElement, v) => {
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
  }
  await expect(page.locator('.tl-limit').first()).toContainText('1000 m – 1500 m');
  const within = await climbs();
  expect(within.length).toBeGreaterThan(0);
  expect(within.every((climb) => climb >= 1000 && climb <= 1500)).toBe(true);
  await page.locator('[data-act=reset]').click();
  await page.locator('[data-act=filter]').click();
  await page.locator('[data-act=sort-menu]').click();
  await page.locator('[data-sort=benefit]').click();
  await page.keyboard.press('Escape');
  await expect(cards.first()).toContainText('Seethalerhütte');

  await page.screenshot({ path: test.info().outputPath('list.png') });
  await page.locator('[data-act=filter]').click();
  await page.locator('[data-limit=benefit][data-end=min]').evaluate((el: HTMLInputElement) => {
    el.value = '5';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await expect.poll(() => cards.count()).toBeLessThan(12);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.locator('[data-act=filter]').click();
  await cards.nth(0).locator('[data-act=pick]').click();
  await cards.nth(1).locator('[data-act=pick]').click();
  await page.locator('.tl-tray [data-act=compare]').click();
  await expect(page.locator('.tl-compare-body')).toContainText('Cost Benefit');
  await page.locator('.tl-sheet [data-act=close]').click();

  await cards.filter({ hasText: 'Olpererhütte' }).locator('[data-act=open]').click();
  await expect(page.locator('.tl-sheet')).toContainText('View');
  await page.locator('.tl-sheet [data-act=similar]').click();
  const similar = page.locator('.tl-similar');
  await expect(similar).toHaveCount(10);
  // Without internet a drawing takes the place of the photo
  await expect(similar.locator('.tl-photo')).toHaveCount(10);
  await expect(similar.filter({ hasText: 'Olpererhütte' })).toHaveCount(0);
  expect(await page.evaluate(() => document.querySelector('.tl-sheet-scroll')!.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('similar.png') });
  const hutName = await similar.first().locator('h3').innerText();
  await similar.first().locator('[data-act=add-similar]').click();
  await similar.first().locator('[data-act=open-added]').click();
  await expect(page.locator('.tl-sheet .tl-hero')).toContainText(hutName);
  await expect(page.locator('.tl-sheet')).toContainText('Only on this device');
  await page.screenshot({ path: test.info().outputPath('added.png') });
  await page.locator('.tl-sheet [data-act=close]').click();
  await cards.filter({ hasText: 'Olpererhütte' }).locator('[data-act=open]').click();
  await page.locator('.tl-sheet [data-act=plan]').click();
  await expect(page.locator('#tour-panel [data-tour-id]')).toContainText('Olpererhütte');
  await expect(page.locator('#tour-navigate-btn')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('planner.png') });

  const known = (catalog.tours as unknown as CatalogTour[]).find((t) => t.id === 'olpererhuette')!;
  const changed = { ...known, line: undefined, hut: { ...known.hut!, food: 3 } };
  // A map that still moves writes its place into the address before the app hears of the link
  await page.evaluate((hash) => {
    const place = location.href;
    location.hash = hash;
    history.replaceState(null, '', place);
  }, `tour=${encodeTour(JSON.parse(JSON.stringify(changed)))}`);
  await expect(page.locator('.tl-sheet .tl-notice')).toContainText('Changed by the link: Food: 3 of 3');
  await expect(page.locator('.tl-sheet .tl-notice')).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('link.png') });
});

test('plans a route over own points and shows the own place on it without internet', async () => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: SPOT.lat, longitude: SPOT.lng, accuracy: 8 });
  await open(12);
  const panel = page.locator('#tour-panel');
  await page.locator('#tool-tour-btn').click();
  await page.locator('#tour-create-btn').click();
  await page.locator('#tour-gpx-file-input').setInputFiles({ name: 'empty.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from('<gpx></gpx>') });
  await expect(panel).toContainText('empty.gpx has no track');
  const track = [0, 1, 2].map((i) => `<trkpt lat="${SPOT.lat + i * 0.005}" lon="${SPOT.lng}"><ele>${1500 + i * 100}</ele></trkpt>`);
  const gpx = `<gpx><trk><trkseg>${track.join('')}</trkseg></trk></gpx>`;
  await page.locator('#tour-gpx-file-input').setInputFiles({ name: 'My ridge.gpx', mimeType: 'application/gpx+xml', buffer: Buffer.from(gpx) });
  await expect(panel.locator('[data-tour-id]')).toHaveText('My ridge');
  await page.locator('#tour-back-btn').click();
  await expect(page.locator('#tour-open-list-btn')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('planner-start.png') });
  await page.locator('#tour-create-btn').click();
  await page.screenshot({ path: test.info().outputPath('planner-create.png') });
  await page.locator('#draw-locate-btn').click();
  await expect(panel.locator('.route-points li')).toHaveCount(1);
  await expect(panel.locator('.route-points')).toContainText('My location');
  await page.locator('#tour-goal-input').fill('Pfeishütte');
  await page.locator('#tour-goal-results button').first().click();
  await expect(panel.locator('.route-points li')).toHaveCount(2);
  await expect(page.locator('#tour-add-btn')).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('planner-route.png') });
  await page.locator('#tour-add-btn').click();
  await expect(panel.locator('[data-tour-id]')).toContainText('Pfeishütte');

  await page.locator('#tour-navigate-btn').click();
  await expect(page.locator('#nav-altitude')).toHaveText(/\d+ m/);
  await expect(page.locator('#nav-distance')).toHaveText(/[1-9]\d*\.\d km/);
  await expect(page.locator('#nav-arrival')).toHaveText(/\d\d:\d\d/);
  await expect(page.locator('#nav-section')).toContainText('0%');
  await expect(page.locator('#nav-stop-btn')).toBeInViewport();
  const time = await page.locator('#nav-time').textContent();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('navigation.png') });

  await page.locator('#tool-settings-btn').click();
  const paces = [['skiUp', '1000', '1000 m/h'], ['skiDown', '2000', '2000 m/h'], ['topBreakMin', '60', '60 min']];
  for (const [key, value, text] of paces) {
    await page.locator(`#pace-${key}`).evaluate((el: HTMLInputElement, to) => {
      el.value = to;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }, value);
    await expect(page.locator(`#pace-${key}-val`)).toHaveText(text);
  }
  await page.locator('#pace-skiUp').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('pace.png') });
  await page.locator('#tool-tour-btn').click();
  await expect(page.locator('#nav-time')).not.toHaveText(time!);

  // Phones end apps in the background
  await open(12);
  await expect(page.locator('#nav-distance')).toHaveText(/km/);
  await page.locator('#nav-stop-btn').click();
  await expect(page.locator('#tour-navigate-btn')).toBeVisible();
  await page.locator('#tool-settings-btn').click();
  for (const [key, , text] of paces) await expect(page.locator(`#pace-${key}-val`)).toHaveText(text);
});

test('shows the day at the pin, and keeps the pin and the view when opened again', async () => {
  await open(13, 'temp');
  const { width, height } = page.viewportSize()!;
  await page.waitForTimeout(2000);
  await page.mouse.click(width / 2, height * 0.6);
  await page.locator('#inspector-expand-btn').click();
  await expect(page.locator('.day-hour')).toHaveCount(24);
  await expect(page.locator('.day-chart')).toContainText(/Sun\s*up to \d+\.\d h/);
  await expect(page.locator('#point-inspector')).toContainText('SLABS');
  await page.locator('.day-hour[data-hour="8"]').click();
  await expect(page.locator('#time-hour-display')).toHaveText('08:00');
  await expect(page.locator('.day-hour[data-hour="8"]')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => page.url()).toMatch(/hour=8.*pin=47/);

  await page.reload();
  await expect(page.locator('#point-inspector')).toContainText(/\d+ m/);
  await expect(page.locator('#time-hour-display')).toHaveText('08:00');

  await page.close();
  page = await context.newPage();
  await page.goto('./');
  await expect.poll(zoomOf).toBeCloseTo(13, 1);
  await expect(page.locator('#point-inspector')).toHaveCount(0);
  await expect(page.locator('#time-hour-display')).toHaveText('12:00');
});

test('shows a hut and the closed area around it without internet', async () => {
  await open(14, 'zones');
  const { width, height } = page.viewportSize()!;
  const card = page.locator('#point-inspector');
  await tapUntil(width / 2, height / 2, 'Testhütte');
  // The same view as in the tour list, over the map
  await expect(page.locator('.tl-sheet .tl-hero')).toContainText('Testhütte');
  await expect(page.locator('.tl-page')).toBeHidden();
  await page.locator('.tl-sheet [data-act=close]').click();
  await expect(page.locator('.tl-sheet')).toHaveCount(0);
  await expect(page.locator('#pin-value-zones strong')).toHaveText('No access');
  await page.locator('#inspector-expand-btn').click();
  await expect(page.locator('#inspector-hut')).toContainText(/Jun-Oct.*8 beds/s);
  await expect(page.locator('#inspector-zones')).toContainText(/Ruhezone.*Naturschutzgebiet Test\s*Restricted · Nature reserve/s);
  await expect(card).toContainText('Seen by satellite');
});

test('shows a weather station beside the forecast without internet, only when switched on', async () => {
  await open(14);
  const { width, height } = page.viewportSize()!;
  const atStation = { x: width / 2 + (0.005 / 360) * 512 * 2 ** 14, y: height / 2 };
  await page.waitForTimeout(2500);
  await page.mouse.click(atStation.x, atStation.y);
  await page.locator('#inspector-expand-btn').click();
  await expect(page.locator('#inspector-station')).toHaveCount(0);
  await page.locator('#inspector-close-btn').click();

  const setStations = async (on: boolean) => {
    await page.locator('#tool-settings-btn').click();
    await page.locator('#settings-stations-cb').setChecked(on);
    await page.locator('#settings-close-btn').click();
  };
  await setStations(true);
  await tapUntil(atStation.x, atStation.y, 'Teststation');
  await page.locator('#inspector-expand-btn').click();
  await expect(page.locator('#inspector-station')).toContainText(/123 cm\s*\d+ cm.*\+7 cm.*31 km\/h W\s*\d+ km\/h/s);
  await setStations(false);
});

/** Goes to a day without a bulletin and back to the one that the notice names. */
async function checkBulletinDay(): Promise<void> {
  await open(12, 'avalanche-official');
  const notice = page.locator('#bulletin-notice');
  await page.locator('#date-next-btn').click();
  await expect(notice).toBeInViewport();
  await expect(notice).toContainText(/bulletin for \w+ \d+ \w+$/);
  const [, day, month] = (await notice.innerText()).match(/(\d+) (\w+)$/)!;
  const shownDay = page.locator('#date-display');
  const isSaved = new RegExp(`${month} ${day}$`);
  // Two days back instead of one if midnight has passed since the download
  for (let i = 0; i < 2 && !isSaved.test(await shownDay.innerText()); i++) await page.locator('#date-prev-btn').click();
  await expect(shownDay).toHaveText(isSaved);
  await expect(notice).toBeHidden();
}

test('names the day of the saved avalanche bulletin when another day is selected', checkBulletinDay);

test('says so when a download is not possible, and stays usable', async () => {
  await open(13);
  await page.locator('#tool-settings-btn').click();
  await page.locator('#settings-cache-view-btn').click();
  await expect(page.locator('#settings-offline-status')).toContainText('No internet connection');
  await expect(page.locator('#settings-cache-view-btn')).toBeEnabled();
  await expect(page.locator('.offline-pack-item')).toHaveCount(1);
});

test('names the day of the saved avalanche bulletin on the day after the download', async () => {
  // Counted from the download, because midnight may have passed since then. The app does not offer older days.
  const nextDay = new Date(downloadedAt);
  nextDay.setDate(nextDay.getDate() + 1);
  nextDay.setHours(12, 0, 0, 0);
  await context.clock.install({ time: nextDay });
  await checkBulletinDay();
});
