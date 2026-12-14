export interface Env {
  DB: D1Database;
  SIGNALING: DurableObjectNamespace;
  /** Origin CORS yang diizinkan: "*" (dev) atau daftar dipisah koma. */
  ALLOWED_ORIGIN?: string;
}

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  identity_pubkey: string | null;
  created_at: number;
  /** Epoch ms terakhir terlihat; 0/null = belum pernah (migration 0002). */
  last_seen_at: number | null;
}

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  identityPublicKey: string | null;
  /** Epoch ms terakhir terlihat (presence), null bila belum pernah. */
  lastSeenAt: number | null;
}

export function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    identityPublicKey: row.identity_pubkey,
    // Kolom DEFAULT 0 untuk user lama sebelum migration 0002; 0 bukan
    // timestamp yang masuk akal, jadi tampilkan sebagai null.
    lastSeenAt: row.last_seen_at && row.last_seen_at > 0 ? row.last_seen_at : null,
  };
}
