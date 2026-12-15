// Web Push (RFC 8030/8291/8292) tanpa dependency runtime.
//
// Privasi: payload yang dibangun pemanggil WAJIB generik. Modul ini tidak
// menerima plaintext chat, nama pengirim, atau metadata percakapan; payload
// hanya membedakan pesan vs panggilan agar service worker bisa menampilkan
// notifikasi bangun-tidur. Isi sebenarnya tetap E2EE dan baru dibaca client
// setelah aplikasi dibuka.
//
// VAPID:
// - VAPID_PUBLIC_KEY: base64url titik P-256 tak terkompresi (65 byte).
// - VAPID_PRIVATE_KEY: base64url skalar privat P-256 mentah (32 byte),
//   disimpan sebagai Worker secret, tidak pernah di-commit.
// - VAPID_SUBJECT: "mailto:..." atau URL https kontak operator.
// Lihat scripts/generate-vapid.mjs + README untuk provisioning.

import { base64ToBytes, bytesToBase64Url } from "./crypto";

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface GenericPushPayload {
  kind: "message" | "call" | "test";
  title: "VuCall";
  body: string;
  /** Path relatif terhadap scope service worker; tanpa ID peer/pesan. */
  url: "./" | "./?tab=calls";
}

export function genericPushPayload(kind: GenericPushPayload["kind"]): GenericPushPayload {
  if (kind === "call") {
    return { kind, title: "VuCall", body: "Panggilan masuk", url: "./?tab=calls" };
  }
  if (kind === "test") {
    return { kind, title: "VuCall", body: "Notifikasi VuCall aktif", url: "./" };
  }
  return { kind, title: "VuCall", body: "Pesan baru", url: "./" };
}

export function vapidConfigFromEnv(env: {
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
}): VapidConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? "";
  const subject = env.VAPID_SUBJECT?.trim() ?? "";
  if (!publicKey || !privateKey || !subject) return null;
  const publicBytes = base64ToBytes(publicKey);
  const privateBytes = base64ToBytes(privateKey);
  if (!publicBytes || publicBytes.byteLength !== 65 || publicBytes[0] !== 0x04) return null;
  if (!privateBytes || privateBytes.byteLength !== 32) return null;
  if (!subject.startsWith("mailto:") && !subject.startsWith("https://")) return null;
  return { publicKey, privateKey, subject };
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const encoder = new TextEncoder();

async function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: salt as BufferSource,
      info: info as BufferSource,
    },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Enkripsi payload aes128gcm sesuai RFC 8291. Diekspor untuk tes lokal
 * (dekripsi independen di test suite), bukan endpoint publik.
 */
export async function encryptPushPayload(
  subscription: PushSubscriptionRecord,
  payload: GenericPushPayload,
): Promise<Uint8Array> {
  const uaPublic = base64ToBytes(subscription.p256dh);
  const authSecret = base64ToBytes(subscription.auth);
  if (!uaPublic || uaPublic.byteLength !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("invalid_push_p256dh");
  }
  if (!authSecret || authSecret.byteLength < 16) {
    throw new Error("invalid_push_auth");
  }

  const ephemeral = (await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  )) as CryptoKeyPair;
  const asPublic = new Uint8Array(
    (await crypto.subtle.exportKey("raw", ephemeral.publicKey)) as ArrayBuffer,
  );
  const uaKey = await crypto.subtle.importKey(
    "raw",
    uaPublic as BufferSource,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      ephemeral.privateKey,
      256,
    ),
  );

  // RFC 8291 §3.3: IKM diikat ke kedua kunci publik + auth secret.
  const keyInfo = concatBytes(
    encoder.encode("WebPush: info\0"),
    uaPublic,
    asPublic,
  );
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(
    salt,
    ikm,
    encoder.encode("Content-Encoding: aes128gcm\0"),
    16,
  );
  const nonce = await hkdf(
    salt,
    ikm,
    encoder.encode("Content-Encoding: nonce\0"),
    12,
  );
  const aesKey = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, [
    "encrypt",
  ]);
  // Delimiter 0x02 menandai record terakhir (RFC 8188).
  const plaintext = concatBytes(
    encoder.encode(JSON.stringify(payload)),
    new Uint8Array([0x02]),
  );
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, tagLength: 128 },
      aesKey,
      plaintext as BufferSource,
    ),
  );

  const header = new Uint8Array(16 + 4 + 1 + asPublic.byteLength);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false); // record size
  header[20] = asPublic.byteLength;
  header.set(asPublic, 21);
  return concatBytes(header, ciphertext);
}

export async function buildVapidAuthorization(
  endpoint: string,
  config: VapidConfig,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const publicBytes = base64ToBytes(config.publicKey);
  const privateBytes = base64ToBytes(config.privateKey);
  if (!publicBytes || publicBytes.byteLength !== 65 || !privateBytes) {
    throw new Error("invalid_vapid_keys");
  }
  const audience = new URL(endpoint).origin;
  const header = bytesToBase64Url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = bytesToBase64Url(
    encoder.encode(
      JSON.stringify({
        aud: audience,
        exp: nowSeconds + 12 * 60 * 60,
        sub: config.subject,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: bytesToBase64Url(publicBytes.slice(1, 33)),
      y: bytesToBase64Url(publicBytes.slice(33, 65)),
      d: bytesToBase64Url(privateBytes),
      ext: true,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      encoder.encode(signingInput) as BufferSource,
    ),
  );
  return `vapid t=${signingInput}.${bytesToBase64Url(signature)}, k=${config.publicKey}`;
}

export interface PushSendResult {
  status: number;
  ok: boolean;
  /** Endpoint sudah tidak ada; subscription harus dihapus. */
  gone: boolean;
}

export async function sendWebPush(
  subscription: PushSubscriptionRecord,
  payload: GenericPushPayload,
  config: VapidConfig,
  fetcher: typeof fetch = fetch,
): Promise<PushSendResult> {
  const body = await encryptPushPayload(subscription, payload);
  const authorization = await buildVapidAuthorization(subscription.endpoint, config);
  const response = await fetcher(subscription.endpoint, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      // Panggilan tidak berguna bila terlambat; pesan boleh menunggu lebih lama.
      TTL: payload.kind === "call" ? "60" : "86400",
      Urgency: payload.kind === "call" ? "high" : "normal",
      // Topic menggantikan notifikasi generik sebelumnya dari jenis sama,
      // tanpa membawa ID percakapan ke push service.
      Topic: payload.kind,
    },
    body: body as BodyInit,
  });
  return {
    status: response.status,
    ok: response.ok,
    gone: response.status === 404 || response.status === 410,
  };
}
