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
}

export interface PublicUser {
  id: string;
  email: string;
  displayName: string;
  identityPublicKey: string | null;
}

export function toPublicUser(row: UserRow): PublicUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    identityPublicKey: row.identity_pubkey,
  };
}
