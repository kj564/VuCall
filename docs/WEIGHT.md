# VuCall — anggaran bobot & basis Rust

Fokus utama VuCall: **super ringan dengan basis Rust**. Fitur baru hanya
boleh masuk bila tidak menggemukkan initial load; fitur berat wajib lazy.
Bila fitur dan keringanan bertentangan, keringanan menang.

## Baseline terukur (main `3772311`, sebelum fase prioritas)

Static export dengan `NEXT_PUBLIC_BASE_PATH=/VuCall`, diukur
`scripts/weight-audit.mjs` (gzip level 9). Browser modern tidak mengunduh
chunk `nomodule`, jadi initial modern mengecualikannya.

| Bagian | Raw | Gzip | Keterangan |
|---|---:|---:|---|
| Initial modern (HTML+JS+CSS+logo) | 656.529 | 183.699 | yang diunduh untuk Chats pertama |
| JS initial | 595.354 | 171.730 | hampir semua JS aplikasi + framework |
| CSS initial | 51.571 | 8.967 | Tailwind |
| WASM kripto (lazy) | 119.607 | 62.480 | baru dimuat login/unlock/chat |
| Chunk nomodule | 112.594 | 39.520 | polyfill browser lama; modern melewatinya |
| Total deploy | 1.060.641 | 342.841 | termasuk source map 115.717 raw |
| Total tanpa `.map` | 944.924 | 302.826 | |

Chunk initial terbesar baseline:

| Chunk | Raw | Gzip | Isi |
|---|---:|---:|---|
| `771dedee…js` | 224.634 | 69.994 | Next client runtime + ReactDOM |
| `d56b903c…js` | 148.279 | 40.612 | aplikasi: Messenger + call + backup sekaligus |
| `ad5cdf1b…js` | 119.243 | 32.656 | React |
| `1627bf2f…js` | 41.496 | 8.898 | Next runtime |
| `2f236954…js` | 30.849 | 7.427 | Next router/runtime |
| `06fbd27b…js` | 13.280 | 4.836 | error/not-found Next |
| `turbopack-…js` | 10.239 | 4.021 | loader Turbopack |
| kripto wrapper | 4.626 | 1.832 | wrapper TS ke WASM |
| ikon bersama | 2.708 | 1.454 | lucide |

Kesimpulan baseline: framework Next/React ≈ 438 KB raw / ±129 KB gzip
mendominasi initial; aplikasi sendiri hanya ±156 KB raw / ±44 KB gzip.
Merampingkan fitur saja tidak cukup — shell harus dirampingkan dan/atau
diganti, sedangkan logika yang bisa pindah ke inti Rust harus pindah.

Dependency runtime baseline hanya lima (`next`, `react`, `react-dom`,
`lucide-react`, `zustand`), tetapi `node_modules` pengembangan ±602 MB.
Dependency sedikit tidak sama dengan bundle ringan bila framework-nya besar.

## Anggaran

| Anggaran | Target |
|---|---:|
| Initial modern gzip | **≤ 150.000 byte** (stretch ≤ 120.000) |
| JS initial gzip | ≤ 135.000 byte |
| CSS initial gzip | ≤ 10.000 byte |
| WASM inti gzip (lazy) | ≤ 70.000 byte |
| Chunk lazy fitur | dilaporkan per fase; tidak masuk initial |
| Backend Worker | dilaporkan raw+gzip; nol dependency runtime dipertahankan |

`node scripts/weight-audit.mjs out` gagal (exit 1) bila initial melewati
anggaran. Setiap fase fitur wajib melaporkan delta JS/CSS/WASM gzip.

Catatan jujur: dengan shell Next/React saat ini, framework saja ±129 KB
gzip, sehingga anggaran 150 KB nyaris mustahil tanpa mengganti shell
(Vite+Preact/vanilla) atau UI Rust/WASM. Keputusan jalur diukur dari
prototipe, bukan selera — lihat laporan fase bobot.

