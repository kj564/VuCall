'use client'

import * as React from 'react'

const PwaUpdateBanner = React.lazy(() =>
  import('./pwa-update-banner').then((module) => ({ default: module.PwaUpdateBanner })),
)

/**
 * Daftarkan service worker PWA + alur update yang sopan.
 *
 * - Izin notifikasi tidak diminta di sini (hanya dari tombol Pengaturan).
 * - Versi baru tidak mengaktifkan diri di tengah panggilan: banner kecil
 *   menawarkan muat ulang, dan reload hanya terjadi atas klik pengguna.
 * - Event beforeinstallprompt ditangkap agar Pengaturan bisa menawarkan
 *   tombol pasang (Android/Chrome); iOS memakai instruksi Home Screen.
 * Sengaja kecil: modul push lengkap hanya dimuat chunk lazy Pengaturan.
 */
export function PwaBootstrap() {
  const [updateReady, setUpdateReady] = React.useState(false)
  const registrationRef = React.useRef<ServiceWorkerRegistration | null>(null)
  const reloadingRef = React.useRef(false)

  React.useEffect(() => {
    const onInstallPrompt = (event: Event) => {
      event.preventDefault()
      ;(window as unknown as { __vucallInstallPrompt?: Event }).__vucallInstallPrompt = event
      window.dispatchEvent(new Event('vucall:install-available'))
    }
    window.addEventListener('beforeinstallprompt', onInstallPrompt)
    if (!('serviceWorker' in navigator)) {
      return () => window.removeEventListener('beforeinstallprompt', onInstallPrompt)
    }

    const basePath = process.env.NEXT_PUBLIC_BASE_PATH || ''
    let disposed = false
    let removeVisibleListener: (() => void) | undefined
    const onControllerChange = () => {
      if (reloadingRef.current) window.location.reload()
    }
    navigator.serviceWorker.addEventListener('controllerchange', onControllerChange)

    void navigator.serviceWorker
      .register(`${basePath}/sw.js`, { scope: `${basePath}/`, updateViaCache: 'none' })
      .then((registration) => {
        if (disposed) return
        registrationRef.current = registration
        const offerUpdate = () => {
          // Jangan ganggu panggilan aktif; tawaran muncul setelah keluar.
          if (!new URLSearchParams(window.location.search).get('room')) {
            setUpdateReady(true)
          }
        }
        if (registration.waiting && navigator.serviceWorker.controller) offerUpdate()
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              offerUpdate()
            }
          })
        })
        // Periksa update saat aplikasi kembali ke depan (PWA lama terbuka).
        const onVisible = () => {
          if (document.visibilityState === 'visible') {
            void registration.update().catch(() => {})
            if (registration.waiting && navigator.serviceWorker.controller) offerUpdate()
          }
        }
        document.addEventListener('visibilitychange', onVisible)
        removeVisibleListener = () => document.removeEventListener('visibilitychange', onVisible)
      })
      .catch(() => {})

    return () => {
      disposed = true
      removeVisibleListener?.()
      window.removeEventListener('beforeinstallprompt', onInstallPrompt)
      navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
    }
  }, [])

  if (!updateReady) return null
  return (
    <React.Suspense fallback={null}>
      <PwaUpdateBanner
        onDismiss={() => setUpdateReady(false)}
        onReload={() => {
          reloadingRef.current = true
          const waiting = registrationRef.current?.waiting
          if (waiting) waiting.postMessage({ type: 'SKIP_WAITING' })
          else window.location.reload()
        }}
      />
    </React.Suspense>
  )
}
