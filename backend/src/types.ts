export interface Env {
  DB: D1Database;
  SIGNALING: DurableObjectNamespace;
  /** Origin CORS yang diizinkan: "*" (dev) atau daftar dipisah koma. */
  ALLOWED_ORIGIN?: string;
  /** VAPID public key (base64url, 65 byte). Bukan rahasia. */
  VAPID_PUBLIC_KEY?: string;
  /** VAPID private key mentah base64url. Worker secret; jangan commit. */
  VAPID_PRIVATE_KEY?: string;
  /** Kontak operator VAPID: mailto:... atau https://... */
  VAPID_SUBJECT?: string;
  /**
   * Bucket R2 lampiran ciphertext (P3). Opsional agar Worker tetap bisa
   * deploy sebelum bucket dibuat; endpoint lampiran menjawab 503 sampai
   * binding ATTACHMENTS dipasang. Lihat README provisioning.
   */
  ATTACHMENTS?: R2Bucket;
}

export interface UserRow {
  id: string;
  email: string;
  display_name: string;
  identity_pubkey: string | null;
  created_at: number;
  /** Epoch ms terakhir terlihat; 0/null = belum pernah (migration 0002). */
  last_seen_at: number | null;
  /** Epoch ms foto profil terakhir diubah; 0/null = belum ada (0003). */
  avatar_updated_at?: number | null;
}

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  identityPublicKey: string | null;
  /** Epoch ms terakhir terlihat (presence), null bila belum pernah. */
  lastSeenAt: number | null;
  /** Epoch ms foto profil; null bila belum ada. URL: /api/users/:id/avatar?v=... */
  avatarUpdatedAt: number | null;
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
    avatarUpdatedAt:
      row.avatar_updated_at && row.avatar_updated_at > 0 ? row.avatar_updated_at : null,
  };
}
