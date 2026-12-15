-- VuCall backend — lampiran besar terenkripsi client (P3).
--
-- Ciphertext disimpan di R2 bucket binding ATTACHMENTS; D1 hanya metadata
-- kepemilikan/penerima/ukuran/status. Kunci AES-GCM + IV tidak pernah
-- sampai ke server: keduanya hidup di payload pesan E2EE client.
-- Terapkan migration sebelum deploy Worker baru.

CREATE TABLE IF NOT EXISTS attachments (
  id           TEXT PRIMARY KEY,                  -- UUID acak, juga nama objek R2
  owner_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_key   TEXT NOT NULL UNIQUE,              -- attachments/<id>
  size_bytes   INTEGER NOT NULL,                  -- ukuran ciphertext persis
  status       TEXT NOT NULL CHECK (status IN ('pending', 'uploaded')),
  created_at   INTEGER NOT NULL,
  uploaded_at  INTEGER,
  expires_at   INTEGER NOT NULL                   -- batas unggah pending
);
CREATE INDEX IF NOT EXISTS idx_attachments_owner_created
  ON attachments(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attachments_recipient_created
  ON attachments(recipient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attachments_pending_expiry
  ON attachments(status, expires_at);
