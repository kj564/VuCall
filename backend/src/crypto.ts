// Primitif kripto berbasis WebCrypto saja — tanpa dependency runtime.
//
// Password: PBKDF2-HMAC-SHA256, salt 16 byte acak per user, 100.000 iterasi.
// Trade-off: Workers Free plan membatasi CPU ~10 ms per request; PBKDF2
// 100k iterasi umumnya puluhan ms. Pengukuran live 15 Des 2026 (2 register
// + 4 login di free tier) semuanya berhasil tanpa error limit CPU,
// wall 345–1.291 ms termasuk latensi jaringan (lihat README). 100k lantai
// minimum yang masuk akal untuk PBKDF2-SHA256 (OWASP menyarankan 600k);
// menurunkannya demi free tier melemahkan hash secara nyata, jadi angka ini
// dipertahankan dan iterasi disimpan per-user agar bisa dinaikkan kelak.

export const PBKDF2_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;
const TOKEN_BYTES = 32;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 hari

const encoder = new TextEncoder();

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Decode base64 (standar atau url-safe). Return null bila tidak valid. */
export function base64ToBytes(input: string): Uint8Array | null {
  if (typeof input !== "string" || input.length === 0) return null;
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return null;
  try {
    const bin = atob(normalized);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export function randomBytes(n: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(n));
}

/** Perbandingan constant-time untuk dua byte array sama panjang. */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function pbkdf2(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations },
    key,
    HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export interface PasswordHash {
  hashB64: string;
  saltB64: string;
  iterations: number;
}

export async function hashPassword(password: string): Promise<PasswordHash> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return {
    hashB64: bytesToBase64(hash),
    saltB64: bytesToBase64(salt),
    iterations: PBKDF2_ITERATIONS,
  };
}

export async function verifyPassword(
  password: string,
  saltB64: string,
  iterations: number,
  expectedHashB64: string,
): Promise<boolean> {
  const salt = base64ToBytes(saltB64);
  const expected = base64ToBytes(expectedHashB64);
  if (!salt || !expected) return false;
  const actual = await pbkdf2(password, salt, iterations);
  return timingSafeEqual(actual, expected);
}

/**
 * Hash dummy agar login dengan email tak dikenal memakan waktu mirip
 * login password-salah (mengurangi oracle enumerasi email via timing).
 */
export async function burnPasswordTime(password: string): Promise<void> {
  await pbkdf2(password, new Uint8Array(SALT_BYTES), PBKDF2_ITERATIONS);
}

/** Token sesi mentah (dikirim ke client sekali); yang disimpan hanya hash-nya. */
export function newSessionToken(): string {
  return bytesToBase64Url(randomBytes(TOKEN_BYTES));
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(token));
  return bytesToBase64Url(new Uint8Array(digest));
}
