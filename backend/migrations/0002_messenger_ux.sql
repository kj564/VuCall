-- VuCall backend — Messenger UX: presence, riwayat panggilan, indeks pesan.
-- Aman untuk D1 remote via `wrangler d1 migrations apply vucall --remote`:
-- hanya ALTER TABLE ADD COLUMN (dengan DEFAULT, tanpa rewrite tabel) +
-- CREATE TABLE/INDEX IF NOT EXISTS. Terapkan migration ini SEBELUM deploy
-- Worker baru, karena query user memilih kolom last_seen_at.
-- Semua timestamp: epoch milidetik (INTEGER). 0 pada last_seen_at = belum
-- pernah terlihat (dipetakan ke null di API).

ALTER TABLE users ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_users_last_seen ON users(last_seen_at);

-- Riwayat panggilan 1:1. Media tetap P2P; tabel ini hanya metadata
-- (siapa menelepon siapa, mode, status akhir, timestamp) untuk tab Calls.
CREATE TABLE IF NOT EXISTS calls (
  id          TEXT PRIMARY KEY,                   -- UUID acak
  caller_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  callee_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode        TEXT NOT NULL CHECK (mode IN ('audio', 'video')),
  status      TEXT NOT NULL CHECK (status IN
                ('ringing', 'answered', 'ended', 'missed', 'declined')),
  created_at  INTEGER NOT NULL,
  answered_at INTEGER,                            -- NULL sampai dijawab
  ended_at    INTEGER                             -- NULL sampai status terminal
);
CREATE INDEX IF NOT EXISTS idx_calls_caller_created
  ON calls(caller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_calls_callee_created
  ON calls(callee_id, created_at DESC);

-- Indeks tambahan untuk daftar percakapan (preview + unread):
-- - unread: pesan masuk yang belum di-ack per pengirim.
-- - latest per peer dari sisi penerima (sisi pengirim sudah tercakup
--   idx_messages_pair (sender_id, recipient_id, created_at) dari 0001).
CREATE INDEX IF NOT EXISTS idx_messages_unread
  ON messages(recipient_id, sender_id, created_at)
  WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_messages_recipient_sender_created
  ON messages(recipient_id, sender_id, created_at DESC);
