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
    backgroundColor: '#dbe4ee',
  },
  plugins: {
    StatusBar: {
      // Capacitor Style.LIGHT renders dark text for light chrome backgrounds
      style: 'LIGHT',
      overlaysWebView: true,
    },
  },
};

export default config;
