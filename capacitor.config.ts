import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'io.recreationalengineering.mountaineering',
  appName: 'Mountaineering',
  webDir: 'dist',
  ios: {
    contentInset: 'never',
    scrollEnabled: false,
    allowsLinkPreview: false,
    preferredContentMode: 'mobile',
    backgroundColor: '#000000',
  },
  plugins: {
    StatusBar: {
      // Capacitor Style.DARK renders light text for dark backgrounds
      style: 'DARK',
      overlaysWebView: true,
    },
  },
};

export default config;
