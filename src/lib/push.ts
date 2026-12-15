'use client'

import { apiExtras } from './api-extras'

/**
 * Web Push client + registrasi service worker PWA.
 *
 * iOS: Web Push hanya tersedia untuk web app yang dipasang ke Home Screen
 * (iOS 16.4+) dan izin harus diminta dari gestur pengguna. Karena itu
 * `registerServiceWorker` aman dipanggil saat load, tetapi
 * `enablePushNotifications` hanya dari tombol eksplisit di Pengaturan.
 * Payload push dari server generik; service worker tidak pernah menerima
 * plaintext chat.
 */

export type PushState =
  | 'unsupported'
  | 'not-installed'
  | 'not-configured'
  | 'default'
  | 'denied'
  | 'subscribed'
  | 'unsubscribed'

export function basePath(): string {
  return process.env.NEXT_PUBLIC_BASE_PATH || ''
}

export function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false
  const nav = window.navigator as Navigator & { standalone?: boolean }
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    nav.standalone === true
  )
}

export function isIos(): boolean {
  if (typeof navigator === 'undefined') return false
  return /iphone|ipad|ipod/i.test(navigator.userAgent)
}

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return null
  try {
    return await navigator.serviceWorker.register(`${basePath()}/sw.js`, {
      scope: `${basePath()}/`,
      // Selalu periksa sw.js segar agar update terdeteksi; aktivasi tetap
      // menunggu persetujuan pengguna (lihat pwa-bootstrap).
      updateViaCache: 'none',
    })
  } catch {
    return null
  }
}

function urlBase64ToUint8Array(base64Url: string): Uint8Array {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4)
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = window.atob(base64)
  return Uint8Array.from(raw, (char) => char.charCodeAt(0))
}

export async function pushState(token: string): Promise<PushState> {
  if (
    typeof window === 'undefined' ||
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    !('Notification' in window)
  ) {
    return isIos() && !isStandalonePwa() ? 'not-installed' : 'unsupported'
  }
  if (Notification.permission === 'denied') return 'denied'
  const registration = await registerServiceWorker()
  const existing = await registration?.pushManager.getSubscription().catch(() => null)
  if (existing) {
    // Sinkronkan ke server: endpoint bisa berotasi (pushsubscriptionchange)
    // atau hilang di server; UI tidak boleh mengaku aktif tanpa itu.
    await apiExtras.savePushSubscription(token, existing.toJSON()).catch(() => {})
    return 'subscribed'
  }
  try {
    const config = await apiExtras.pushConfig(token)
    if (!config.configured || !config.publicKey) return 'not-configured'
  } catch {
    return 'not-configured'
  }
  return Notification.permission === 'granted' ? 'unsubscribed' : 'default'
}

export async function enablePushNotifications(token: string): Promise<PushState> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    return isIos() && !isStandalonePwa() ? 'not-installed' : 'unsupported'
  }
  const config = await apiExtras.pushConfig(token)
  if (!config.configured || !config.publicKey) return 'not-configured'
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') return permission === 'denied' ? 'denied' : 'default'
  const registration = await registerServiceWorker()
  if (!registration) return 'unsupported'
  await navigator.serviceWorker.ready
  let subscription = await registration.pushManager.getSubscription()
  if (subscription) {
    // Subscription lama dengan kunci VAPID berbeda membuat subscribe()
    // melempar InvalidStateError; ganti bila kuncinya tidak sama.
    const currentKey = subscription.options.applicationServerKey
    const wanted = urlBase64ToUint8Array(config.publicKey)
    const sameKey =
      currentKey !== null &&
      currentKey.byteLength === wanted.byteLength &&
      new Uint8Array(currentKey).every((byte, i) => byte === wanted[i])
    if (!sameKey) {
      await subscription.unsubscribe().catch(() => false)
      subscription = null
    }
  }
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(config.publicKey) as BufferSource,
    })
  }
  await apiExtras.savePushSubscription(token, subscription.toJSON())
  return 'subscribed'
}

export async function disablePushNotifications(token: string): Promise<PushState> {
  const registration = await registerServiceWorker()
  const subscription = await registration?.pushManager.getSubscription().catch(() => null)
  if (subscription) {
    // Hapus di server dulu; bila gagal, subscription lokal tetap dicabut
    // dan server membersihkan endpoint mati saat push berikutnya gagal.
    await apiExtras.deletePushSubscription(token, subscription.endpoint).catch(() => {})
    const removed = await subscription.unsubscribe().catch(() => false)
    if (!removed) {
      throw new Error('Browser gagal mencabut subscription notifikasi. Coba lagi.')
    }
  }
  return 'unsubscribed'
}

/** Prompt instalasi PWA (Android/Chrome) yang ditangkap pwa-bootstrap. */
type InstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

export function canInstallPwa(): boolean {
  if (typeof window === 'undefined' || isStandalonePwa()) return false
  return Boolean(
    (window as unknown as { __vucallInstallPrompt?: InstallPromptEvent })
      .__vucallInstallPrompt,
  )
}

export async function promptInstallPwa(): Promise<boolean> {
  const holder = window as unknown as { __vucallInstallPrompt?: InstallPromptEvent }
  const event = holder.__vucallInstallPrompt
  if (!event) return false
  holder.__vucallInstallPrompt = undefined
  await event.prompt()
  const choice = await event.userChoice.catch(() => ({ outcome: 'dismissed' as const }))
  return choice.outcome === 'accepted'
}

/** Kompres foto profil di client: crop tengah, maks 256x256, JPEG kecil. */
export async function prepareAvatarDataUrl(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file)
  try {
    const side = Math.min(bitmap.width, bitmap.height)
    const size = Math.min(256, side)
    const canvas = document.createElement('canvas')
    canvas.width = size
    canvas.height = size
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas tidak tersedia untuk memproses foto.')
    context.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      size,
      size,
    )
    for (const quality of [0.82, 0.68, 0.52, 0.38]) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality)
      // base64 ~4/3 ukuran byte; target jauh di bawah cap server 96 KiB.
      if (dataUrl.length < 110_000) return dataUrl
    }
    return canvas.toDataURL('image/jpeg', 0.3)
  } finally {
    bitmap.close()
  }
}
