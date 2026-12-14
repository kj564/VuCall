# VuCall — Arsitektur backend + E2EE

Keputusan terkunci (14 Des 2026): frontend statis penuh di GitHub Pages,
call 1:1 peer-to-peer, ada akun + kontak, fokus inti (kontak, chat
terenkripsi, call 1:1), sinkronisasi chat ala WhatsApp (backup terenkripsi
ke cloud pengguna), biaya Cloudflare seringan mungkin.

```
GitHub Pages (statis)                Cloudflare (ringan)
┌──────────────────────┐   HTTPS     ┌─────────────────────────────┐
│ Next.js export       │ ──────────► │ Worker: auth/kontak/kunci   │
│ Rust/WASM crypto     │   WSS       │ publik/ciphertext chat (D1) │
│ WebRTC P2P media ────┼── DTLS-SRTP │ Durable Object: signaling   │
└──────────────────────┘   langsung  │ 1:1 (hibernatable WS)       │
          │              antar-peer  └─────────────────────────────┘
          │ backup terenkripsi (Argon2id + ChaCha20Poly1305)
          ▼
   Google Drive pengguna (appDataFolder) — ciphertext saja
```

## Prinsip biaya

- Media audio/video **tidak pernah** lewat Cloudflare: WebRTC P2P
  (DTLS-SRTP = enkripsi end-to-end media). TURN hanya fallback jaringan
  restriktif dan belum diaktifkan secara default.
- Signaling hanya pesan JSON kecil lewat Durable Object dengan WebSocket
  hibernation; socket idle hampir tidak menelan biaya.
- D1 menyimpan akun, kontak, kunci publik, dan **ciphertext** chat.
  Worker bundle ±25 KiB, nol dependency runtime.
- Backup chat tidak memakai storage kita sama sekali: terenkripsi di
  client, disimpan di Google Drive pengguna (lihat `docs/BACKUP.md`).

## Enkripsi

- Identitas: X25519 per akun. Kunci privat hanya di perangkat, tersimpan
  ter-wrap Argon2id + ChaCha20Poly1305 dengan kata sandi akun; kunci
  publik diterbitkan ke backend.
- Pesan: ephemeral X25519 + identity DH ("X3DH-lite"), HKDF-SHA256,
  ChaCha20Poly1305 — inti Rust/WASM (`crypto/`, 119.607 byte). Server
  hanya melihat envelope ciphertext, di relay signaling maupun di D1.
- Bukan Double Ratchet: forward secrecy sebagian, tanpa post-compromise
  healing. Server jahat yang menukar kunci publik bisa MITM bila pengguna
  tidak membandingkan fingerprint (ditampilkan di panel akun). Detail dan
  trade-off: `crypto/README.md`.
- Login di perangkat baru membuat identitas baru di perangkat itu; pesan
  lama ke kunci lama hanya bisa dibaca lewat restore backup terenkripsi.

## Deploy (butuh persetujuan + akun Cloudflare pemilik)

1. Backend: ikuti `backend/README.md` (`wrangler d1 create`, migrasi,
   set `ALLOWED_ORIGIN` ke origin GitHub Pages, `wrangler deploy`).
   Catatan: PBKDF2 100k berisiko limit CPU Workers Free — baca trade-off
   di README backend sebelum deploy.
2. Frontend: set `NEXT_PUBLIC_API_URL` ke URL Worker dan
   `NEXT_PUBLIC_GOOGLE_CLIENT_ID` (lihat `docs/BACKUP.md`) di environment
   GitHub Actions, lalu push `main`.
3. Tanpa `NEXT_PUBLIC_API_URL`, aplikasi berjalan mode ruang-kode lama
   tanpa akun (signaling terenkripsi tidak aktif).

## Yang belum teruji

Call/chat sungguhan antarperangkat, OAuth Google Drive end-to-end, dan
perilaku limit CPU Cloudflare asli. Tes lokal: backend Miniflare 6/6,
cargo test kripto 14/14, ABI WASM 24/24, wrapper 15/15, format backup
53 assertion, typecheck/lint/static build frontend hijau.
