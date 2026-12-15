-- VuCall backend — kebenaran data pesan (idempotency + delivered/read).
--
-- Terapkan migration ini SEBELUM deploy Worker baru: query pesan memilih
-- client_message_id + read_at.
--
-- 1) client_message_id: kunci idempotency dari client, stabil per pesan
--    antrean keluar. Retry kirim (mis. respons pertama hilang di jaringan)
--    memakai kunci yang sama sehingga server mengembalikan pesan asli,
--    bukan menduplikasi. NULL untuk pesan lama / client lama tanpa kunci.
--    Unik per pengirim: dua user berbeda boleh memakai kunci yang sama.
--
-- 2) read_at: memisahkan "diterima perangkat penerima" (delivered_at)
--    dari "dibaca penerima" (read_at). Sebelumnya ack tunggal mengisi
--    delivered_at saat thread dibuka, jadi delivered_at lama sebenarnya
--    berarti sudah dibaca. Backfill read_at = delivered_at mempertahankan
--    semantik lama persis: unread tidak berubah, tanda baca tidak hilang.
--    Setelah migration, ack kind=delivered hanya mengisi delivered_at
--    (unread tetap), ack kind=read mengisi keduanya.

ALTER TABLE messages ADD COLUMN client_message_id TEXT;
ALTER TABLE messages ADD COLUMN read_at INTEGER;

UPDATE messages SET read_at = delivered_at
 WHERE delivered_at IS NOT NULL AND read_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_id
  ON messages(sender_id, client_message_id)
  WHERE client_message_id IS NOT NULL;

-- Cursor pagination thread terurut (created_at, id) dua arah.
CREATE INDEX IF NOT EXISTS idx_messages_pair_cursor
  ON messages(sender_id, recipient_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_pair_cursor_rev
  ON messages(recipient_id, sender_id, created_at, id);

-- Unread sekarang = belum dibaca (read_at IS NULL), bukan belum delivered.
DROP INDEX IF EXISTS idx_messages_unread;
CREATE INDEX IF NOT EXISTS idx_messages_unread
  ON messages(recipient_id, sender_id, created_at)
  WHERE read_at IS NULL;