## Basis Rust

Inti Rust ada di `crypto/` (nama historis; isinya kini inti VuCall):

- E2EE: X25519, X3DH-lite, ChaCha20-Poly1305, Argon2id backup.
- `core_logic.rs`: motion vox-engine (spring/interpolate/stateful),
  keputusan perfect-negotiation signaling, backoff reconnect/antrean
  pesan, klasifikasi kualitas + tangga bitrate adaptif, skor codec
  hardware, skor pencarian lokal, keputusan antrean keluar.
- ABI C mentah tanpa wasm-bindgen; shell memanggil lewat
  `src/lib/rust-core.ts` dari chunk lazy saja.
- Profil release `opt-level="z"`, LTO, satu codegen unit, panic abort,
  strip. Spring WASM memakai tabel sampel 6×65 f32 dari rumus analitik
  vox agar tidak menarik libm exp/cos/sin puluhan KB; pencarian memakai
  byte ASCII agar tidak menarik tabel Unicode lowercase.

Yang tetap di shell JS karena memang API browser: DOM, WebRTC,
mediaDevices, WebSocket, IndexedDB/localStorage, PushManager,
service worker, dan rendering. Memindahkan itu ke Rust lewat web-sys
tidak otomatis lebih ringan; ukur dulu.

## Aturan fitur

1. Call room/WebRTC, thread, pengaturan/backup, lampiran besar, dan
   efek adalah chunk lazy.
2. Motion awal memakai token CSS `linear()` hasil sampel spring vox
   (hampir nol JS); motion/stateful dan keputusan protokol memakai
   inti Rust setelah WASM termuat.
3. Ikon, tema, dan teks UI tidak boleh menarik library baru.
4. Backend tetap nol dependency runtime kecuali terbukti lebih ringan.
5. Setiap commit fase melaporkan: initial sebelum/sesudah, lazy chunk
   baru, WASM sebelum/sesudah, dan trade-off bila ada.


## Hasil fase prioritas (branch `feat/priority-ux`)

Static export yang sama, setelah P1–P4 + perampingan shell:

| Bagian | Baseline gzip | Sesudah gzip | Delta |
|---|---:|---:|---:|
| Initial modern | 183.699 | **152.030** | **−31.669 (−17,2%)** |
| JS initial | 171.730 | **139.732** | **−31.998** |
| CSS initial | 8.967 | 9.957 | +990 (motion vox; masih ≤10.000) |
| WASM inti lazy | 62.480 | 63.971 | +1.491 (core_logic Rust; raw justru 119.607 → 118.863) |
| JS lazy | — | 64.915 | thread/settings/panel/call/push/lampiran |
| Total deploy | 342.841 | 407.337 | fitur P1–P4 + ikon PWA; initial tetap turun |
| Total tanpa `.map` | 302.826 | 367.322 | |

Initial raw turun 656.529 → 543.021. Anggaran 150.000 gzip **belum
tercapai**: masih lewat **2.030 byte**. Penyebabnya terukur, bukan fitur:
chunk framework Next/React/ReactDOM/Turbopack/error saja ±126 KB gzip dari
152 KB initial; aplikasi Chats sendiri ±14 KB gzip JS + ±10 KB CSS.
Artinya langkah keringanan berikutnya yang masuk akal adalah mengganti
shell (Vite+Preact/vanilla atau UI Rust/WASM terbukti), bukan memangkas
fitur chat lagi. Keputusan itu menunggu angka prototipe UI Rust; jangan
mengganti shell hanya demi label.

Yang dirampingkan agar fitur tidak menggemukkan initial:

- Call room/WebRTC, thread, settings/backup/push/profil, panel
  Calls/People/auth/room-code, banner sekunder, pencarian hasil, dan
  lampiran besar adalah chunk lazy.
- Wrapper kripto, signaling, IndexedDB, dan inti Rust diimpor dinamis;
  Chats pertama tidak mengunduh WASM.
