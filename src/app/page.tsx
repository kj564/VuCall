'use client'

import { Suspense, lazy, useEffect } from 'react'
import { useSearchParamsState } from '@/lib/router'
import { Lobby } from '@/components/vc/lobby'
// Call room + WebRTC adalah chunk lazy: pengguna yang hanya membuka
// Chats tidak mengunduh mesin panggilan. Ini pagar bobot utama VuCall.
const CallRoom = lazy(() =>
  import('@/components/vc/call-room').then((module) => ({ default: module.CallRoom })),
)

function VCRouter() {
  const sp = useSearchParamsState(true)
  const room = sp.get('room')

  // Reset scroll position when entering/leaving a call.
  useEffect(() => {
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 })
  }, [room])

  if (room) {
    return (
      <Suspense fallback={<LoadingFallback />}>
        <CallRoom />
      </Suspense>
    )
  }
  return <Lobby />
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
