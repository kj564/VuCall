# VuCall Backend

Backend ringan untuk VuCall (video call WebRTC 1:1). Frontend statis tetap di
GitHub Pages; backend ini hanya mengurus **akun, kontak, kunci publik,
pesan terenkripsi tersimpan, dan signaling**. Media audio/video mengalir
**peer-to-peer antar-browser** dan tidak pernah lewat Cloudflare.

Tanpa dependency runtime: hanya WebCrypto + API Workers. `wrangler`,
`typescript`, `vitest`, dan `@cloudflare/vitest-pool-workers` adalah
devDependency untuk typecheck/test/deploy saja.

## Arsitektur

```
Browser (GitHub Pages, statis)
  │  HTTPS JSON (Bearer token)          ┌─────────────────────────────┐
  ├────────────────────────────────────▶│ Worker (src/index.ts)       │
  │  WSS /ws?room=…&token=…             │  auth · kontak · pesan E2EE │
  ├────────────────────────────────────▶│         │            │      │
  │                                     │       D1 (SQLite)    ▼      │
  │  WebRTC media + data channel        │              Durable Object │
  └◀──────── P2P langsung ────────▶ peer│              SignalingRoom  │
                                        └─────────────────────────────┘
```

- **Worker** (`src/index.ts`) — API JSON + CORS, verifikasi token sesi,
  pintu masuk WebSocket.
- **D1** (`migrations/0001_init.sql`, `0002_messenger_ux.sql`) — `users`
  (termasuk `last_seen_at` untuk presence), `sessions`, `contacts`,
  `messages`, `calls` (metadata riwayat panggilan 1:1). Kolom
  `messages.envelope` adalah ciphertext JSON dari client, disimpan apa
  adanya; server tidak bisa (dan tidak mencoba) membacanya.
- **Durable Object `SignalingRoom`** (`src/signaling.ts`) — satu instance per
  room, maks 2 peer (2 user berbeda). Memakai **WebSocket Hibernation API**
  (`ctx.acceptWebSocket`) sehingga koneksi idle tidak menghabiskan durasi
  berbayar; state per-socket disimpan via `serializeAttachment`.

## API

Semua respons JSON. Error berbentuk `{ "error": "<kode>" }` dengan status
HTTP yang sesuai (400 validasi, 401 belum login, 404 tidak ditemukan,
409 email terpakai, 413 envelope terlalu besar, 429 rate limit).

| Method | Path | Auth | Keterangan |
|---|---|---|---|
| POST | `/api/auth/register` | – | `{email, password, displayName}` → `201 {token, user}` |
| POST | `/api/auth/login` | – | `{email, password}` → `{token, user}` |
| POST | `/api/auth/logout` | Bearer | Cabut token sesi ini |
| GET | `/api/me` | Bearer | `{user}` |
| PUT | `/api/me/identity-key` | Bearer | `{publicKey}` base64 tepat 32 byte |
| GET | `/api/users/search?q=<prefix-email>` | Bearer | Maks 20 hasil `{id, email, displayName, identityPublicKey}` |
| POST | `/api/contacts` | Bearer | `{contactId}` — timbal balik: kedua pihak saling jadi kontak (idempotent) |
| GET | `/api/contacts` | Bearer | Kontak + `identityPublicKey` + `lastSeenAt` mereka |
| DELETE | `/api/contacts/:id` | Bearer | `{ok, removed}` — hanya menghapus sisi pemanggil |
| POST | `/api/messages` | Bearer | `{recipientId, envelope}` — envelope string ciphertext ≤ 64 KiB → `201 {id, createdAt, message}` |
| GET | `/api/messages?with=<userId>&since=<epoch-ms>` | Bearer | Pesan dua arah, `created_at > since`, terurut naik, maks 200 |
| POST | `/api/messages/ack` | Bearer | `{ids: [...]}` (maks 200) → tandai `delivered_at` |
| POST | `/api/presence` | Bearer | Heartbeat: `last_seen_at = now` → `{ok, lastSeenAt}` |
| GET | `/api/conversations` | Bearer | `{conversations: [{user, latestMessage, unreadCount, lastMessageAt}]}` — kontak ∪ lawan pesan, terbaru dulu, maks 500 |
| POST | `/api/calls` | Bearer | `{calleeId, mode: "audio"\|"video"}` → `201 {call}` status `ringing` |
| GET | `/api/calls` | Bearer | `{calls}` riwayat dua arah maks 100, tiap entri ada `peer` + `direction` |
| PATCH | `/api/calls/:id` | Bearer | `{status}` — answered/declined/missed hanya callee dari ringing; ended kedua pihak dari ringing/answered |
| GET | `/ws?room=<id>&token=<token>` | token query | Upgrade WebSocket signaling |

