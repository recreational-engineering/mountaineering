import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { Geolocation } from '@capacitor/geolocation';
import { Network } from '@capacitor/network';
import { Share } from '@capacitor/share';
import { StatusBar, Style } from '@capacitor/status-bar';

export type RuntimePlatform = 'ios' | 'android' | 'web';

export interface GpsPosition {
  lat: number;
  lng: number;
  accuracyM: number;
  altitudeM: number | null;
}

type ConnectivityListener = (online: boolean) => void;

let platformInitialized = false;
let onlineState: boolean =
  typeof navigator === 'undefined' ? true : navigator.onLine !== false;
let onlineOverrideForTest: boolean | null = null;
const connectivityListeners = new Set<ConnectivityListener>();

export function getRuntimePlatform(): RuntimePlatform {
  const platform = Capacitor.getPlatform();
  if (platform === 'ios' || platform === 'android') return platform;
  return 'web';
}

export function isNativeApp(): boolean {
  return Capacitor.isNativePlatform();
}

export function isNativeIos(): boolean {
  return getRuntimePlatform() === 'ios' && isNativeApp();
}

export function isDeviceOnline(): boolean {
  if (onlineOverrideForTest !== null) return onlineOverrideForTest;
  return onlineState;
}

export function setDeviceOnlineForTest(online: boolean | null): void {
  onlineOverrideForTest = online;
  if (online !== null) {
    onlineState = online;
  }
}

function setOnlineState(next: boolean): void {
  if (onlineState === next) return;
  onlineState = next;
  for (const listener of connectivityListeners) {
    try {
      listener(next);
    } catch {
      // Isolate listener errors
    }
  }
}

export function onConnectivityChange(cb: ConnectivityListener): () => void {
  connectivityListeners.add(cb);
  return () => {
    connectivityListeners.delete(cb);
  };
}

export async function initNativePlatform(): Promise<void> {
  if (platformInitialized) return;
  platformInitialized = true;

  if (typeof document !== 'undefined' && isNativeIos()) {
    document.documentElement.classList.add('ios-native');
  }

  if (isNativeApp()) {
    if (isNativeIos()) {
      try {
        await StatusBar.setOverlaysWebView({ overlay: true });
      } catch {
        // Ignore on unsupported runtimes
      }
      try {
        // Capacitor Style.Light renders dark text for light backgrounds
        await StatusBar.setStyle({ style: Style.Light });
      } catch {
        // Ignore on unsupported runtimes
      }
    }

    try {
      const status = await Network.getStatus();
      setOnlineState(status.connected);
      await Network.addListener('networkStatusChange', (nextStatus) => {
        setOnlineState(nextStatus.connected);
      });
    } catch {
      // Fallback to browser navigator.onLine
      setOnlineState(typeof navigator === 'undefined' ? true : navigator.onLine !== false);
    }
  } else if (typeof window !== 'undefined') {
    setOnlineState(typeof navigator === 'undefined' ? true : navigator.onLine !== false);
    window.addEventListener('online', () => setOnlineState(true));
    window.addEventListener('offline', () => setOnlineState(false));
  }
}

export async function getCurrentGpsPosition(): Promise<GpsPosition> {
  if (isNativeApp()) {
    try {
      const perms = await Geolocation.checkPermissions();
      if (perms.location !== 'granted' && perms.coarseLocation !== 'granted') {
        const req = await Geolocation.requestPermissions();
        if (req.location !== 'granted' && req.coarseLocation !== 'granted') {
          throw new Error('Location permission denied');
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'Location permission denied') {
        throw err;
      }
    }

    const pos = await Geolocation.getCurrentPosition({
      enableHighAccuracy: true,
      timeout: 12000,
      maximumAge: 5000,
    });
    return {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracyM: pos.coords.accuracy,
      altitudeM: pos.coords.altitude ?? null,
    };
  }

  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    throw new Error('GPS geolocation is unavailable in this browser');
  }

  return new Promise<GpsPosition>((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracyM: pos.coords.accuracy,
          altitudeM: pos.coords.altitude ?? null,
        });
      },
      (err) => {
        reject(new Error(err.message || 'Unable to acquire GPS fix'));
      },
      {
        enableHighAccuracy: true,
        timeout: 12000,
        maximumAge: 5000,
      }
    );
  });
}

export async function exportGpxFile(filename: string, xml: string): Promise<void> {
  const safeName = filename.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'tour.gpx';

  if (isNativeApp()) {
    const result = await Filesystem.writeFile({
      path: safeName,
      data: xml,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    await Share.share({
      title: safeName,
      text: 'GPX tour track exported from Mountaineering',
      url: result.uri,
      dialogTitle: 'Export GPX Track',
    });
    return;
  }

  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return;
  }
  const blob = new Blob([xml], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  a.click();
  URL.revokeObjectURL(url);
}

/** True if this device can hand a video file to other apps. */
export function canShareVideo(file: File): boolean {
  if (isNativeApp()) return true;
  return typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
}

/** Opens the system share sheet with the video. On iOS that sheet also offers "Save Video". */
export async function shareVideoFile(file: File): Promise<void> {
  if (!isNativeApp()) {
    await navigator.share({ files: [file], title: 'Mountaineering conditions' });
    return;
  }
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the video'));
    reader.readAsDataURL(file);
  });
  const saved = await Filesystem.writeFile({ path: file.name, data, directory: Directory.Cache });
  await Share.share({
    title: 'Mountaineering conditions',
    files: [saved.uri],
    dialogTitle: 'Share video',
  });
}

export async function downloadVideoFile(file: File, url: string): Promise<void> {
  if (isNativeApp()) {
    // A web view has no downloads folder: the share sheet saves to Photos or Files
    await shareVideoFile(file);
    return;
  }
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
}
