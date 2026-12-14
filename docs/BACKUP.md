# Backup & Sinkronisasi Chat VuCall (ala WhatsApp)

VuCall menyimpan riwayat chat dengan cara yang sama seperti WhatsApp:
backup **terenkripsi ujung-ke-ujung (E2EE)** di cloud **milik pengguna
sendiri** — di sini Google Drive pengguna — bukan di server VuCall.

## Cara kerja

```
Perangkat A (browser)                                   Google Drive pengguna
┌────────────────────────────────────────────┐          ┌──────────────────────┐
│ riwayat chat (plaintext, hanya di device)  │          │ appDataFolder        │
│        │ serializeBackup()                 │          │  vucall-backup-      │
│        ▼                                   │  upload  │  20261214-2343.vcbk  │
│ JSON berversi (format v1)                  │ ───────► │  (ciphertext saja)   │
│        │ encryptBackup(passphrase, …)      │          └──────────────────────┘
│        ▼                                   │                     │
│ envelope terenkripsi (.vcbk)               │ ◄─────── download   │
└────────────────────────────────────────────┘          Perangkat B: decrypt
                                                        dengan passphrase yang
                                                        sama → mergeBackup()
```

- **Enkripsi terjadi di client.** Kunci diturunkan dari passphrase yang
  dipilih pengguna (`encryptBackup`/`decryptBackup` di `src/lib/crypto.ts`,
  inti Rust/WASM). Passphrase tidak pernah dikirim ke mana pun.
- **Server VuCall tidak terlibat sama sekali** dalam backup: tidak melihat
  plaintext, tidak melihat kunci/passphrase, bahkan tidak melihat file
  backupnya. Frontend statis di GitHub Pages berbicara langsung ke Google.
- **Yang dilihat Google** hanya ciphertext plus metadata file biasa: nama
  file (`vucall-backup-YYYYMMDD-HHmm.vcbk`), ukuran, dan waktu
  dibuat/diubah. Isi chat, daftar kontak, dan passphrase tidak terlihat.
- File disimpan di **appDataFolder**: folder tersembunyi khusus aplikasi di
  Drive pengguna. Tidak muncul di UI Drive biasa, tidak mengotori Drive
  pengguna, dan hanya aplikasi ini yang bisa mengaksesnya. File itu tetap
  menghitung kuota Drive pengguna.
- Secara default hanya ada **satu backup bergulir** (seperti WhatsApp):
  backup baru memperbarui file yang sama di tempat dan mengganti namanya
  dengan timestamp terbaru. `uploadBackup(..., { keepHistory: true })`
  membuat file baru setiap kali bila riwayat versi diinginkan.

### Format payload (v1, di dalam envelope)

```ts
interface BackupPayload {
  version: 1
  exportedAt: number            // ms sejak epoch
  accountEmail: string
  conversations: Array<{
    contactId: string
    contactEmail?: string
    messages: Array<{ id: string; from: 'me' | 'peer'; text: string; ts: number }>
  }>
}
```

Restore memvalidasi payload secara ketat (versi, tipe, field tak dikenal
ditolak, batas 25 MiB / 1.000 percakapan / 200.000 pesan) supaya file rusak
atau jahat tidak bisa meledakkan memori atau menyelipkan data aneh.
`mergeBackup(local, incoming)` menggabungkan hasil restore ke riwayat lokal
tanpa duplikat (kunci `contactId` + `id` pesan) dan menolak menggabungkan
backup milik akun lain.

## ⚠️ Passphrase hilang = backup tidak bisa dibuka

Ini konsekuensi langsung dari E2EE, sama seperti backup terenkripsi
WhatsApp:

- Tidak ada "lupa passphrase", tidak ada reset, tidak ada yang bisa
  membantu — bukan VuCall, bukan Google. Tanpa passphrase yang benar,
  file `.vcbk` di Drive hanyalah byte acak.
- Passphrase minimal 8 karakter (ditegakkan di `backup.ts`), tapi gunakan
  yang jauh lebih kuat: frasa panjang yang unik, simpan di password
  manager.
- Salah passphrase saat restore menghasilkan error yang jelas, bukan
  riwayat yang rusak diam-diam.

## Setup Google Cloud Console (sekali, oleh pemilik aplikasi)

Backup Drive butuh OAuth client ID publik. Tidak ada client secret —
aplikasi web statis memang tidak bisa menyimpan secret, dan tidak perlu:
akses dibatasi scope tersempit `drive.appdata` (hanya file aplikasi ini di
appDataFolder; tidak bisa membaca file Drive pengguna lainnya).

