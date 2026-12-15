/* VuCall service worker: PWA shell + Web Push generik.
 *
 * Privasi: payload push hanya {kind, title, body, url} generik dari server
 * ("Pesan baru" / "Panggilan masuk"). Service worker tidak pernah menerima
 * plaintext, nama pengirim, atau ID percakapan. Isi chat tetap E2EE dan
 * hanya dibaca aplikasi setelah dibuka.
 */

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

// Fetch passthrough: PWA tetap mengambil aset segar dari GitHub Pages.
// Tidak ada cache agresif yang bisa membuat versi lama lengket; navigasi
// offline jatuh ke shell yang pernah dimuat bila tersedia.
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() =>
        caches.match('./').then((cached) => cached || Response.error()),
      ),
    )
  }
})

self.addEventListener('push', (event) => {
  let payload = { kind: 'message', title: 'VuCall', body: 'Pesan baru', url: './' }
  try {
    if (event.data) payload = { ...payload, ...event.data.json() }
  } catch {
    // Payload kosong/rusak tetap menampilkan notifikasi generik.
  }
  const title = typeof payload.title === 'string' ? payload.title : 'VuCall'
  const body = typeof payload.body === 'string' ? payload.body : 'Pesan baru'
  const url = typeof payload.url === 'string' ? payload.url : './'
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: payload.kind === 'call' ? 'vucall-call' : 'vucall-message',
      renotify: payload.kind === 'call',
      requireInteraction: payload.kind === 'call',
      data: { url },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target = new URL(event.notification.data?.url || './', self.registration.scope).href
  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clients) => {
        for (const client of clients) {
          if ('focus' in client) {
            if ('navigate' in client) client.navigate(target).catch(() => {})
            return client.focus()
          }
        }
        return self.clients.openWindow(target)
      }),
  )
})
