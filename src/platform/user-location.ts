import { getNativePosition, isNativeApp, type GpsPosition } from './ios';

/** Longer than both attempts together; some iOS versions never answer at all. */
const NO_ANSWER_MS = 30_000;
const PRECISE: PositionOptions = { enableHighAccuracy: true, timeout: 12_000, maximumAge: 10_000 };
const COARSE: PositionOptions = { enableHighAccuracy: false, timeout: 10_000, maximumAge: 300_000 };
const PERMISSION_DENIED = 1;

export interface UserLocationState {
  on: boolean;
  /** Progress or the reason why there is no position, empty when all is well. */
  message: string;
}

export interface UserLocationCallbacks {
  /** Null takes the marker off the map. */
  onPosition: (pos: GpsPosition | null) => void;
  onState: (state: UserLocationState) => void;
  /** Whether the marker comes back with the next visit. */
  onRemember: (on: boolean) => void;
}

export function blockedLocationHelp(userAgent: string, touchPoints: number): string {
  const ios = /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && touchPoints > 1);
  if (!ios) {
    return 'Location is blocked. Allow it for this site in the browser settings, then tap again.';
  }
  if (/CriOS|FxiOS|EdgiOS/.test(userAgent)) {
    return 'Location is blocked. In iOS Settings, open Privacy & Security › Location Services, switch it on and allow it for this browser. Then tap again.';
  }
  return 'Location is blocked. In iOS Settings, open Privacy & Security › Location Services, switch it on and set Safari Websites to While Using the App. Then set Apps › Safari › Location to Ask and tap again.';
}

function toGpsPosition(pos: GeolocationPosition): GpsPosition {
  return {
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    accuracyM: pos.coords.accuracy,
    altitudeM: pos.coords.altitude ?? null,
  };
}

/**
 * WebKit never asks again on a page where location was refused once, but a new document may ask.
 * Opening the empty frame's document gives it this page's address, which the question shows.
 */
function openFreshGeolocation(): { geolocation: Geolocation; remove: () => void } {
  const frame = document.createElement('iframe');
  frame.title = 'Location';
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText = 'position:fixed;width:1px;height:1px;border:0;opacity:0;pointer-events:none';
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open();
  doc.write('<!doctype html>');
  doc.close();
  return { geolocation: frame.contentWindow!.navigator.geolocation, remove: () => frame.remove() };
}

/** Follows the device position while it is switched on. */
export class UserLocation {
  private readonly callbacks: UserLocationCallbacks;
  private readonly openFresh: typeof openFreshGeolocation;
  private geolocation: Geolocation | undefined =
    typeof navigator === 'undefined' ? undefined : navigator.geolocation;
  private removeFrame: (() => void) | null = null;
  private refused = false;
  private on = false;
  private watchId: number | null = null;
  /** Goes up with every request, so that late answers to older ones are dropped. */
  private request = 0;

  constructor(callbacks: UserLocationCallbacks, openFresh = openFreshGeolocation) {
    this.callbacks = callbacks;
    this.openFresh = openFresh;
    document.addEventListener('visibilitychange', () => {
      // iOS ends a watch in the background without a word
      if (document.hidden) this.stopWatch();
      else if (this.on) this.startWatch();
    });
  }

  switchOff(): void {
    this.end('');
    this.callbacks.onRemember(false);
  }

  /**
   * Asks for the position at once, since browsers tie the question to the tap,
   * and follows it from then on. Rejects with a reason that can be shown.
   */
  async locate(): Promise<GpsPosition> {
    const id = ++this.request;
    this.stopWatch();
    this.callbacks.onState({ on: true, message: 'Locating…' });
    try {
      const pos = await this.askPosition();
      if (id !== this.request) throw new Error('Stopped');
      this.on = true;
      this.callbacks.onPosition(pos);
      this.callbacks.onState({ on: true, message: '' });
      this.callbacks.onRemember(true);
      if (!document.hidden) this.startWatch();
      return pos;
    } catch (err) {
      const denied = (err as Partial<GeolocationPositionError>).code === PERMISSION_DENIED;
      if (denied) this.refused = true;
      if (id !== this.request) throw err;
      const message = denied
        ? blockedLocationHelp(navigator.userAgent, navigator.maxTouchPoints)
        : err instanceof Error
          ? err.message
          : 'No position found. Try again with a clear view of the sky.';
      this.end(message);
      if (denied) this.callbacks.onRemember(false);
      throw new Error(message);
    }
  }

  private async askPosition(): Promise<GpsPosition> {
    if (isNativeApp()) return getNativePosition();
    if (this.refused) {
      this.removeFrame?.();
      const fresh = this.openFresh();
      this.geolocation = fresh.geolocation;
      this.removeFrame = fresh.remove;
      this.refused = false;
    }
    const geo = this.geolocation;
    if (!geo) throw new Error('This browser has no location.');
    const ask = (options: PositionOptions) =>
      new Promise<GeolocationPosition>((resolve, reject) =>
        geo.getCurrentPosition(resolve, reject, options)
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const noAnswer = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('The device did not answer. Tap again and allow location.')),
        NO_ANSWER_MS
      );
    });
    try {
      const answer = ask(PRECISE).catch((err: GeolocationPositionError) => {
        if (err.code === PERMISSION_DENIED) throw err;
        return ask(COARSE);
      });
      return toGpsPosition(await Promise.race([answer, noAnswer]));
    } finally {
      clearTimeout(timer);
    }
  }

  private startWatch(): void {
    this.stopWatch();
    if (!this.geolocation) return;
    this.watchId = this.geolocation.watchPosition(
      (pos) => {
        this.callbacks.onPosition(toGpsPosition(pos));
        this.callbacks.onState({ on: true, message: '' });
      },
      (err) => {
        if (err.code === PERMISSION_DENIED) {
          this.refused = true;
          this.end(blockedLocationHelp(navigator.userAgent, navigator.maxTouchPoints));
          this.callbacks.onRemember(false);
        } else {
          this.callbacks.onState({ on: true, message: 'No signal, showing the last position' });
        }
      },
      { enableHighAccuracy: true, maximumAge: 10_000 }
    );
  }

  private stopWatch(): void {
    if (this.watchId !== null) this.geolocation?.clearWatch(this.watchId);
    this.watchId = null;
  }

  private end(message: string): void {
    this.request++;
    this.on = false;
    this.stopWatch();
    this.callbacks.onPosition(null);
    this.callbacks.onState({ on: false, message });
  }
}