1. Buka [Google Cloud Console](https://console.cloud.google.com/), buat
   atau pilih project.
2. **APIs & Services → Library**: aktifkan **Google Drive API**.
3. **APIs & Services → OAuth consent screen**:
   - User type: **External**.
   - Isi nama aplikasi (mis. "VuCall"), email dukungan, dan email developer.
   - Scopes: tambahkan `https://www.googleapis.com/auth/drive.appdata`.
   - Selama status masih **Testing**, hanya akun yang didaftarkan sebagai
     *test users* yang bisa login. Untuk publik, **Publish app** — scope
     `drive.appdata` termasuk scope non-sensitif, jadi umumnya tidak
     memerlukan verifikasi Google yang panjang, tapi kebijakan Google bisa
     berubah; cek status di konsol saat menerbitkan.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**.
   - **Authorized JavaScript origins** — isi origin tempat VuCall di-host,
     tanpa path:
     - `https://<username>.github.io` (GitHub Pages; origin tidak
       menyertakan `/<repo>/`)
     - `http://localhost:3000` (pengembangan lokal)
     - domain kustom bila ada, mis. `https://vucall.example.com`
   - Redirect URI tidak diperlukan untuk alur token GIS ini.
5. Salin **Client ID** yang dihasilkan, lalu set sebagai variabel build:

   ```bash
   NEXT_PUBLIC_GOOGLE_CLIENT_ID=<client-id>.apps.googleusercontent.com
   ```

   Karena frontend statis, nilai ini ditanam saat `next build` — di GitHub
   Actions tambahkan sebagai environment variable pada langkah build, lalu
   deploy ulang. Mengubah client ID = build ulang. Client ID ini publik
   dan aman terlihat di bundle; jangan pernah menaruh secret apa pun di
   variabel `NEXT_PUBLIC_*`.

Tanpa `NEXT_PUBLIC_GOOGLE_CLIENT_ID`, `isDriveBackupConfigured()` bernilai
`false` dan fungsi Drive melempar error yang menjelaskan setup ini — UI
sebaiknya menyembunyikan tombol backup Drive dalam keadaan itu.

## Alur di aplikasi

Semua fungsi Drive bisa membuka popup login Google, jadi panggil dari
handler klik pengguna (bukan otomatis saat halaman dimuat) agar popup tidak
diblokir browser.

Backup:

```ts
import { createEncryptedBackup, backupFileName } from '@/lib/backup'
import { uploadBackup } from '@/lib/drive-backup'

const encrypted = await createEncryptedBackup(passphrase, payloadDariRiwayatLokal)
const file = await uploadBackup(encrypted, backupFileName())
// file: { id, name, size, modifiedTime } — tampilkan "terakhir dibackup …"
```

Restore di perangkat lain:

```ts
import { restoreEncryptedBackup, mergeBackup } from '@/lib/backup'
import { downloadLatestBackup } from '@/lib/drive-backup'

const latest = await downloadLatestBackup()
if (!latest) { /* belum ada backup di Drive akun ini */ }
else {
  const restored = await restoreEncryptedBackup(passphrase, latest.encryptedBytes)
  const merged = mergeBackup(payloadLokal, restored)
  // simpan `merged` ke penyimpanan lokal
}
```

`listBackups()` mengembalikan semua backup di appDataFolder (terbaru dulu)
bila UI ingin menampilkan pilihan; `disconnectDriveBackup()` mencabut token
Drive yang tersimpan di memori (mis. saat logout). Token akses hanya hidup
di memori tab (~1 jam), tidak pernah disimpan ke localStorage/cookie.

Error ditangani dengan pesan yang bisa ditampilkan ke pengguna: token
kedaluwarsa (di-refresh otomatis sekali), kuota Drive penuh, rate limit,
offline, popup ditutup/diblokir — semuanya sebagai `DriveBackupError`;
masalah format/passphrase sebagai `BackupFormatError`.

## Batasan yang jujur

- **Hanya Google Drive.** iCloud tidak menyediakan API web untuk aplikasi
  pihak ketiga seperti ini, jadi backup iCloud ala WhatsApp iOS tidak bisa
  dilakukan dari web. Pengguna iPhone tetap bisa memakai backup Google
  Drive dari browser.
- **Belum otomatis/terjadwal.** Backup terjadi saat pengguna menekan tombol
  (atau kapan pun UI memanggilnya). Backup berkala ala WhatsApp butuh
  pemicu di client; tidak ada server yang bisa melakukannya — dan memang
  tidak boleh ada, demi E2EE.
- **Satu akun Google = satu tempat backup.** Mengganti akun Google berarti
  backup lama tertinggal di akun lama; tidak ada migrasi otomatis.
- **Isi backup hanya teks chat** sesuai format v1 (tanpa media/lampiran).
  Menambah media berarti menaikkan `version` format.
- Ukuran dibatasi 25 MiB plaintext (≈200 ribu pesan teks) demi keamanan
  restore; riwayat yang lebih besar perlu strategi pemotongan/arsip yang
  belum dirancang.
- Login Google butuh popup dan koneksi internet; di browser yang memblokir
  popup pihak ketiga, pengguna harus mengizinkannya untuk situs ini.

## File terkait

- `src/lib/backup.ts` — format payload v1, validasi, serialize/parse,
  merge, nama file, dan jembatan ke enkripsi `src/lib/crypto.ts`.
- `src/lib/drive-backup.ts` — OAuth GIS + Drive appDataFolder
  (list/upload/download). Hanya menerima `EncryptedBackupBytes`; plaintext
  ditolak secara tipe dan juga dicek saat runtime.
- `tests/backup-format.test.mjs` — tes logika format murni:
  `node --experimental-strip-types tests/backup-format.test.mjs`
