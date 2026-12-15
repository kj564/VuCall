import type { Metadata, Viewport } from 'next'
import './globals.css'
import { LazyToaster } from '@/components/vc/lazy-toaster'
import { PwaBootstrap } from '@/components/vc/pwa-bootstrap'

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || ''

export const metadata: Metadata = {
  title: 'VuCall — Terhubung lewat video call',
  description:
    'Chat terenkripsi dan video call 1:1 langsung dari browser. Pasang VuCall ke Home Screen untuk notifikasi pesan dan panggilan.',
  applicationName: 'VuCall',
  keywords: ['VuCall', 'video call', 'WebRTC', 'panggilan video', 'chat terenkripsi'],
  authors: [{ name: 'VuCall' }],
  manifest: `${basePath}/manifest.webmanifest`,
  icons: {
    icon: [
      { url: `${basePath}/icons/icon-192.png`, sizes: '192x192', type: 'image/png' },
      { url: `${basePath}/icons/icon-512.png`, sizes: '512x512', type: 'image/png' },
    ],
    apple: [{ url: `${basePath}/icons/apple-touch-icon.png`, sizes: '180x180' }],
  },
  appleWebApp: {
    capable: true,
    title: 'VuCall',
    statusBarStyle: 'black-translucent',
  },
  openGraph: {
    title: 'VuCall — Terhubung lewat video call',
    description: 'Chat terenkripsi dan video call 1:1 langsung dari browser.',
    siteName: 'VuCall',
    type: 'website',
  },
  twitter: {
    card: 'summary',
    title: 'VuCall — Terhubung lewat video call',
    description: 'Chat terenkripsi dan video call 1:1 langsung dari browser.',
  },
}

export const viewport: Viewport = {
  themeColor: '#000000',
  viewportFit: 'cover',
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="id" className="dark">
      <body className="bg-background font-sans text-foreground antialiased">
        <PwaBootstrap />
        {children}
        <LazyToaster />
      </body>
    </html>
  )
}
