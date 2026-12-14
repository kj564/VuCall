import type { Metadata } from 'next'
import './globals.css'
import { Toaster } from '@/hooks/use-toast'

const basePath = process.env.NEXT_PUBLIC_BASE_PATH || ''

export const metadata: Metadata = {
  title: 'VuCall — Terhubung lewat video call',
  description:
    'Mulai panggilan video, buat ruang, dan bagikan tautan undangan dengan VuCall.',
  applicationName: 'VuCall',
  keywords: ['VuCall', 'video call', 'WebRTC', 'panggilan video'],
  authors: [{ name: 'VuCall' }],
  icons: {
    icon: `${basePath}/logo.svg`,
  },
  openGraph: {
    title: 'VuCall — Terhubung lewat video call',
    description: 'Mulai panggilan video dan bagikan tautan undangan dengan mudah.',
    siteName: 'VuCall',
    type: 'website',
  },
  twitter: {
    card: 'summary',
    title: 'VuCall — Terhubung lewat video call',
    description: 'Mulai panggilan video dan bagikan tautan undangan dengan mudah.',
  },
}

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="id" className="dark">
      <body className="bg-background font-sans text-foreground antialiased">
        {children}
        <Toaster />
      </body>
    </html>
  )
}