`user` = `{id, email, displayName, identityPublicKey, lastSeenAt}` —
`lastSeenAt` epoch ms atau `null` bila belum pernah terlihat; hash password
tidak pernah keluar dari server. `call` = `{id, callerId, calleeId, mode,
status, createdAt, answeredAt, endedAt, direction, peer}`;
`answeredAt`/`endedAt` selalu diisi server. Di `conversations`,
`latestMessage` adalah pesan terakhir dua arah (envelope tetap ciphertext,
preview didekripsi client) atau `null`, dan `unreadCount` = pesan masuk
yang belum di-ack (`delivered_at IS NULL`).

### Protokol WebSocket

Client → server:

```jsonc
{ "kind": "signal", "type": "offer" | "answer" | "ice" | "renegotiate-request" | "reaction", "data": … }
{ "kind": "signal", "type": "typing", "data": true }   // hanya room chat:pair, lihat di bawah
{ "kind": "chat", "envelope": "<ciphertext>" }   // ≤ 64 KiB
{ "kind": "ping" }
```

Server → client:

```jsonc
{ "kind": "joined", "room": "…", "you": "<userId>", "youAreCaller": true, "peers": ["<userId>"] }
{ "kind": "peer-joined", "from": "<userId>" }
{ "kind": "peer-left", "from": "<userId>" }
{ "kind": "signal", "type": "offer", "data": …, "from": "<userId>" }
{ "kind": "chat", "envelope": "<ciphertext>", "from": "<userId>" }
{ "kind": "room-full" }        // lalu koneksi ditutup (1008)
{ "kind": "pong" }
{ "kind": "error", "error": "<kode>" }  // pesan tidak valid, tidak di-relay
```

Room khusus: `pair:<idA>:<idB>` untuk panggilan dan
`chat:pair:<idA>:<idB>` untuk chat/typing — keduanya hanya bisa dimasuki
dua user bernama (divalidasi Worker; `chat:pair` mewajibkan dua UUID
berbeda terurut naik, bentuk `chat:` lain ditolak 400). Sinyal `typing`
hanya boleh di room `chat:pair` (data boolean atau `{isTyping: boolean}`,
di-relay selalu sebagai boolean), dan sinyal panggilan
(offer/answer/ice/…) tidak boleh di room `chat:pair` — isolasi dua arah
agar typing tidak mengganggu signaling call.

Aturan room: maks 2 user berbeda; reconnect user yang sama menggantikan
koneksi lamanya (peran caller dipertahankan, peer lain tidak menerima
`peer-left` palsu). `youAreCaller` = peer pertama; bila caller pergi, peer
yang tersisa naik jadi caller agar tepat satu caller selalu ada. Frame
maks 256 KiB (SDP bisa besar); tipe tak dikenal ditolak dengan
`{kind:"error"}` dan tidak diteruskan.

## Keamanan & trade-off

- **Password**: PBKDF2-HMAC-SHA256 via WebCrypto, salt 16 byte acak per user,
  **100.000 iterasi**, perbandingan constant-time, iterasi disimpan per user
  (`kdf_iterations`) agar bisa dinaikkan. Login email-tak-dikenal tetap
  menjalankan PBKDF2 dummy agar timing tidak membocorkan keberadaan email.
  - ⚠️ **Trade-off CPU**: Workers Free plan membatasi CPU ±10 ms/request,
    sedangkan PBKDF2 100k iterasi umumnya butuh puluhan ms. Di free tier
    register/login **berisiko kena limit CPU** (belum terukur di Cloudflare
    asli; tes lokal Miniflare tidak menerapkan limit ini). Pilihan:
    Workers Paid (US$5/bln, CPU jauh lebih longgar — sekaligus menaikkan
    iterasi ke rekomendasi OWASP 600k), atau menurunkan iterasi dengan
    konsekuensi hash lebih lemah. Angka 100k dipertahankan sebagai lantai
    minimum yang masuk akal; jangan turunkan diam-diam.
- **Token sesi**: 32 byte acak base64url, yang disimpan di D1 hanya
  SHA-256-nya, kedaluwarsa 30 hari, bisa dicabut via logout. Bocornya
  database tidak langsung memberi token yang bisa dipakai.
- **Token di query string WS**: browser tidak bisa memasang header
  `Authorization` pada WebSocket, jadi `/ws?token=…` dipakai. URL bisa
  tercatat di log perantara. Perbaikan masa depan: endpoint tiket WS
  sekali-pakai berumur pendek. Untuk sekarang, perlakukan token seperti
  password dan selalu pakai `wss://`.
