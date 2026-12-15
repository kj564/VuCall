'use client'

import * as React from 'react'

/**
 * Daftarkan service worker PWA. Sengaja inline dan sangat kecil:
 * modul push lengkap hanya dimuat chunk lazy Pengaturan, bukan initial.
 * Izin notifikasi tidak diminta di sini.
 */
export function PwaBootstrap() {
  React.useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const basePath = process.env.NEXT_PUBLIC_BASE_PATH || ''
    void navigator.serviceWorker
      .register(`${basePath}/sw.js`, { scope: `${basePath}/` })
      .catch(() => {})
  }, [])
  return null
}
