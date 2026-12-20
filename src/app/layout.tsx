import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';
import './globals.css';
import React from 'react';
import { headers } from 'next/headers';
import {
  ColorSchemeScript,
  DirectionProvider,
  MantineColorsTuple,
  MantineProvider,
  createTheme,
} from '@mantine/core';
import { ThemeMetaSync } from '@/components/ui/ThemeMetaSync';
import { MotionProvider } from '@/components/ui/MotionProvider';
import { InteractionLayer } from '@/components/ui/InteractionLayer';
import { ConflictDecisionHost } from '@/components/ui/ConflictDecisionHost';
import { NumericSelectOnFocus } from '@/components/ui/NumericSelectOnFocus';
import { Notifications } from '@mantine/notifications';
import type { Metadata, Viewport } from 'next';
import { Heebo, Space_Grotesk } from 'next/font/google';

// iOS home-screen launch images (portrait). Safari picks one by CSS device size + pixel ratio.
const IOS_SPLASH: Array<[cssW: number, cssH: number, ratio: number]> = [
  [440, 956, 3],
  [430, 932, 3],
  [428, 926, 3],
  [402, 874, 3],
  [393, 852, 3],
  [390, 844, 3],
  [414, 896, 3],
  [375, 812, 3],
  [414, 896, 2],
  [375, 667, 2],
];
const iosStartupImages = IOS_SPLASH.map(([w, h, r]) => ({
  url: `/splash/apple-splash-${w * r}x${h * r}.png`,
  media: `(device-width: ${w}px) and (device-height: ${h}px) and (-webkit-device-pixel-ratio: ${r}) and (orientation: portrait)`,
}));

export const metadata: Metadata = {
  title: 'SPOT — מערכת תזונה ומעקב ביצועים',
  description:
    'פלטפורמת מעקב תזונה, ארוחות ופענוח AI מתקדם למאמנים ומתאמנים',
  manifest: '/manifest.json',
  // Points agents that read the page HTML to the public guide (see public/llms.txt).
  alternates: { types: { 'text/plain': '/llms.txt' } },
  icons: {
    icon: [
      { url: '/favicon.ico', sizes: 'any' },
      { url: '/icon-192x192.png', sizes: '192x192', type: 'image/png' },
      { url: '/icon-512x512.png', sizes: '512x512', type: 'image/png' },
    ],
    shortcut: ['/favicon.ico'],
    apple: [{ url: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' }],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: 'black-translucent',
    title: 'Spot Fitness',
    startupImage: iosStartupImages,
  },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#000000' },
    { media: '(prefers-color-scheme: light)', color: '#f2f2f4' },
  ],
  width: 'device-width',
  initialScale: 1,
  maximumScale: 1,
  viewportFit: 'cover',
};

// Self-hosted at build time (no render-blocking request to Google Fonts, no font swap flash).
const heebo = Heebo({
  subsets: ['hebrew', 'latin'],
  display: 'swap',
  variable: '--font-heebo',
});
const spaceGrotesk = Space_Grotesk({
  subsets: ['latin'],
  display: 'swap',
  variable: '--font-space-grotesk',
});

const spotOrange: MantineColorsTuple = [
  '#fef5e7',
  '#fae8cb',
  '#f4cf97',
  '#eeb45f',
  '#e99c2f',
  '#e68e13',
  '#d67d09',
  '#be6c03',
  '#a95f00',
  '#935000',
];

// Neutral (non-navy) gray scale used by Mantine's dark color scheme.
const neutralDark: MantineColorsTuple = [
  '#f5f5f5',
  '#c7c7cc',
  '#a8a8a8',
  '#8e8e93',
  '#5a5a5e',
  '#3a3a3c',
  '#2c2c2e',
  '#1c1c1e',
  '#111112',
  '#000000',
];

const theme = createTheme({
  primaryColor: 'orange',
  primaryShade: { dark: 6, light: 6 },
  colors: {
    orange: spotOrange,
    dark: neutralDark,
  },
  white: '#ffffff',
  black: '#0a0a0a',
  defaultRadius: 'lg',
  radius: { xs: '8px', sm: '12px', md: '16px', lg: '22px', xl: '28px' },
  fontFamily:
    'var(--font-heebo), "Heebo", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  fontFamilyMonospace: 'var(--font-space-grotesk), "Space Grotesk", var(--font-heebo), sans-serif',
  headings: {
    fontFamily:
      'var(--font-heebo), "Heebo", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  },
  components: {
    Button: { defaultProps: { radius: 'xl' } },
    Badge: { defaultProps: { radius: 'xl' } },
    SegmentedControl: { defaultProps: { radius: 'xl' } },
    // Decimal keypad everywhere numbers are typed (weights like 68.4 need the separator).
    NumberInput: {
      defaultProps: {
        inputMode: 'decimal',
        hideControls: true,
        allowedDecimalSeparators: ['.', ','],
      },
    },
    // Overlays slide up like native bottom sheets (Modals are restyled as sheets on phones).
    Modal: { defaultProps: { transitionProps: { transition: 'slide-up', duration: 220 } } },
  },
});


// Nonce-based CSP requires per-request rendering: static HTML cannot carry a fresh nonce.
export const dynamic = 'force-dynamic';

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    <html
      lang="he"
      dir="rtl"
      className={`${heebo.variable} ${spaceGrotesk.variable}`}
      suppressHydrationWarning
    >
      <head>
        {/* Defaults to the OS preference; the user's toggle is persisted by Mantine in localStorage. */}
        {/* Browsers hide a script's nonce from the DOM after parsing (CSP), so React sees "" on the client and warns;
            the attribute itself is fine. */}
        <ColorSchemeScript defaultColorScheme="auto" nonce={nonce} suppressHydrationWarning />
      </head>
      <body>
        <DirectionProvider initialDirection="rtl">
          <MantineProvider
            theme={theme}
            defaultColorScheme="auto"
          >
            <ThemeMetaSync />
            <InteractionLayer />
            <NumericSelectOnFocus />
            <Notifications position="top-center" zIndex={300} />
            <ConflictDecisionHost />
            <MotionProvider>{children}</MotionProvider>
          </MantineProvider>
        </DirectionProvider>
      </body>
    </html>
  );
}