- **CORS**: `ALLOWED_ORIGIN` di `wrangler.toml`. Default `"*"` **hanya untuk
  dev**; produksi isi origin GitHub Pages persis, mis.
  `https://kj564.github.io` (beberapa origin dipisah koma). API memakai
  Bearer token (bukan cookie), jadi CORS longgar tidak membuka CSRF klasik,
  tapi tetap persempit di produksi.
- **Rate limit**: fixed-window in-memory per isolate (auth 30/10 mnt per IP,
  kirim pesan 120/mnt per user, search 60/mnt per user, presence 60/mnt per
  user, buat panggilan 30/mnt per user). Keterbatasan:
  tidak dibagi antar-isolate/datacenter dan hilang saat isolate di-recycle —
  cukup meredam brute-force kasar, bukan pengganti Cloudflare Rate Limiting
  rules / Turnstile untuk produksi serius.
- **Pencarian user** membuka enumerasi email per prefix (memang dibutuhkan
  untuk menambah kontak) — dibatasi 20 hasil + rate limit di atas.
- **E2EE**: server menyimpan `identity_pubkey` dan envelope ciphertext apa
  adanya. Keamanan isi pesan/panggilan sepenuhnya bergantung pada kripto di
  client (fase frontend/E2EE); backend ini tidak memverifikasi envelope.

## Biaya (perkiraan)

Media P2P = **Rp0** di Cloudflare (tidak lewat server; hanya butuh STUN
publik, TURN hanya fallback bila NAT gagal — di luar cakupan backend ini).
Yang berpotensi berbayar hanya request kecil:

- **Workers Free**: ±100 ribu request/hari — API auth/kontak/pesan + upgrade
  WS jauh di bawah itu untuk skala personal/komunitas kecil. (Kecuali soal
  CPU PBKDF2 di atas.)
- **D1 Free**: ±5 GB storage, jutaan baris baca/hari, ±100 ribu baris
  tulis/hari — pesan ciphertext kecil, sangat cukup.
- **Durable Objects (free plan, kelas SQLite)**: kuota request + durasi
  harian; dengan hibernasi, durasi hanya terhitung saat pesan diproses,
  bukan selama panggilan berlangsung. Signaling satu panggilan = segelintir
  pesan kecil (offer/answer/ICE), jadi nyaris gratis.

Angka free tier bisa berubah — cek halaman pricing Cloudflare sebelum
deploy. Satu-satunya biaya yang mungkin muncul secara sadar adalah Workers
Paid US$5/bln bila limit CPU free tier mengganggu login.

## Menjalankan lokal

```sh
cd backend
npm install --legacy-peer-deps   # lihat catatan di bawah
npm run typecheck
npm test                         # vitest-pool-workers: D1 + DO asli di Miniflare
npm run dev                      # wrangler dev (lokal, tanpa deploy)
npm run db:migrate:local         # terapkan migrasi ke D1 lokal
```

Catatan: `npm install` polos pernah gagal di sandbox pengembangan dengan
error arborist npm (`Cannot read properties of null (reading 'edgesOut')`)
saat menyelesaikan peer dependency vitest; `--legacy-peer-deps` adalah
jalan keluarnya. Versi vitest dipin `^4.1.0` karena itu peer yang diminta
`@cloudflare/vitest-pool-workers@0.23.0` (paket itu kini di-rename menjadi
`@cloudflare/vitest-plugin`; migrasi bisa menyusul, API tesnya sama).

## Deploy (manual, oleh pemilik akun)

Tidak ada deploy otomatis dari repo ini. Langkahnya:

```sh
cd backend
npx wrangler login
npx wrangler d1 create vucall
#   → salin database_id hasilnya ke wrangler.toml (ganti placeholder)
#   → set ALLOWED_ORIGIN di wrangler.toml ke origin GitHub Pages
npm run db:migrate:remote   # WAJIB sebelum deploy Worker baru:
                            # query user memilih users.last_seen_at (0002)
npm run deploy
```

Tidak ada secret yang wajib: autentikasi memakai token acak yang di-hash,
bukan kunci penandatangan. Bila kelak menambah secret, pakai
`npx wrangler secret put <NAMA>` — jangan tulis di `wrangler.toml`.

Setelah deploy, frontend diarahkan ke `https://vucall-backend.<subdomain>.workers.dev`
(HTTPS untuk API, `wss://…/ws` untuk signaling).
