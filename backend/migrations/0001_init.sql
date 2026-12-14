-- VuCall backend — skema awal (D1 / SQLite).
-- Semua timestamp: epoch milidetik (INTEGER).
-- Server TIDAK pernah melihat plaintext pesan: `messages.envelope` adalah
-- ciphertext JSON yang dibuat client (E2EE), disimpan apa adanya.

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,               -- UUID acak
  email           TEXT NOT NULL UNIQUE,           -- disimpan lowercase
  display_name    TEXT NOT NULL,
  password_hash   TEXT NOT NULL,                  -- base64, PBKDF2-HMAC-SHA256 32 byte
  password_salt   TEXT NOT NULL,                  -- base64, 16 byte acak per user
  kdf_iterations  INTEGER NOT NULL,               -- iterasi PBKDF2 saat hash dibuat
  identity_pubkey TEXT,                           -- base64, 32 byte; NULL sampai client mengunggah
  created_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,                    -- base64url SHA-256(token); token mentah tidak disimpan
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS contacts (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  contact_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, contact_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id           TEXT PRIMARY KEY,                  -- UUID acak
  sender_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  envelope     TEXT NOT NULL,                     -- ciphertext dari client, maks 64 KiB
  created_at   INTEGER NOT NULL,
  delivered_at INTEGER                            -- NULL = belum di-ack penerima
);
-- Query utama: percakapan dua arah terurut waktu.
CREATE INDEX IF NOT EXISTS idx_messages_pair
  ON messages(sender_id, recipient_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_recipient
  ON messages(recipient_id, created_at);
