/* VuCall service worker: PWA shell + Web Push generik.
 *
 * Privasi: payload push hanya {kind, title, body, url} generik dari server
 * ("Pesan baru" / "Panggilan masuk"). Service worker tidak pernah menerima
 * plaintext, nama pengirim, atau ID percakapan. Isi chat tetap E2EE dan
 * hanya dibaca aplikasi setelah dibuka.
 *
 * Update: worker baru menunggu (tidak skipWaiting sendiri) sampai pengguna
 * menekan "Muat ulang" di banner pwa-bootstrap — tidak ada reload paksa di
 * tengah panggilan. Instalasi pertama langsung aktif seperti biasa.
 */

const CACHE = 'vucall-shell-v2'
const SHELL = ['./', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png']

self.addEventListener('install', (event) => {
  // Precache shell best-effort agar navigasi offline punya fallback nyata.
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .catch(() => {}),
  )
})

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  if (request.mode === 'navigate') {
    // Network-first: HTML selalu segar saat online; shell cache hanya
    // fallback offline.
    event.respondWith(
      fetch(request)
        .then((response) => {
          const copy = response.clone()
          caches.open(CACHE).then((cache) => cache.put('./', copy)).catch(() => {})
          return response
        })
        .catch(async () => (await caches.match('./')) || Response.error()),
    )
    return
  }

  // Aset statis ber-hash (immutable) + ikon: cache-first, hemat data.
  if (url.pathname.includes('/_next/static/') || url.pathname.includes('/icons/')) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response.ok) {
              const copy = response.clone()
              caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {})
            }
            return response
          }),
      ),
    )
  }
})

function safeTargetUrl(raw) {
  // Hanya URL relatif di dalam scope aplikasi; payload push tidak boleh
  // mengarahkan klik notifikasi ke situs luar.
  try {
    const target = new URL(typeof raw === 'string' ? raw : './', self.registration.scope)
    if (target.origin !== self.location.origin) return new URL('./', self.registration.scope).href
    if (!target.href.startsWith(self.registration.scope)) {
      return new URL('./', self.registration.scope).href
    }
    return target.href
  } catch {
    return new URL('./', self.registration.scope).href
  }
}

self.addEventListener('push', (event) => {
  let payload = { kind: 'message', title: 'VuCall', body: 'Pesan baru', url: './' }
  try {
    if (event.data) payload = { ...payload, ...event.data.json() }
  } catch {
    // Payload kosong/rusak tetap menampilkan notifikasi generik.
  }
  const isCall = payload.kind === 'call'
  const title = (typeof payload.title === 'string' ? payload.title : 'VuCall').slice(0, 80)
  const body = (typeof payload.body === 'string' ? payload.body : 'Pesan baru').slice(0, 160)
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: isCall ? 'vucall-call' : 'vucall-message',
      renotify: isCall,
      requireInteraction: isCall,
      vibrate: isCall ? [220, 120, 220, 120, 220] : [80],
      timestamp: Date.now(),
      data: { url: safeTargetUrl(payload.url) },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = safeTargetUrl(event.notification.data && event.notification.data.url)
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if (!('focus' in client)) continue
          const clientUrl = new URL(client.url)
          const inCall = clientUrl.searchParams.has('room')
          // Jangan navigasi menjauh dari panggilan aktif; cukup fokus.
          if (!inCall && 'navigate' in client && client.url !== target) {
            client.navigate(target).catch(() => {})
          }
          return client.focus()
        }
        return self.clients.openWindow(target)
      }),
  )
})

self.addEventListener('pushsubscriptionchange', (event) => {
  // Endpoint berotasi: subscribe ulang dengan opsi lama, lalu beri tahu
  // klien terbuka agar menyinkronkan endpoint baru ke server. Bila tidak
  // ada klien, sinkronisasi terjadi saat Pengaturan dibuka (pushState).
  const options = event.oldSubscription && event.oldSubscription.options
  event.waitUntil(
    (async () => {
      try {
        if (options) await self.registration.pushManager.subscribe(options)
      } catch {
        /* pengguna bisa mengaktifkan ulang dari Pengaturan */
      }
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of clients) client.postMessage({ type: 'vucall:push-changed' })
    })(),
  )
})
