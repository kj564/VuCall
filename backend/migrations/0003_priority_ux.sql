-- VuCall backend — prioritas UX P1: foto profil kecil, pengaturan
-- percakapan personal, dan subscription Web Push.
--
-- Terapkan migration ini SEBELUM deploy Worker baru: query user memilih
-- users.avatar_updated_at. Semua timestamp epoch milidetik.
--
-- Foto profil sengaja disimpan sebagai blob kecil terkompresi di D1
-- (client mengecilkan ke maks 256x256 JPEG/WebP; Worker menolak >96 KiB).
-- Trade-off: tidak perlu bucket R2 / binding baru hanya untuk avatar dan
-- endpoint avatar bisa cache lama dengan ETag avatar_updated_at. R2 tetap
-- dipakai untuk lampiran besar (migration berikutnya), bukan avatar.
-- avatar_data adalah base64 gambar profil publik (bukan data E2EE).

ALTER TABLE users ADD COLUMN avatar_data TEXT;
ALTER TABLE users ADD COLUMN avatar_mime TEXT;
ALTER TABLE users ADD COLUMN avatar_updated_at INTEGER NOT NULL DEFAULT 0;

-- Pengaturan percakapan bersifat personal per pemilik akun: nickname,
-- tema, dan emoji cepat yang dipilih seseorang tidak mengubah tampilan
-- lawan bicaranya dan tidak dikirim sebagai plaintext pesan.
CREATE TABLE IF NOT EXISTS conversation_settings (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  nickname    TEXT,
  theme       TEXT NOT NULL DEFAULT 'blue',
  quick_emoji TEXT NOT NULL DEFAULT '👍',
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, peer_id)
);
CREATE INDEX IF NOT EXISTS idx_conversation_settings_peer
  ON conversation_settings(peer_id);

-- Satu baris per endpoint browser/PWA. Endpoint adalah URL push service
-- (Apple/Google/Mozilla), p256dh/auth adalah kunci subscription Web Push.
-- Payload yang dikirim Worker hanya generik ("pesan/panggilan baru"),
-- tidak pernah plaintext, nama pengirim, atau isi chat.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint        TEXT NOT NULL UNIQUE,
  p256dh          TEXT NOT NULL,
  auth            TEXT NOT NULL,
  user_agent      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  last_success_at INTEGER,
  failure_count   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions(user_id, updated_at DESC);
