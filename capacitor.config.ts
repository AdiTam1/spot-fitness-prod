import type { CapacitorConfig } from '@capacitor/cli';

const DEFAULT_PRODUCTION_URL = 'https://fitness.spot-base.com';
const PRODUCTION_APP_URL = (
  process.env.CAPACITOR_SERVER_URL || DEFAULT_PRODUCTION_URL
)
  .trim()
  .replace(/\/+$/, '');

function resolveAllowedHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname;
  } catch {
    return 'fitness.spot-base.com';
  }
}

const config: CapacitorConfig = {
  appId: 'app.spotfitness.mobile',
  appName: 'SPOT Fitness',
  webDir: 'capacitor-shell',
  backgroundColor: '#08090c',
  server: {
    url: PRODUCTION_APP_URL,
    androidScheme: 'https',
    cleartext: false,
    errorPath: 'offline.html',
    allowNavigation: Array.from(
      new Set([resolveAllowedHost(PRODUCTION_APP_URL), 'fitness.spot-base.com'])
    ),
  },
  android: {
    backgroundColor: '#08090c',
    allowMixedContent: false,
    initialFocus: true,
  },
  plugins: {
    CapacitorHttp: {
      // קריטי: משאיר fetch ו-FormData המקוריים של WebView לעבודה תקינה בהעלאת תמונות ופענוח AI
      enabled: false,
    },
    SystemBars: {
      insetsHandling: 'css',
      initialViewportFitValueHint: 'cover',
      // DARK = אייקונים וטקסט בהירים בסטטוס-בר על הרקע הכהה של SPOT
      style: 'DARK',
    },
    PushNotifications: {
      // הסתרה אוטומטית של באנר מערכת כשהאפליקציה פתוחה בחזית (מונע התראות AI כפולות כשהמשתמש במסך)
      presentationOptions: [],
    },
  },
};

export default config;
