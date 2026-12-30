import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blockedLocationHelp, UserLocation } from '../platform/user-location';

type Answer = { lat: number; lng: number } | { code: number } | null;

/** Answers each request in turn; null never answers. */
function fakeGeolocation(...answers: Answer[]) {
  const watch: { ok?: PositionCallback; fail?: PositionErrorCallback } = {};
  return {
    watch,
    getCurrentPosition: vi.fn((ok: PositionCallback, fail: PositionErrorCallback) => {
      const a = answers.shift() ?? null;
      if (a && 'code' in a) fail(a as GeolocationPositionError);
      else if (a) ok({ coords: { latitude: a.lat, longitude: a.lng, accuracy: 5 } } as GeolocationPosition);
    }),
    watchPosition: vi.fn((ok: PositionCallback, fail: PositionErrorCallback) => {
      Object.assign(watch, { ok, fail });
      return 7;
    }),
    clearWatch: vi.fn(),
  };
}

const HERE = { lat: 47.27, lng: 11.4 };
let doc: EventTarget & { hidden: boolean };

function setup(geo: ReturnType<typeof fakeGeolocation>, fresh = fakeGeolocation()) {
  vi.stubGlobal('navigator', { geolocation: geo, userAgent: 'iPhone Safari', maxTouchPoints: 5 });
  const callbacks = { onPosition: vi.fn(), onState: vi.fn(), onRemember: vi.fn() };
  const openFresh = vi.fn(() => ({ geolocation: fresh as unknown as Geolocation, remove: vi.fn() }));
  return { ...callbacks, openFresh, location: new UserLocation(callbacks, openFresh) };
}

beforeEach(() => {
  vi.useFakeTimers();
  doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('current location', () => {
  it('asks within the tap, then follows the position', async () => {
    const geo = fakeGeolocation(HERE);
    const t = setup(geo);
    const found = t.location.locate();
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(await found).toMatchObject(HERE);
    expect(t.onState).toHaveBeenLastCalledWith({ on: true, message: '' });
    geo.watch.ok!({ coords: { latitude: 48, longitude: 12, accuracy: 5 } } as GeolocationPosition);
    expect(t.onPosition).toHaveBeenLastCalledWith(expect.objectContaining({ lat: 48, lng: 12 }));
  });

  it('asks again on every tap after a refusal and explains how to allow it', async () => {
    const geo = fakeGeolocation({ code: 1 });
    const fresh = fakeGeolocation({ code: 1 }, HERE);
    const t = setup(geo, fresh);
    await expect(t.location.locate()).rejects.toThrow('Safari Websites');
    expect(t.onState).toHaveBeenLastCalledWith({ on: false, message: expect.stringContaining('iOS Settings') });
    await expect(t.location.locate()).rejects.toThrow('Location is blocked');
    await t.location.locate();
    expect(t.openFresh).toHaveBeenCalledTimes(2);
    expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1);
    expect(fresh.watchPosition).toHaveBeenCalledTimes(1);
    expect(t.onRemember).toHaveBeenLastCalledWith(true);
  });

  it('takes a rough position when the exact one times out', async () => {
    const geo = fakeGeolocation({ code: 3 }, HERE);
    expect(await setup(geo).location.locate()).toMatchObject(HERE);
  });

  it('says so when no position is found or the device never answers', async () => {
    await expect(setup(fakeGeolocation({ code: 2 }, { code: 3 })).location.locate()).rejects.toThrow('No position found');
    const silent = expect(setup(fakeGeolocation(null)).location.locate()).rejects.toThrow('did not answer');
    await vi.advanceTimersByTimeAsync(30_000);
    await silent;
  });

  it('drops an answer that comes after switching off', async () => {
    const geo = fakeGeolocation(HERE);
    const t = setup(geo);
    const found = t.location.locate();
    t.location.switchOff();
    await expect(found).rejects.toThrow('Stopped');
    expect(t.onPosition).toHaveBeenLastCalledWith(null);
    expect(geo.watchPosition).not.toHaveBeenCalled();
  });

  it('follows again after the page was in the background', async () => {
    const geo = fakeGeolocation(HERE);
    await setup(geo).location.locate();
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(geo.clearWatch).toHaveBeenCalledWith(7);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(geo.watchPosition).toHaveBeenCalledTimes(2);
  });

  it('names the settings of the browser in use', () => {
    expect(blockedLocationHelp('iPhone CriOS/140', 5)).not.toContain('Safari');
    expect(blockedLocationHelp('Android Chrome', 5)).not.toContain('iOS');
  });
});