- `zustand` dihapus dari dependency runtime (store mungil
  `useSyncExternalStore`); dependency runtime tersisa `next`, `react`,
  `react-dom`, `lucide-react` (ikon initial Chats inline SVG, lucide hanya
  chunk lazy).
- Router query mungil menggantikan `next/navigation`; toaster lazy;
  ikon initial inline; CSS token/utilitas tak terpakai dibuang.
- Motion awal token CSS spring vox; keputusan signaling/kualitas/
  bitrate/codec/pencarian/antrean dari inti Rust setelah WASM termuat,
  dengan fallback TS setara sebelum WASM siap.

Backend: Worker TypeScript nol dependency runtime dipertahankan.
Pengukuran prototipe `workers-rs` menunjukkan skeleton Rust saja
±6–11× lebih berat daripada backend TS penuh, tanpa keuntungan CPU pada
beban D1/Durable Object/Web Push ini. Basis Rust VuCall adalah inti
client WASM; mengganti backend hanya demi label Rust melanggar anggaran.

## Hasil refine menyeluruh (branch `refine/all-features`)

Static export Turbopack yang sama (`NEXT_PUBLIC_BASE_PATH=/VuCall`,
API produksi), setelah refine data/auth, chat/media/profil,
call/PWA/backup, dan integrasi koordinator:

| Bagian | P1–P4 gzip | Refine gzip | Delta |
|---|---:|---:|---:|
| Initial modern | 152.030 | **148.590** | **−3.440 (−2,3%)** |
| JS initial | 139.732 | 141.375 | +1.643 |
| CSS initial | 9.957 | **5.155** | **−4.802** |
| WASM inti lazy | 63.971 | 63.971 | 0 |
| JS lazy | 64.915 | 80.971 | +16.056 |
| CSS lazy | — | 6.784 | utilitas thread/panel/call/settings/toast |
| Total deploy | 407.337 | 457.314 | fitur refine + duplikasi utilitas lazy |
| Total tanpa `.map` | 367.322 | 417.299 | |

Initial raw 515.294 byte; anggaran **150.000 gzip tercapai** dengan
margin 1.410 byte. Kenaikan JS initial berasal dari kebenaran data/auth
dan integrasi (cursor pagination, delivered/read, load-older, hapus
reaksi, cleanup lampiran); itu dibayar lebih besar oleh CSS:

- Theme Tailwind penuh + preflight diganti token minimal yang benar-benar
  dipakai dan reset base kecil, dengan urutan layer eksplisit
  (`theme, base, components, utilities`) agar reset tidak menimpa
  utilitas.
- CSS initial hanya memuat utilitas shell Chats
  (`page/layout/messenger-app/messenger-ui/lobby`). Utilitas
  thread/panel/pengaturan/call/toast pindah ke `src/app/lazy.css` dan
  dimuat bersama chunk lazy pertama yang membutuhkannya. Konsekuensi
  jujur: total deploy naik karena sebagian utilitas umum terduplikasi di
  CSS lazy, dan pengguna yang langsung membuka thread/call mengunduh
  CSS lazy 6.784 gzip itu saat itu juga — tetapi paint Chats pertama
  tidak lagi membayarnya.
- Riwayat lokal (`chat-history.ts`), endpoint sekunder
  (`api-extras.ts`), bootstrap PWA, dan toaster dimuat dinamis setelah
  shell tampil/akun diketahui; penentuan pemilik riwayat legacy tetap
  terjadi saat modul chat initial pertama dimuat, sebelum login/logout.
- `compiler.removeConsole` aktif (kecuali `error`).

Catatan batas: JS initial 141.375 gzip masih di atas target JS
135.000 karena framework Next/React mendominasi (±126 KB gzip).
Anggaran initial total tercapai tanpa mengganti shell; penurunan
berikutnya yang berarti tetap membutuhkan keputusan shell
(Vite/Preact/vanilla atau UI Rust/WASM terukur), bukan memangkas fitur.
