'use client'

import { Suspense, lazy, useEffect } from 'react'
import { useSearchParamsState } from '@/lib/router'
import { Lobby } from '@/components/vc/lobby'
// Call room + WebRTC adalah chunk lazy: pengguna yang hanya membuka
// Chats tidak mengunduh mesin panggilan. Ini pagar bobot utama VuCall.
const Toaster = lazy(() =>
  import('@/hooks/use-toast').then((module) => ({ default: module.Toaster })),
)
const CallRoom = lazy(() =>
  import('@/components/vc/call-room').then((module) => ({ default: module.CallRoom })),
)
// Registrasi SW/update PWA tidak dibutuhkan untuk paint Chats pertama;
// chunk-nya dimuat sesudah shell tampil. Event install ditangkap di
// bawah sejak awal agar tidak hilang sebelum chunk ini tiba.
const PwaBootstrap = lazy(() =>
  import('@/components/vc/pwa-bootstrap').then((module) => ({
    default: module.PwaBootstrap,
  })),
)

function VCRouter() {
  const sp = useSearchParamsState(true)
  const room = sp.get('room')

  // Reset scroll position when entering/leaving a call.
  useEffect(() => {
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 })
  }, [room])

  useEffect(() => {
    const onInstallPrompt = (event: Event) => {
      event.preventDefault()
      ;(window as unknown as { __vucallInstallPrompt?: Event }).__vucallInstallPrompt = event
      window.dispatchEvent(new Event('vucall:install-available'))
    }
    window.addEventListener('beforeinstallprompt', onInstallPrompt)
    return () => window.removeEventListener('beforeinstallprompt', onInstallPrompt)
  }, [])

  return (
    <>
      <Suspense fallback={null}>
        <PwaBootstrap />
      </Suspense>
      {room ? (
        <Suspense fallback={<LoadingFallback />}>
          <CallRoom />
        </Suspense>
      ) : (
        <Lobby />
      )}
      <Suspense fallback={null}>
        <Toaster />
      </Suspense>
    </>
  )
}

function LoadingFallback() {
  return (
    <div className="flex h-[100dvh] w-full items-center justify-center bg-black">
      <span className="size-6 animate-spin rounded-full border-2 border-white/30 border-t-white" />
    </div>
  )
}

export default function Page() {
  return (
    <Suspense fallback={<LoadingFallback />}>
      <VCRouter />
    </Suspense>
  )
}
