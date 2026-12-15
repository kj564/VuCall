// VuCall backend — Worker API (auth, kontak, kunci publik, pesan E2EE
// tersimpan) + pintu masuk WebSocket signaling ke Durable Object.
//
// Tanpa dependency runtime: hanya WebCrypto + API Workers + D1.
// Media WebRTC tidak pernah lewat sini (P2P antar-browser).

import {
  base64ToBytes,
  burnPasswordTime,
  bytesToBase64,
  hashPassword,
  hashToken,
  newSessionToken,
  SESSION_TTL_MS,
  verifyPassword,
} from "./crypto";
import {
  genericPushPayload,
  sendWebPush,
  vapidConfigFromEnv,
  type GenericPushPayload,
} from "./push";
import { hitRateLimit } from "./ratelimit";
import { MAX_ENVELOPE_BYTES, SignalingRoom } from "./signaling";
import { toPublicUser, type Env, type UserRow } from "./types";

export { SignalingRoom };

const MAX_BODY_BYTES = 192 * 1024; // envelope 64 KiB / avatar 96 KiB + overhead JSON/base64
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ROOM_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,191}$/;
// Pair rooms are `pair:<userIdA>:<userIdB>` (sorted). Only the two named
// users may join — enforced in handleWebSocket before reaching the DO, so
// knowing/guessing a pair room id is not enough to enter a 1:1 call.
const PAIR_ROOM_RE = /^pair:([^:]+):([^:]+)$/;
// Chat rooms are `chat:pair:<userIdA>:<userIdB>` with the two UUIDs in
// sorted (canonical) order. Separate from call `pair:` rooms so typing
// indicators never mix with call signaling; only the two named users may
// join (enforced in handleWebSocket). Any other `chat:` room is rejected
// outright instead of falling through to the generic-room path.
const CHAT_PAIR_ROOM_RE = /^chat:pair:([^:]+):([^:]+)$/;
// Inbox realtime personal: hanya pemilik userId yang boleh join.
const INBOX_ROOM_RE = /^inbox:([^:]+)$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Rate limit (per isolate; lihat ratelimit.ts + README soal keterbatasan).
const AUTH_LIMIT = 30; // per IP per 10 menit (register+login gabungan)
const AUTH_WINDOW_MS = 10 * 60 * 1000;
const MESSAGE_LIMIT = 120; // per user per menit
const MESSAGE_WINDOW_MS = 60 * 1000;
const PRESENCE_LIMIT = 60; // heartbeat presence per user per menit
const PRESENCE_WINDOW_MS = 60 * 1000;
const CALL_LIMIT = 30; // panggilan baru per user per menit
const CALL_WINDOW_MS = 60 * 1000;
const PROFILE_LIMIT = 30; // update profil/avatar per user per 10 menit
const PROFILE_WINDOW_MS = 10 * 60 * 1000;
const PUSH_LIMIT = 30; // subscription/test push per user per 10 menit
const PUSH_WINDOW_MS = 10 * 60 * 1000;
const MAX_AVATAR_BYTES = 96 * 1024;
const ATTACHMENT_LIMIT = 60; // init/unggah lampiran per user per 10 menit
const ATTACHMENT_WINDOW_MS = 10 * 60 * 1000;
const ATTACHMENT_DOWNLOAD_LIMIT = 180; // unduh lampiran per user per menit
const MAX_ATTACHMENT_CIPHERTEXT_BYTES = 25 * 1024 * 1024 + 16; // plaintext 25 MiB + tag GCM
const CONVERSATION_THEMES = new Set([
  "blue", "purple", "pink", "green", "orange", "teal", "red", "mono",
]);

const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Util HTTP / CORS / error
// ---------------------------------------------------------------------------

function corsHeaders(env: Env, request: Request): Record<string, string> {
  const allowed = (env.ALLOWED_ORIGIN ?? "*").trim();
  const origin = request.headers.get("Origin");
  let allowOrigin: string | null = null;
  if (allowed === "*") {
    allowOrigin = "*";
  } else if (origin) {
    const list = allowed.split(",").map((s) => s.trim()).filter(Boolean);
    if (list.includes(origin)) allowOrigin = origin;
  }
  if (!allowOrigin) return {};
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    ...(allowOrigin !== "*" ? { Vary: "Origin" } : {}),
  };
}

function json(
  env: Env,
  request: Request,
  status: number,
  body: unknown,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(env, request) },
  });
}

function fail(env: Env, request: Request, status: number, error: string): Response {
  return json(env, request, status, { error });
}

type JsonBody = Record<string, unknown>;

/** Baca body JSON dengan batas ukuran. Return null bila tidak valid. */
async function readJsonBody(request: Request): Promise<JsonBody | null> {
  const text = await request.text();
  if (encoder.encode(text).byteLength > MAX_BODY_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as JsonBody;
  } catch {
    return null;
  }
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP") ?? "unknown";
}

// ---------------------------------------------------------------------------
// Validasi input
// ---------------------------------------------------------------------------

function validEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !EMAIL_RE.test(email)) return null;
  return email;
}

function validPassword(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length < 8 || value.length > 128) return null;
  return value;
}

function validDisplayName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  if (name.length === 0 || name.length > 80) return null;
  return name;
}

function validUserId(value: unknown): string | null {
  return typeof value === "string" && UUID_RE.test(value) ? value : null;
}

// ---------------------------------------------------------------------------
// Sesi
// ---------------------------------------------------------------------------

interface AuthUser extends UserRow {
  token_hash: string;
}

async function createSession(
  env: Env,
  userId: string,
): Promise<{ token: string; expiresAt: number }> {
  const token = newSessionToken();
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(await hashToken(token), userId, expiresAt, now)
    .run();
  return { token, expiresAt };
}

/** Verifikasi token sesi mentah ke D1. Return user atau null. */
async function authenticateToken(env: Env, token: string): Promise<AuthUser | null> {
  if (!token || token.length > 256) return null;
  const tokenHash = await hashToken(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.identity_pubkey, u.created_at, u.last_seen_at, u.avatar_updated_at,
            s.token_hash, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
  )
    .bind(tokenHash)
    .first<AuthUser & { expires_at: number }>();
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(tokenHash)
      .run();
    return null;
  }
  return row;
}

async function authenticate(env: Env, request: Request): Promise<AuthUser | null> {
  const header = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match?.[1]) return null;
  return authenticateToken(env, match[1].trim());
}


// ---------------------------------------------------------------------------
// Realtime inbox + Web Push generik
// ---------------------------------------------------------------------------

interface InboxEvent {
  event: "message" | "call" | "call-status" | "delivered" | "read" | "profile" | "settings";
  peerId?: string;
  messageId?: string;
  callId?: string;
  mode?: "audio" | "video";
  status?: string;
}

/** Dorong event metadata ke semua socket inbox user. Return jumlah socket. */
async function notifyInbox(env: Env, userId: string, event: InboxEvent): Promise<number> {
  try {
    const stub = env.SIGNALING.get(env.SIGNALING.idFromName(`inbox:${userId}`));
    const response = await stub.fetch("https://vucall.internal/notify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-vucall-internal-notify": "1",
      },
      body: JSON.stringify(event),
    });
    if (!response.ok) return 0;
    const body = (await response.json().catch(() => null)) as { delivered?: unknown } | null;
    return typeof body?.delivered === "number" ? body.delivered : 0;
  } catch {
    return 0;
  }
}

interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/**
 * Kirim Web Push generik ke semua perangkat user. Payload tidak pernah
 * berisi plaintext/nama/ID percakapan (lihat push.ts). Subscription yang
 * dinyatakan hilang oleh push service (404/410) dihapus.
 */
async function sendPushToUser(
  env: Env,
  userId: string,
  kind: GenericPushPayload["kind"],
): Promise<{ configured: boolean; subscriptions: number; sent: number; failed: number }> {
  const config = vapidConfigFromEnv(env);
  if (!config) return { configured: false, subscriptions: 0, sent: 0, failed: 0 };
  const { results } = await env.DB.prepare(
    `SELECT id, endpoint, p256dh, auth FROM push_subscriptions
      WHERE user_id = ? ORDER BY updated_at DESC LIMIT 20`,
  )
    .bind(userId)
    .all<PushSubscriptionRow>();
  let sent = 0;
  let failed = 0;
  await Promise.all(
    results.map(async (subscription) => {
      try {
        const result = await sendWebPush(
          subscription,
          genericPushPayload(kind),
          config,
        );
        if (result.ok) {
          sent += 1;
          await env.DB.prepare(
            `UPDATE push_subscriptions
                SET last_success_at = ?, failure_count = 0
              WHERE id = ?`,
          )
            .bind(Date.now(), subscription.id)
            .run();
        } else if (result.gone) {
          failed += 1;
          await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?")
            .bind(subscription.id)
            .run();
        } else {
          failed += 1;
          await env.DB.prepare(
            "UPDATE push_subscriptions SET failure_count = failure_count + 1 WHERE id = ?",
          )
            .bind(subscription.id)
            .run();
          // Subscription yang gagal terus-menerus (mis. VAPID berganti /
          // endpoint mati tanpa 404/410) akhirnya dibuang agar tidak
          // dicoba selamanya di setiap pesan. Sukses mereset hitungan,
          // jadi gangguan sesaat tidak menghapus subscription sehat.
          await env.DB.prepare(
            "DELETE FROM push_subscriptions WHERE id = ? AND failure_count >= 50",
          )
            .bind(subscription.id)
            .run();
        }
      } catch {
        failed += 1;
        await env.DB.prepare(
          "UPDATE push_subscriptions SET failure_count = failure_count + 1 WHERE id = ?",
        )
          .bind(subscription.id)
          .run()
          .catch(() => {});
      }
    }),
  );
  return { configured: true, subscriptions: results.length, sent, failed };
}

/**
 * Realtime dulu; push hanya bila tidak ada socket inbox aktif. Saat PWA
 * iOS tersuspensi socket biasanya tertutup, sehingga push yang membangunkan.
 * Bila aplikasi sedang terbuka, banner/thread realtime cukup dan pengguna
 * tidak menerima notifikasi ganda.
 */
async function notifyUser(
  env: Env,
  userId: string,
  event: InboxEvent,
  pushKind?: GenericPushPayload["kind"],
): Promise<void> {
  const delivered = await notifyInbox(env, userId, event);
  if (delivered === 0 && pushKind) await sendPushToUser(env, userId, pushKind);
}

// ---------------------------------------------------------------------------
// Handler API
// ---------------------------------------------------------------------------

async function handleRegister(env: Env, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const email = validEmail(body.email);
  const password = validPassword(body.password);
  const displayName = validDisplayName(body.displayName);
  if (!email) return fail(env, request, 400, "invalid_email");
  if (!password) return fail(env, request, 400, "invalid_password");
  if (!displayName) return fail(env, request, 400, "invalid_display_name");

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
    .bind(email)
    .first();
  if (existing) return fail(env, request, 409, "email_taken");

  const { hashB64, saltB64, iterations } = await hashPassword(password);
  const now = Date.now();
  const user: UserRow = {
    id: crypto.randomUUID(),
    email,
    display_name: displayName,
    identity_pubkey: null,
    created_at: now,
    last_seen_at: now,
    avatar_updated_at: 0,
  };
  try {
    await env.DB.prepare(
      `INSERT INTO users (id, email, display_name, password_hash, password_salt,
                          kdf_iterations, identity_pubkey, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
      .bind(
        user.id, email, displayName, hashB64, saltB64, iterations,
        user.created_at, user.last_seen_at,
      )
      .run();
  } catch {
    // Balapan dua register email sama: UNIQUE constraint yang menang.
    return fail(env, request, 409, "email_taken");
  }

  const { token, expiresAt } = await createSession(env, user.id);
  return json(env, request, 201, {
    token,
    sessionExpiresAt: expiresAt,
    user: toPublicUser(user),
  });
}

async function handleLogin(env: Env, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const email = validEmail(body.email);
  const password = validPassword(body.password);
  if (!email || !password) return fail(env, request, 400, "invalid_credentials_format");

  const row = await env.DB.prepare(
    `SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at, avatar_updated_at,
            password_hash, password_salt, kdf_iterations
       FROM users WHERE email = ?`,
  )
    .bind(email)
    .first<UserRow & { password_hash: string; password_salt: string; kdf_iterations: number }>();

  if (!row) {
    await burnPasswordTime(password);
    return fail(env, request, 401, "invalid_credentials");
  }
  const ok = await verifyPassword(
    password,
    row.password_salt,
    row.kdf_iterations,
    row.password_hash,
  );
  if (!ok) return fail(env, request, 401, "invalid_credentials");

  row.last_seen_at = Date.now();
  await env.DB.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?")
    .bind(row.last_seen_at, row.id)
    .run();
  // Bersihkan sesi kedaluwarsa user ini sekalian (housekeeping murah,
  // terindeks user_id); sesi aktif di perangkat lain tidak disentuh.
  await env.DB.prepare(
    "DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?",
  )
    .bind(row.id, Date.now())
    .run();
  const { token, expiresAt } = await createSession(env, row.id);
  return json(env, request, 200, {
    token,
    sessionExpiresAt: expiresAt,
    user: toPublicUser(row),
  });
}

async function handleLogout(env: Env, request: Request, me: AuthUser): Promise<Response> {
  await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
    .bind(me.token_hash)
    .run();
  return json(env, request, 200, { ok: true });
}

async function handlePutIdentityKey(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const bytes = typeof body.publicKey === "string" ? base64ToBytes(body.publicKey) : null;
  if (!bytes || bytes.byteLength !== 32) {
    return fail(env, request, 400, "invalid_public_key");
  }
  // Simpan bentuk base64 kanonik hasil re-encode.
  const canonical = bytesToBase64(bytes);
  await env.DB.prepare("UPDATE users SET identity_pubkey = ? WHERE id = ?")
    .bind(canonical, me.id)
    .run();
  return json(env, request, 200, { ok: true, identityPublicKey: canonical });
}

async function handleSearchUsers(
  env: Env,
  request: Request,
  me: AuthUser,
  url: URL,
): Promise<Response> {
  if (!hitRateLimit(`search:${me.id}`, 60, 60 * 1000)) {
    return fail(env, request, 429, "rate_limited");
  }
  const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  if (q.length === 0 || q.length > 254) return fail(env, request, 400, "invalid_query");
  // Escape wildcard LIKE agar q diperlakukan harfiah sebagai prefix.
  const prefix = q.replace(/[\\%_]/g, (c) => `\\${c}`) + "%";
  const { results } = await env.DB.prepare(
    `SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at, avatar_updated_at
       FROM users
      WHERE email LIKE ? ESCAPE '\\' AND id != ?
      ORDER BY email
      LIMIT 20`,
  )
    .bind(prefix, me.id)
    .all<UserRow>();
  return json(env, request, 200, { users: results.map(toPublicUser) });
}

async function handleAddContact(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const contactId = validUserId(body.contactId);
  if (!contactId) return fail(env, request, 400, "invalid_contact_id");
  if (contactId === me.id) return fail(env, request, 400, "cannot_add_self");

  const contact = await env.DB.prepare(
    "SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at, avatar_updated_at FROM users WHERE id = ?",
  )
    .bind(contactId)
    .first<UserRow>();
  if (!contact) return fail(env, request, 404, "user_not_found");

  // Kontak bersifat timbal balik (ala Messenger People/Chats): menambah
  // seseorang membuat kalian muncul di daftar kontak satu sama lain,
  // bukan hanya di sisi penambah. INSERT OR IGNORE dua arah = idempotent.
  // DELETE /api/contacts/:id hanya menghapus sisi pemanggil; sisi lawan
  // tetap ada sampai ia menghapusnya sendiri, dan add ulang memulihkan
  // sisi yang terhapus.
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO contacts (user_id, contact_id, created_at) VALUES (?, ?, ?)",
    ).bind(me.id, contactId, now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO contacts (user_id, contact_id, created_at) VALUES (?, ?, ?)",
    ).bind(contactId, me.id, now),
  ]);
  return json(env, request, 201, { ok: true, contact: toPublicUser(contact) });
}

async function handleListContacts(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.identity_pubkey, u.created_at, u.last_seen_at, u.avatar_updated_at
       FROM contacts c JOIN users u ON u.id = c.contact_id
      WHERE c.user_id = ?
      ORDER BY u.display_name, u.email`,
  )
    .bind(me.id)
    .all<UserRow>();
  return json(env, request, 200, { contacts: results.map(toPublicUser) });
}

async function handleDeleteContact(
  env: Env,
  request: Request,
  me: AuthUser,
  contactId: string,
): Promise<Response> {
  if (!validUserId(contactId)) return fail(env, request, 400, "invalid_contact_id");
  const res = await env.DB.prepare(
    "DELETE FROM contacts WHERE user_id = ? AND contact_id = ?",
  )
    .bind(me.id, contactId)
    .run();
  return json(env, request, 200, { ok: true, removed: (res.meta.changes ?? 0) > 0 });
}

interface MessageRow {
  id: string;
  sender_id: string;
  recipient_id: string;
  envelope: string;
  created_at: number;
  delivered_at: number | null;
  read_at: number | null;
  client_message_id: string | null;
}

const MESSAGE_COLUMNS =
  "id, sender_id, recipient_id, envelope, created_at, delivered_at, read_at, client_message_id";

/** Envelope tetap ciphertext apa adanya; server tidak membacanya. */
function toPublicMessage(m: MessageRow) {
  return {
    id: m.id,
    senderId: m.sender_id,
    recipientId: m.recipient_id,
    envelope: m.envelope,
    createdAt: m.created_at,
    deliveredAt: m.delivered_at,
    readAt: m.read_at,
    clientMessageId: m.client_message_id,
  };
}

// Kunci idempotency client: stabil per pesan antrean keluar (mis. UUID
// pesan optimistis). Cukup longgar untuk format client lama/baru, cukup
// ketat untuk menolak sampah. Unik per pengirim (migration 0005).
const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

async function handlePostMessage(
  env: Env,
  request: Request,
  me: AuthUser,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const recipientId = validUserId(body.recipientId);
  if (!recipientId) return fail(env, request, 400, "invalid_recipient_id");
  if (recipientId === me.id) return fail(env, request, 400, "cannot_message_self");
  if (typeof body.envelope !== "string" || body.envelope.length === 0) {
    return fail(env, request, 400, "invalid_envelope");
  }
  if (encoder.encode(body.envelope).byteLength > MAX_ENVELOPE_BYTES) {
    return fail(env, request, 413, "envelope_too_large");
  }
  let clientMessageId: string | null = null;
  if (body.clientMessageId !== undefined && body.clientMessageId !== null) {
    if (
      typeof body.clientMessageId !== "string" ||
      !CLIENT_MESSAGE_ID_RE.test(body.clientMessageId)
    ) {
      return fail(env, request, 400, "invalid_client_message_id");
    }
    clientMessageId = body.clientMessageId;
  }

  // Retry dengan kunci yang sama mengembalikan pesan asli (200,
  // deduplicated) tanpa insert/notify/push ulang. Envelope TIDAK
  // dibandingkan: retry client mengenkripsi ulang sehingga ciphertext
  // berbeda walau plaintext sama. Kunci yang sama untuk penerima lain
  // adalah konflik pemakaian kunci, bukan retry.
  if (clientMessageId) {
    const existing = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
        WHERE sender_id = ? AND client_message_id = ?`,
    )
      .bind(me.id, clientMessageId)
      .first<MessageRow>();
    if (existing) {
      if (existing.recipient_id !== recipientId) {
        return fail(env, request, 409, "idempotency_conflict");
      }
      return json(env, request, 200, {
        id: existing.id,
        createdAt: existing.created_at,
        deduplicated: true,
        message: toPublicMessage(existing),
      });
    }
  }

  if (!hitRateLimit(`msg:${me.id}`, MESSAGE_LIMIT, MESSAGE_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }

  const recipient = await env.DB.prepare("SELECT id FROM users WHERE id = ?")
    .bind(recipientId)
    .first();
  if (!recipient) return fail(env, request, 404, "user_not_found");

  // Envelope = ciphertext dari client; disimpan apa adanya, tak pernah dibaca.
  // ON CONFLICT menutup balapan dua retry bersamaan yang sama-sama lolos
  // pemeriksaan di atas: yang kalah mengambil baris pemenang.
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const inserted = await env.DB.prepare(
    `INSERT INTO messages (id, sender_id, recipient_id, envelope, created_at,
                           delivered_at, read_at, client_message_id)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)
     ON CONFLICT(sender_id, client_message_id)
       WHERE client_message_id IS NOT NULL DO NOTHING`,
  )
    .bind(id, me.id, recipientId, body.envelope, createdAt, clientMessageId)
    .run();
  if ((inserted.meta.changes ?? 0) === 0 && clientMessageId) {
    const winner = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
        WHERE sender_id = ? AND client_message_id = ?`,
    )
      .bind(me.id, clientMessageId)
      .first<MessageRow>();
    if (winner) {
      if (winner.recipient_id !== recipientId) {
        return fail(env, request, 409, "idempotency_conflict");
      }
      return json(env, request, 200, {
        id: winner.id,
        createdAt: winner.created_at,
        deduplicated: true,
        message: toPublicMessage(winner),
      });
    }
  }
  // Realtime inbox; Web Push generik hanya bila penerima tidak terhubung.
  ctx.waitUntil(
    notifyUser(
      env,
      recipientId,
      { event: "message", peerId: me.id, messageId: id },
      "message",
    ),
  );
  // `message` lengkap untuk client baru; id/createdAt top-level dipertahankan
  // untuk kompatibilitas client lama.
  return json(env, request, 201, {
    id,
    createdAt,
    deduplicated: false,
    message: {
      id,
      senderId: me.id,
      recipientId,
      envelope: body.envelope,
      createdAt,
      deliveredAt: null,
      readAt: null,
      clientMessageId,
    },
  });
}

// Cursor pagination thread: pasangan (created_at, id) pesan batas, urutan
// stabil walau banyak pesan semilisekon. Client memperlakukannya opaque:
// olderCursor dipakai sebagai ?before=, newerCursor sebagai ?after=.
interface MessageCursor {
  createdAt: number;
  id: string;
}

const CURSOR_RE = /^(\d{1,16}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function parseCursor(raw: string | null): MessageCursor | null | "invalid" {
  if (raw === null) return null;
  const match = CURSOR_RE.exec(raw);
  if (!match?.[1] || !match[2]) return "invalid";
  const createdAt = Number(match[1]);
  if (!Number.isSafeInteger(createdAt)) return "invalid";
  return { createdAt, id: match[2] };
}

function cursorOf(m: MessageRow): string {
  return `${m.created_at}:${m.id}`;
}

/**
 * GET /api/messages?with=<peerId>
 * - tanpa cursor/since: halaman TERBARU (limit pesan terakhir, urut naik).
 * - ?after=<cursor>: pesan sesudah cursor, urut naik (sinkron inkremental).
 * - ?before=<cursor>: halaman tepat sebelum cursor (muat lebih lama).
 * - ?since=<epochMs> (legacy): pesan created_at > since, urut naik;
 *   lanjutkan dengan after=newerCursor bila hasMoreNewer agar tidak ada
 *   pesan yang hilang melewati satu halaman.
 * Respons selalu menyertakan page {limit, hasMoreOlder, hasMoreNewer,
 * olderCursor, newerCursor}; pesan selalu urut (created_at, id) naik.
 */
async function handleListMessages(
  env: Env,
  request: Request,
  me: AuthUser,
  url: URL,
): Promise<Response> {
  const withId = validUserId(url.searchParams.get("with"));
  if (!withId) return fail(env, request, 400, "invalid_with");

  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw === null ? 200 : Number(limitRaw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    return fail(env, request, 400, "invalid_limit");
  }
  const before = parseCursor(url.searchParams.get("before"));
  const after = parseCursor(url.searchParams.get("after"));
  if (before === "invalid" || after === "invalid") {
    return fail(env, request, 400, "invalid_cursor");
  }
  const sinceRaw = url.searchParams.get("since");
  let since: number | null = null;
  if (sinceRaw !== null) {
    since = Number(sinceRaw);
    if (!Number.isSafeInteger(since) || since < 0) {
      return fail(env, request, 400, "invalid_since");
    }
  }
  if ((before && after) || (since !== null && (before || after))) {
    return fail(env, request, 400, "invalid_pagination");
  }

  const pair = `((sender_id = ? AND recipient_id = ?)
              OR (sender_id = ? AND recipient_id = ?))`;
  const pairBinds = [me.id, withId, withId, me.id];
  // Ambil limit+1 untuk tahu masih ada halaman berikutnya ke arah jalan.
  let rows: MessageRow[];
  let hasMoreTravel: boolean;
  if (before) {
    const { results } = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
        WHERE ${pair}
          AND (created_at < ? OR (created_at = ? AND id < ?))
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
    )
      .bind(...pairBinds, before.createdAt, before.createdAt, before.id, limit + 1)
      .all<MessageRow>();
    hasMoreTravel = results.length > limit;
    rows = results.slice(0, limit).reverse();
  } else if (after || since !== null) {
    const bound = after
      ? {
          clause: "(created_at > ? OR (created_at = ? AND id > ?))",
          binds: [after.createdAt, after.createdAt, after.id],
        }
      : { clause: "created_at > ?", binds: [since as number] };
    const { results } = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
        WHERE ${pair} AND ${bound.clause}
        ORDER BY created_at ASC, id ASC
        LIMIT ?`,
    )
      .bind(...pairBinds, ...bound.binds, limit + 1)
      .all<MessageRow>();
    hasMoreTravel = results.length > limit;
    rows = results.slice(0, limit);
  } else {
    const { results } = await env.DB.prepare(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
        WHERE ${pair}
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
    )
      .bind(...pairBinds, limit + 1)
      .all<MessageRow>();
    hasMoreTravel = results.length > limit;
    rows = results.slice(0, limit).reverse();
  }

  // Arah berlawanan dari arah jalan: satu query EXISTS terindeks.
  const existsBeyond = async (
    cursor: MessageCursor,
    direction: "older" | "newer",
    inclusive = false,
  ): Promise<boolean> => {
    const cmp = direction === "older" ? "<" : ">";
    const eq = inclusive ? "=" : cmp;
    const row = await env.DB.prepare(
      `SELECT 1 AS found FROM messages
        WHERE ${pair}
          AND (created_at ${cmp} ? OR (created_at = ? AND id ${eq} ?))
        LIMIT 1`,
    )
      .bind(...pairBinds, cursor.createdAt, cursor.createdAt, cursor.id)
      .first<{ found: number }>();
    return row !== null;
  };

  const first = rows[0];
  const last = rows[rows.length - 1];
  let hasMoreOlder: boolean;
  let hasMoreNewer: boolean;
  if (before || (!after && since === null)) {
    // Jalan mundur / halaman terbaru: travel = ke arah lebih lama.
    hasMoreOlder = hasMoreTravel;
    const anchor = last
      ? { createdAt: last.created_at, id: last.id }
      : before;
    // Halaman kosong sebelum cursor pertama: pesan cursor itu sendiri
    // adalah pesan yang lebih baru (inklusif).
    hasMoreNewer = anchor
      ? await existsBeyond(anchor, "newer", !last)
      : false;
  } else {
    hasMoreNewer = hasMoreTravel;
    const anchor = first
      ? { createdAt: first.created_at, id: first.id }
      : (after ?? (since !== null ? { createdAt: since, id: "\uffff" } : null));
    hasMoreOlder = anchor
      ? await existsBeyond(anchor, "older", !first && after !== null)
      : false;
  }

  return json(env, request, 200, {
    messages: rows.map(toPublicMessage),
    page: {
      limit,
      hasMoreOlder,
      hasMoreNewer,
      olderCursor: first ? cursorOf(first) : null,
      newerCursor: last ? cursorOf(last) : null,
    },
  });
}

type AckKind = "delivered" | "read";

/**
 * Ack penerima, dua semantik terpisah:
 * - kind=delivered: perangkat penerima sudah menerima (delivered_at),
 *   pesan TETAP unread.
 * - kind=read: penerima membuka/membaca thread (read_at, sekaligus
 *   delivered_at bila belum terisi karena membaca mengimplikasikan menerima).
 * Tanpa kind = read, semantik ack client lama (ack saat thread dibuka).
 */
async function handleAckMessages(
  env: Env,
  request: Request,
  me: AuthUser,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 200) {
    return fail(env, request, 400, "invalid_ids");
  }
  const kind: AckKind = body.kind === undefined ? "read" : (body.kind as AckKind);
  if (kind !== "delivered" && kind !== "read") {
    return fail(env, request, 400, "invalid_ack_kind");
  }
  const ids: string[] = [];
  for (const id of body.ids) {
    const valid = validUserId(id);
    if (!valid) return fail(env, request, 400, "invalid_ids");
    ids.push(valid);
  }
  const placeholders = ids.map(() => "?").join(",");
  const pendingColumn = kind === "read" ? "read_at" : "delivered_at";
  const { results: senders } = await env.DB.prepare(
    `SELECT DISTINCT sender_id FROM messages
      WHERE recipient_id = ? AND ${pendingColumn} IS NULL AND id IN (${placeholders})`,
  )
    .bind(me.id, ...ids)
    .all<{ sender_id: string }>();
  const now = Date.now();
  const res =
    kind === "read"
      ? await env.DB.prepare(
          `UPDATE messages
              SET read_at = COALESCE(read_at, ?),
                  delivered_at = COALESCE(delivered_at, ?)
            WHERE recipient_id = ? AND read_at IS NULL AND id IN (${placeholders})`,
        )
          .bind(now, now, me.id, ...ids)
          .run()
      : await env.DB.prepare(
          `UPDATE messages SET delivered_at = COALESCE(delivered_at, ?)
            WHERE recipient_id = ? AND delivered_at IS NULL AND id IN (${placeholders})`,
        )
          .bind(now, me.id, ...ids)
          .run();
  if ((res.meta.changes ?? 0) > 0) {
    for (const sender of senders) {
      ctx.waitUntil(notifyInbox(env, sender.sender_id, { event: kind, peerId: me.id }));
    }
  }
  return json(env, request, 200, { ok: true, kind, updated: res.meta.changes ?? 0 });
}

/**
 * Tandai semua pesan masuk dari peer-peer ini sebagai delivered (bukan
 * read). Dipanggil client saat daftar percakapan/inbox tersinkron:
 * perangkat penerima terbukti online dan pesan tersedia, tetapi thread
 * belum tentu dibuka. Idempotent; hanya baris delivered_at NULL berubah.
 */
async function handleMarkDelivered(
  env: Env,
  request: Request,
  me: AuthUser,
  ctx: ExecutionContext,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  if (
    !Array.isArray(body.peerIds) ||
    body.peerIds.length === 0 ||
    body.peerIds.length > 100
  ) {
    return fail(env, request, 400, "invalid_peer_ids");
  }
  const peerIds: string[] = [];
  for (const id of body.peerIds) {
    const valid = validUserId(id);
    if (!valid || valid === me.id) return fail(env, request, 400, "invalid_peer_ids");
    if (!peerIds.includes(valid)) peerIds.push(valid);
  }
  const placeholders = peerIds.map(() => "?").join(",");
  const { results: senders } = await env.DB.prepare(
    `SELECT DISTINCT sender_id FROM messages
      WHERE recipient_id = ? AND delivered_at IS NULL
        AND sender_id IN (${placeholders})`,
  )
    .bind(me.id, ...peerIds)
    .all<{ sender_id: string }>();
  const res = await env.DB.prepare(
    `UPDATE messages SET delivered_at = ?
      WHERE recipient_id = ? AND delivered_at IS NULL
        AND sender_id IN (${placeholders})`,
  )
    .bind(Date.now(), me.id, ...peerIds)
    .run();
  if ((res.meta.changes ?? 0) > 0) {
    for (const sender of senders) {
      ctx.waitUntil(
        notifyInbox(env, sender.sender_id, { event: "delivered", peerId: me.id }),
      );
    }
  }
  return json(env, request, 200, { ok: true, updated: res.meta.changes ?? 0 });
}


// ---------------------------------------------------------------------------
// Profil, foto, pengaturan percakapan, Web Push (P1)
// ---------------------------------------------------------------------------

async function fetchPublicUser(env: Env, id: string): Promise<UserRow | null> {
  return env.DB.prepare(
    `SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at,
            avatar_updated_at
       FROM users WHERE id = ?`,
  )
    .bind(id)
    .first<UserRow>();
}

async function handleUpdateProfile(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  if (!hitRateLimit(`profile:${me.id}`, PROFILE_LIMIT, PROFILE_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const hasName = Object.prototype.hasOwnProperty.call(body, "displayName");
  const hasAvatar = Object.prototype.hasOwnProperty.call(body, "avatarDataUrl");
  if (!hasName && !hasAvatar) return fail(env, request, 400, "nothing_to_update");

  let displayName = me.display_name;
  if (hasName) {
    const valid = validDisplayName(body.displayName);
    if (!valid) return fail(env, request, 400, "invalid_display_name");
    displayName = valid;
  }

  let avatarData: string | null | undefined;
  let avatarMime: string | null | undefined;
  let avatarUpdatedAt = me.avatar_updated_at ?? 0;
  if (hasAvatar) {
    if (body.avatarDataUrl === null) {
      avatarData = null;
      avatarMime = null;
      avatarUpdatedAt = 0;
    } else if (typeof body.avatarDataUrl === "string") {
      const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(
        body.avatarDataUrl,
      );
      const bytes = match?.[2] ? base64ToBytes(match[2]) : null;
      if (!match?.[1] || !bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_AVATAR_BYTES) {
        return fail(env, request, 400, "invalid_avatar");
      }
      // Simpan base64 kanonik hasil re-encode, bukan string client apa adanya.
      avatarData = bytesToBase64(bytes);
      avatarMime = match[1];
      avatarUpdatedAt = Date.now();
    } else {
      return fail(env, request, 400, "invalid_avatar");
    }
  }

  if (hasAvatar) {
    await env.DB.prepare(
      `UPDATE users
          SET display_name = ?, avatar_data = ?, avatar_mime = ?, avatar_updated_at = ?
        WHERE id = ?`,
    )
      .bind(displayName, avatarData ?? null, avatarMime ?? null, avatarUpdatedAt, me.id)
      .run();
  } else {
    await env.DB.prepare("UPDATE users SET display_name = ? WHERE id = ?")
      .bind(displayName, me.id)
      .run();
  }
  const updated = await fetchPublicUser(env, me.id);
  return json(env, request, 200, { user: toPublicUser(updated ?? me) });
}

/**
 * Foto profil publik (seperti Messenger): <img> tidak bisa mengirim Bearer
 * token. Yang terekspos hanya gambar yang memang dipilih user sebagai foto
 * profil, di-cache lama dan divalidasi ETag avatar_updated_at. UUID user
 * tetap harus diketahui; endpoint ini tidak bisa enumerasi daftar user.
 */
async function handleGetAvatar(
  env: Env,
  request: Request,
  userId: string,
): Promise<Response> {
  if (!validUserId(userId)) return fail(env, request, 400, "invalid_user_id");
  const row = await env.DB.prepare(
    "SELECT avatar_data, avatar_mime, avatar_updated_at FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<{ avatar_data: string | null; avatar_mime: string | null; avatar_updated_at: number }>();
  const bytes = row?.avatar_data ? base64ToBytes(row.avatar_data) : null;
  if (!row?.avatar_mime || !bytes) return fail(env, request, 404, "avatar_not_found");
  const etag = `"avatar-${row.avatar_updated_at}"`;
  const headers: Record<string, string> = {
    "Content-Type": row.avatar_mime,
    "Cache-Control": "public, max-age=31536000, immutable",
    ETag: etag,
    ...corsHeaders(env, request),
  };
  if (request.headers.get("If-None-Match") === etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(bytes as BodyInit, { status: 200, headers });
}

interface ConversationSettingRow {
  peer_id: string;
  nickname: string | null;
  theme: string;
  quick_emoji: string;
  updated_at: number;
}

function toPublicConversationSetting(row: ConversationSettingRow) {
  return {
    peerId: row.peer_id,
    nickname: row.nickname,
    theme: row.theme,
    quickEmoji: row.quick_emoji,
    updatedAt: row.updated_at,
  };
}

async function handleListConversationSettings(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT peer_id, nickname, theme, quick_emoji, updated_at
       FROM conversation_settings WHERE user_id = ? ORDER BY updated_at DESC LIMIT 500`,
  )
    .bind(me.id)
    .all<ConversationSettingRow>();
  return json(env, request, 200, {
    settings: results.map(toPublicConversationSetting),
  });
}

async function handlePutConversationSetting(
  env: Env,
  request: Request,
  me: AuthUser,
  peerId: string,
): Promise<Response> {
  if (!validUserId(peerId) || peerId === me.id) {
    return fail(env, request, 400, "invalid_peer_id");
  }
  const peer = await fetchPublicUser(env, peerId);
  if (!peer) return fail(env, request, 404, "user_not_found");
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");

  let nickname: string | null = null;
  if (body.nickname !== null && body.nickname !== undefined && body.nickname !== "") {
    if (typeof body.nickname !== "string") return fail(env, request, 400, "invalid_nickname");
    nickname = body.nickname.trim();
    if (nickname.length === 0) nickname = null;
    else if (nickname.length > 40) return fail(env, request, 400, "invalid_nickname");
  }
  const theme = typeof body.theme === "string" ? body.theme : "blue";
  if (!CONVERSATION_THEMES.has(theme)) return fail(env, request, 400, "invalid_theme");
  const quickEmoji = typeof body.quickEmoji === "string" ? body.quickEmoji.trim() : "👍";
  if (
    quickEmoji.length === 0 ||
    quickEmoji.length > 16 ||
    /[\s<>\u0000-\u001f\u007f]/u.test(quickEmoji)
  ) {
    return fail(env, request, 400, "invalid_quick_emoji");
  }

  const updatedAt = Date.now();
  await env.DB.prepare(
    `INSERT INTO conversation_settings
       (user_id, peer_id, nickname, theme, quick_emoji, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, peer_id) DO UPDATE SET
       nickname = excluded.nickname,
       theme = excluded.theme,
       quick_emoji = excluded.quick_emoji,
       updated_at = excluded.updated_at`,
  )
    .bind(me.id, peerId, nickname, theme, quickEmoji, updatedAt)
    .run();
  return json(env, request, 200, {
    setting: toPublicConversationSetting({
      peer_id: peerId,
      nickname,
      theme,
      quick_emoji: quickEmoji,
      updated_at: updatedAt,
    }),
  });
}

async function handlePushConfig(
  env: Env,
  request: Request,
  _me: AuthUser,
): Promise<Response> {
  const config = vapidConfigFromEnv(env);
  return json(env, request, 200, {
    configured: Boolean(config),
    publicKey: config?.publicKey ?? null,
  });
}

function validPushSubscription(body: JsonBody): {
  endpoint: string;
  p256dh: string;
  auth: string;
} | null {
  const endpoint = typeof body.endpoint === "string" ? body.endpoint.trim() : "";
  const keys =
    typeof body.keys === "object" && body.keys !== null && !Array.isArray(body.keys)
      ? (body.keys as Record<string, unknown>)
      : null;
  const p256dh = typeof keys?.p256dh === "string" ? keys.p256dh : "";
  const auth = typeof keys?.auth === "string" ? keys.auth : "";
  if (endpoint.length === 0 || endpoint.length > 2048) return null;
  try {
    if (new URL(endpoint).protocol !== "https:") return null;
  } catch {
    return null;
  }
  const p256dhBytes = base64ToBytes(p256dh);
  const authBytes = base64ToBytes(auth);
  if (!p256dhBytes || p256dhBytes.byteLength !== 65 || p256dhBytes[0] !== 0x04) return null;
  if (!authBytes || authBytes.byteLength < 16 || authBytes.byteLength > 64) return null;
  return { endpoint, p256dh, auth };
}

async function handleSavePushSubscription(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  if (!hitRateLimit(`push:${me.id}`, PUSH_LIMIT, PUSH_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const subscription = validPushSubscription(body);
  if (!subscription) return fail(env, request, 400, "invalid_subscription");
  const now = Date.now();
  const userAgent = request.headers.get("User-Agent")?.slice(0, 256) ?? null;
  // Endpoint unik per browser/PWA. Bila perangkat berganti akun, endpoint
  // dipindah ke akun yang baru login agar notifikasi tidak salah orang.
  await env.DB.prepare(
    `INSERT INTO push_subscriptions
       (id, user_id, endpoint, p256dh, auth, user_agent, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(endpoint) DO UPDATE SET
       user_id = excluded.user_id,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       user_agent = excluded.user_agent,
       updated_at = excluded.updated_at,
       failure_count = 0`,
  )
    .bind(
      crypto.randomUUID(),
      me.id,
      subscription.endpoint,
      subscription.p256dh,
      subscription.auth,
      userAgent,
      now,
      now,
    )
    .run();
  return json(env, request, 201, { ok: true });
}

async function handleDeletePushSubscription(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body || typeof body.endpoint !== "string") {
    return fail(env, request, 400, "invalid_endpoint");
  }
  const res = await env.DB.prepare(
    "DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?",
  )
    .bind(me.id, body.endpoint)
    .run();
  return json(env, request, 200, { ok: true, removed: (res.meta.changes ?? 0) > 0 });
}

async function handleTestPush(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  if (!hitRateLimit(`push-test:${me.id}`, 10, PUSH_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }
  const result = await sendPushToUser(env, me.id, "test");
  if (!result.configured) return fail(env, request, 503, "push_not_configured");
  if (result.subscriptions === 0) return fail(env, request, 404, "no_push_subscription");
  return json(env, request, 200, { ok: result.sent > 0, ...result });
}

// ---------------------------------------------------------------------------
// Lampiran besar terenkripsi R2 (P3)
// ---------------------------------------------------------------------------

interface AttachmentRow {
  id: string;
  owner_id: string;
  recipient_id: string;
  object_key: string;
  size_bytes: number;
  status: "pending" | "uploaded";
  created_at: number;
  uploaded_at: number | null;
  expires_at: number;
}

async function fetchAttachment(env: Env, id: string): Promise<AttachmentRow | null> {
  return env.DB.prepare(
    `SELECT id, owner_id, recipient_id, object_key, size_bytes, status,
            created_at, uploaded_at, expires_at
       FROM attachments WHERE id = ?`,
  )
    .bind(id)
    .first<AttachmentRow>();
}

async function handleAttachmentConfig(
  env: Env,
  request: Request,
  _me: AuthUser,
): Promise<Response> {
  return json(env, request, 200, {
    configured: Boolean(env.ATTACHMENTS),
    maxBytes: MAX_ATTACHMENT_CIPHERTEXT_BYTES,
  });
}

async function handleInitAttachment(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  if (!env.ATTACHMENTS) return fail(env, request, 503, "attachment_storage_not_configured");
  if (!hitRateLimit(`attachment:${me.id}`, ATTACHMENT_LIMIT, ATTACHMENT_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const recipientId = validUserId(body.recipientId);
  if (!recipientId || recipientId === me.id) {
    return fail(env, request, 400, "invalid_recipient_id");
  }
  const size = body.size;
  if (
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX_ATTACHMENT_CIPHERTEXT_BYTES
  ) {
    return fail(env, request, 413, "attachment_too_large");
  }
  const recipient = await env.DB.prepare("SELECT id FROM users WHERE id = ?")
    .bind(recipientId)
    .first();
  if (!recipient) return fail(env, request, 404, "user_not_found");

  const now = Date.now();
  // Bersihkan pending kedaluwarsa milik pengunggah; objek uploaded tidak
  // kedaluwarsa karena pesan E2EE dapat merujuknya kapan pun.
  await env.DB.prepare(
    "DELETE FROM attachments WHERE owner_id = ? AND status = 'pending' AND expires_at <= ?",
  )
    .bind(me.id, now)
    .run();
  const id = crypto.randomUUID();
  const objectKey = `attachments/${id}`;
  await env.DB.prepare(
    `INSERT INTO attachments
       (id, owner_id, recipient_id, object_key, size_bytes, status,
        created_at, uploaded_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, ?)`,
  )
    .bind(id, me.id, recipientId, objectKey, size, now, now + 24 * 60 * 60 * 1000)
    .run();
  return json(env, request, 201, {
    attachment: {
      id,
      uploadPath: `/api/attachments/${id}/upload`,
      maxBytes: MAX_ATTACHMENT_CIPHERTEXT_BYTES,
    },
  });
}

async function handleUploadAttachment(
  env: Env,
  request: Request,
  me: AuthUser,
  attachmentId: string,
): Promise<Response> {
  if (!env.ATTACHMENTS) return fail(env, request, 503, "attachment_storage_not_configured");
  if (!validUserId(attachmentId)) return fail(env, request, 400, "invalid_attachment_id");
  if (!hitRateLimit(`attachment:${me.id}`, ATTACHMENT_LIMIT, ATTACHMENT_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }
  const attachment = await fetchAttachment(env, attachmentId);
  if (!attachment) return fail(env, request, 404, "attachment_not_found");
  if (attachment.owner_id !== me.id) return fail(env, request, 403, "forbidden");
  if (attachment.status === "uploaded") {
    return json(env, request, 200, { ok: true, attachment: { id: attachment.id } });
  }
  if (attachment.expires_at <= Date.now()) {
    return fail(env, request, 410, "attachment_upload_expired");
  }
  const declaredLength = Number(request.headers.get("Content-Length") ?? NaN);
  if (Number.isFinite(declaredLength) && declaredLength !== attachment.size_bytes) {
    return fail(env, request, 400, "attachment_size_mismatch");
  }
  const ciphertext = await request.arrayBuffer();
  if (ciphertext.byteLength !== attachment.size_bytes) {
    return fail(env, request, 400, "attachment_size_mismatch");
  }
  await env.ATTACHMENTS.put(attachment.object_key, ciphertext, {
    httpMetadata: { contentType: "application/octet-stream" },
  });
  await env.DB.prepare(
    "UPDATE attachments SET status = 'uploaded', uploaded_at = ? WHERE id = ? AND status = 'pending'",
  )
    .bind(Date.now(), attachment.id)
    .run();
  return json(env, request, 200, { ok: true, attachment: { id: attachment.id } });
}

async function handleDownloadAttachment(
  env: Env,
  request: Request,
  me: AuthUser,
  attachmentId: string,
): Promise<Response> {
  if (!env.ATTACHMENTS) return fail(env, request, 503, "attachment_storage_not_configured");
  if (!validUserId(attachmentId)) return fail(env, request, 400, "invalid_attachment_id");
  if (!hitRateLimit(`attachment-download:${me.id}`, ATTACHMENT_DOWNLOAD_LIMIT, 60 * 1000)) {
    return fail(env, request, 429, "rate_limited");
  }
  const attachment = await fetchAttachment(env, attachmentId);
  if (!attachment || attachment.status !== "uploaded") {
    return fail(env, request, 404, "attachment_not_found");
  }
  if (attachment.owner_id !== me.id && attachment.recipient_id !== me.id) {
    return fail(env, request, 403, "forbidden");
  }
  const object = await env.ATTACHMENTS.get(attachment.object_key);
  if (!object) return fail(env, request, 404, "attachment_not_found");
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(attachment.size_bytes),
      "Cache-Control": "private, no-store",
      ...corsHeaders(env, request),
    },
  });
}

async function handleDeleteAttachment(
  env: Env,
  request: Request,
  me: AuthUser,
  attachmentId: string,
): Promise<Response> {
  if (!validUserId(attachmentId)) return fail(env, request, 400, "invalid_attachment_id");
  const attachment = await fetchAttachment(env, attachmentId);
  if (!attachment) return fail(env, request, 404, "attachment_not_found");
  if (attachment.owner_id !== me.id) return fail(env, request, 403, "forbidden");
  if (env.ATTACHMENTS) await env.ATTACHMENTS.delete(attachment.object_key);
  await env.DB.prepare("DELETE FROM attachments WHERE id = ?").bind(attachment.id).run();
  return json(env, request, 200, { ok: true, removed: true });
}

// ---------------------------------------------------------------------------
// Presence, daftar percakapan, riwayat panggilan (Messenger UX)
// ---------------------------------------------------------------------------

async function handlePresence(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  if (!hitRateLimit(`presence:${me.id}`, PRESENCE_LIMIT, PRESENCE_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }
  const lastSeenAt = Date.now();
  await env.DB.prepare("UPDATE users SET last_seen_at = ? WHERE id = ?")
    .bind(lastSeenAt, me.id)
    .run();
  return json(env, request, 200, { ok: true, lastSeenAt });
}

interface ConversationRow extends UserRow {
  lm_id: string | null;
  lm_sender_id: string | null;
  lm_recipient_id: string | null;
  lm_envelope: string | null;
  lm_created_at: number | null;
  lm_delivered_at: number | null;
  lm_read_at: number | null;
  lm_client_message_id: string | null;
  unread_count: number;
}

/**
 * Daftar percakapan ala Messenger Chats: gabungan kontak DAN semua user
 * yang pernah bertukar pesan dengan saya (termasuk pengirim yang belum
 * jadi kontak, agar pesan masuk tidak tersembunyi). latestMessage hanya
 * metadata + envelope ciphertext untuk preview terdekripsi di client;
 * unreadCount = pesan masuk yang belum dibaca (read_at IS NULL);
 * delivered saja tidak mengurangi unread.
 */
async function handleListConversations(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  const { results } = await env.DB.prepare(
    `WITH peers AS (
       SELECT contact_id AS peer_id FROM contacts WHERE user_id = ?
       UNION
       SELECT CASE WHEN sender_id = ? THEN recipient_id ELSE sender_id END
         FROM messages
        WHERE sender_id = ? OR recipient_id = ?
     )
     SELECT u.id, u.email, u.display_name, u.identity_pubkey, u.created_at,
            u.last_seen_at, u.avatar_updated_at,
            lm.id AS lm_id, lm.sender_id AS lm_sender_id,
            lm.recipient_id AS lm_recipient_id, lm.envelope AS lm_envelope,
            lm.created_at AS lm_created_at, lm.delivered_at AS lm_delivered_at,
            lm.read_at AS lm_read_at, lm.client_message_id AS lm_client_message_id,
            (SELECT COUNT(*) FROM messages um
              WHERE um.sender_id = u.id AND um.recipient_id = ?
                AND um.read_at IS NULL) AS unread_count
       FROM peers p
       JOIN users u ON u.id = p.peer_id
       LEFT JOIN messages lm ON lm.id = (
         SELECT m.id FROM messages m
          WHERE (m.sender_id = ? AND m.recipient_id = u.id)
             OR (m.sender_id = u.id AND m.recipient_id = ?)
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT 1
       )
      WHERE u.id != ?
      ORDER BY (lm.created_at IS NULL) ASC, lm.created_at DESC,
               u.display_name COLLATE NOCASE ASC, u.email ASC
      LIMIT 500`,
  )
    .bind(me.id, me.id, me.id, me.id, me.id, me.id, me.id, me.id)
    .all<ConversationRow>();
  return json(env, request, 200, {
    conversations: results.map((row) => ({
      user: toPublicUser(row),
      latestMessage:
        row.lm_id === null
          ? null
          : toPublicMessage({
              id: row.lm_id,
              sender_id: row.lm_sender_id as string,
              recipient_id: row.lm_recipient_id as string,
              envelope: row.lm_envelope as string,
              created_at: row.lm_created_at as number,
              delivered_at: row.lm_delivered_at,
              read_at: row.lm_read_at,
              client_message_id: row.lm_client_message_id,
            }),
      unreadCount: row.unread_count,
      lastMessageAt: row.lm_created_at,
    })),
  });
}

type CallMode = "audio" | "video";
type CallStatus = "ringing" | "answered" | "ended" | "missed" | "declined";
const CALL_STATUSES = new Set<string>([
  "ringing",
  "answered",
  "ended",
  "missed",
  "declined",
]);

interface CallRow {
  id: string;
  caller_id: string;
  callee_id: string;
  mode: CallMode;
  status: CallStatus;
  created_at: number;
  answered_at: number | null;
  ended_at: number | null;
}

/** Bentuk publik panggilan relatif terhadap `me` (peer + direction). */
function toPublicCall(call: CallRow, meId: string, peer: UserRow) {
  return {
    id: call.id,
    callerId: call.caller_id,
    calleeId: call.callee_id,
    mode: call.mode,
    status: call.status,
    createdAt: call.created_at,
    answeredAt: call.answered_at,
    endedAt: call.ended_at,
    direction: call.caller_id === meId ? "outgoing" : "incoming",
    peer: toPublicUser(peer),
  };
}

async function fetchCall(env: Env, id: string): Promise<CallRow | null> {
  return env.DB.prepare(
    `SELECT id, caller_id, callee_id, mode, status, created_at,
            answered_at, ended_at
       FROM calls WHERE id = ?`,
  )
    .bind(id)
    .first<CallRow>();
}

async function fetchUser(env: Env, id: string): Promise<UserRow | null> {
  return env.DB.prepare(
    "SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at, avatar_updated_at FROM users WHERE id = ?",
  )
    .bind(id)
    .first<UserRow>();
}

async function handleCreateCall(
  env: Env,
  request: Request,
  me: AuthUser,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!hitRateLimit(`call:${me.id}`, CALL_LIMIT, CALL_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const calleeId = validUserId(body.calleeId);
  if (!calleeId) return fail(env, request, 400, "invalid_callee_id");
  if (calleeId === me.id) return fail(env, request, 400, "cannot_call_self");
  if (body.mode !== "audio" && body.mode !== "video") {
    return fail(env, request, 400, "invalid_mode");
  }
  const callee = await fetchUser(env, calleeId);
  if (!callee) return fail(env, request, 404, "user_not_found");

  const call: CallRow = {
    id: crypto.randomUUID(),
    caller_id: me.id,
    callee_id: calleeId,
    mode: body.mode,
    status: "ringing",
    created_at: Date.now(),
    answered_at: null,
    ended_at: null,
  };
  await env.DB.prepare(
    `INSERT INTO calls (id, caller_id, callee_id, mode, status, created_at,
                        answered_at, ended_at)
     VALUES (?, ?, ?, ?, 'ringing', ?, NULL, NULL)`,
  )
    .bind(call.id, call.caller_id, call.callee_id, call.mode, call.created_at)
    .run();
  ctx.waitUntil(
    notifyUser(
      env,
      calleeId,
      { event: "call", peerId: me.id, callId: call.id, mode: call.mode, status: "ringing" },
      "call",
    ),
  );
  return json(env, request, 201, { call: toPublicCall(call, me.id, callee) });
}

interface CallHistoryRow extends CallRow {
  peer_id: string;
  peer_email: string;
  peer_display_name: string;
  peer_identity_pubkey: string | null;
  peer_created_at: number;
  peer_last_seen_at: number | null;
  peer_avatar_updated_at: number | null;
}

async function handleListCalls(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.caller_id, c.callee_id, c.mode, c.status, c.created_at,
            c.answered_at, c.ended_at,
            p.id AS peer_id, p.email AS peer_email,
            p.display_name AS peer_display_name,
            p.identity_pubkey AS peer_identity_pubkey,
            p.created_at AS peer_created_at,
            p.last_seen_at AS peer_last_seen_at,
            p.avatar_updated_at AS peer_avatar_updated_at
       FROM calls c
       JOIN users p
         ON p.id = CASE WHEN c.caller_id = ? THEN c.callee_id ELSE c.caller_id END
      WHERE c.caller_id = ? OR c.callee_id = ?
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT 100`,
  )
    .bind(me.id, me.id, me.id)
    .all<CallHistoryRow>();
  return json(env, request, 200, {
    calls: results.map((row) =>
      toPublicCall(row, me.id, {
        id: row.peer_id,
        email: row.peer_email,
        display_name: row.peer_display_name,
        identity_pubkey: row.peer_identity_pubkey,
        created_at: row.peer_created_at,
        last_seen_at: row.peer_last_seen_at,
        avatar_updated_at: row.peer_avatar_updated_at,
      }),
    ),
  });
}

/**
 * Transisi status panggilan. Otorisasi per status tujuan:
 * - answered / declined / missed: hanya callee, dari ringing.
 * - ended: caller atau callee, dari ringing (batal) atau answered (tutup).
 * Status terminal (ended/missed/declined) tidak bisa berubah lagi.
 * PATCH ulang ke status yang sama oleh pihak yang berhak = idempotent
 * 200 (mis. kedua pihak menutup bersamaan), bukan error.
 * answered_at/ended_at selalu diisi server, tidak pernah dari client.
 */
async function handlePatchCall(
  env: Env,
  request: Request,
  me: AuthUser,
  callId: string,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!validUserId(callId)) return fail(env, request, 400, "invalid_call_id");
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  if (typeof body.status !== "string" || !CALL_STATUSES.has(body.status)) {
    return fail(env, request, 400, "invalid_status");
  }
  const target = body.status as CallStatus;

  const call = await fetchCall(env, callId);
  if (!call) return fail(env, request, 404, "call_not_found");
  const isCaller = call.caller_id === me.id;
  const isCallee = call.callee_id === me.id;
  if (!isCaller && !isCallee) return fail(env, request, 403, "forbidden");

  // "ringing" hanya status awal: tidak ada transisi masuk ke sana
  // (allowedFrom kosong -> 409), kecuali PATCH idempotent saat masih ringing.
  const actorAllowed = target === "ended" || target === "ringing" ? true : isCallee;
  if (!actorAllowed) return fail(env, request, 403, "forbidden");

  const peer = await fetchUser(env, isCaller ? call.callee_id : call.caller_id);
  if (!peer) return fail(env, request, 404, "user_not_found");

  if (call.status === target) {
    return json(env, request, 200, { call: toPublicCall(call, me.id, peer) });
  }
  const allowedFrom: Record<CallStatus, CallStatus[]> = {
    ringing: [],
    answered: ["ringing"],
    declined: ["ringing"],
    missed: ["ringing"],
    ended: ["ringing", "answered"],
  };
  if (!allowedFrom[target].includes(call.status)) {
    return fail(env, request, 409, "invalid_transition");
  }

  const now = Date.now();
  const answeredAt = target === "answered" ? now : call.answered_at;
  const endedAt = target === "answered" ? call.ended_at : now;
  // Update kondisional pada status lama agar balapan dua PATCH tidak
  // saling menimpa (mis. answered vs declined bersamaan).
  const res = await env.DB.prepare(
    `UPDATE calls SET status = ?, answered_at = ?, ended_at = ?
      WHERE id = ? AND status = ?`,
  )
    .bind(target, answeredAt, endedAt, call.id, call.status)
    .run();
  if ((res.meta.changes ?? 0) === 0) {
    const fresh = await fetchCall(env, call.id);
    if (fresh && fresh.status === target) {
      return json(env, request, 200, { call: toPublicCall(fresh, me.id, peer) });
    }
    return fail(env, request, 409, "invalid_transition");
  }
  const updated: CallRow = {
    ...call,
    status: target,
    answered_at: answeredAt,
    ended_at: endedAt,
  };
  ctx.waitUntil(
    notifyInbox(env, peer.id, {
      event: "call-status",
      peerId: me.id,
      callId: call.id,
      mode: call.mode,
      status: target,
    }),
  );
  return json(env, request, 200, { call: toPublicCall(updated, me.id, peer) });
}

// ---------------------------------------------------------------------------
// WebSocket signaling (verifikasi token di Worker, lalu serahkan ke DO)
// ---------------------------------------------------------------------------

async function handleWebSocket(env: Env, request: Request, url: URL): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return fail(env, request, 426, "expected_websocket");
  }
  const room = url.searchParams.get("room") ?? "";
  if (!ROOM_RE.test(room)) return fail(env, request, 400, "invalid_room");
  const token = url.searchParams.get("token") ?? "";
  const me = await authenticateToken(env, token);
  if (!me) return fail(env, request, 401, "unauthorized");
  const pair = PAIR_ROOM_RE.exec(room);
  if (pair && me.id !== pair[1] && me.id !== pair[2]) {
    return fail(env, request, 403, "not_a_pair_member");
  }
  if (room.startsWith("inbox:")) {
    const inbox = INBOX_ROOM_RE.exec(room);
    if (!inbox?.[1] || !validUserId(inbox[1])) {
      return fail(env, request, 400, "invalid_inbox_room");
    }
    if (me.id !== inbox[1]) return fail(env, request, 403, "not_inbox_owner");
  }
  if (room.startsWith("chat:")) {
    const chatPair = CHAT_PAIR_ROOM_RE.exec(room);
    const a = chatPair?.[1];
    const b = chatPair?.[2];
    // Bentuk kanonik saja: dua UUID berbeda, terurut naik. Ini mencegah
    // room chat generik/acak dan duplikat urutan terbalik untuk pasangan
    // yang sama; selain dua user bernama, tidak ada yang bisa masuk.
    if (!a || !b || !validUserId(a) || !validUserId(b) || a >= b) {
      return fail(env, request, 400, "invalid_chat_room");
    }
    if (me.id !== a && me.id !== b) {
      return fail(env, request, 403, "not_a_pair_member");
    }
  }

  const stub = env.SIGNALING.get(env.SIGNALING.idFromName(room));
  const forwarded = new Request(request.url, request);
  forwarded.headers.set("x-vucall-user-id", me.id);
  forwarded.headers.set("x-vucall-room", room);
  return stub.fetch(forwarded);
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    try {
      if (method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(env, request) });
      }

      if (pathname === "/" && method === "GET") {
        return json(env, request, 200, { ok: true, service: "vucall-backend" });
      }

      const avatarMatch = /^\/api\/users\/([^/]+)\/avatar$/.exec(pathname);
      if (avatarMatch?.[1] && method === "GET") {
        return await handleGetAvatar(env, request, decodeURIComponent(avatarMatch[1]));
      }

      if (pathname === "/ws" && method === "GET") {
        return await handleWebSocket(env, request, url);
      }

      // Endpoint publik auth (rate limit per IP).
      if (pathname === "/api/auth/register" || pathname === "/api/auth/login") {
        if (method !== "POST") return fail(env, request, 405, "method_not_allowed");
        if (!hitRateLimit(`auth:${clientIp(request)}`, AUTH_LIMIT, AUTH_WINDOW_MS)) {
          return fail(env, request, 429, "rate_limited");
        }
        return pathname.endsWith("register")
          ? await handleRegister(env, request)
          : await handleLogin(env, request);
      }

      // Semua /api/* lain butuh Bearer token.
      if (pathname.startsWith("/api/")) {
        const me = await authenticate(env, request);
        if (!me) return fail(env, request, 401, "unauthorized");

        if (pathname === "/api/auth/logout" && method === "POST") {
          return await handleLogout(env, request, me);
        }
        if (pathname === "/api/me" && method === "GET") {
          return json(env, request, 200, { user: toPublicUser(me) });
        }
        if (pathname === "/api/me/profile" && method === "PUT") {
          return await handleUpdateProfile(env, request, me);
        }
        if (pathname === "/api/me/identity-key" && method === "PUT") {
          return await handlePutIdentityKey(env, request, me);
        }
        if (pathname === "/api/users/search" && method === "GET") {
          return await handleSearchUsers(env, request, me, url);
        }
        const userMatch = /^\/api\/users\/([^/]+)$/.exec(pathname);
        if (userMatch?.[1] && method === "GET") {
          const id = validUserId(decodeURIComponent(userMatch[1]));
          if (!id) return fail(env, request, 400, "invalid_user_id");
          const row = await env.DB.prepare(
            "SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at, avatar_updated_at FROM users WHERE id = ?",
          )
            .bind(id)
            .first<UserRow>();
          if (!row) return fail(env, request, 404, "user_not_found");
          return json(env, request, 200, { user: toPublicUser(row) });
        }
        if (pathname === "/api/contacts" && method === "POST") {
          return await handleAddContact(env, request, me);
        }
        if (pathname === "/api/contacts" && method === "GET") {
          return await handleListContacts(env, request, me);
        }
        const contactMatch = /^\/api\/contacts\/([^/]+)$/.exec(pathname);
        if (contactMatch?.[1] && method === "DELETE") {
          return await handleDeleteContact(
            env,
            request,
            me,
            decodeURIComponent(contactMatch[1]),
          );
        }
        if (pathname === "/api/messages" && method === "POST") {
          return await handlePostMessage(env, request, me, ctx);
        }
        if (pathname === "/api/messages" && method === "GET") {
          return await handleListMessages(env, request, me, url);
        }
        if (pathname === "/api/messages/ack" && method === "POST") {
          return await handleAckMessages(env, request, me, ctx);
        }
        if (pathname === "/api/messages/delivered" && method === "POST") {
          return await handleMarkDelivered(env, request, me, ctx);
        }
        if (pathname === "/api/conversation-settings" && method === "GET") {
          return await handleListConversationSettings(env, request, me);
        }
        const settingMatch = /^\/api\/conversation-settings\/([^/]+)$/.exec(pathname);
        if (settingMatch?.[1] && method === "PUT") {
          return await handlePutConversationSetting(
            env,
            request,
            me,
            decodeURIComponent(settingMatch[1]),
          );
        }
        if (pathname === "/api/push/config" && method === "GET") {
          return await handlePushConfig(env, request, me);
        }
        if (pathname === "/api/push/subscriptions" && method === "POST") {
          return await handleSavePushSubscription(env, request, me);
        }
        if (pathname === "/api/push/subscriptions" && method === "DELETE") {
          return await handleDeletePushSubscription(env, request, me);
        }
        if (pathname === "/api/push/test" && method === "POST") {
          return await handleTestPush(env, request, me);
        }
        if (pathname === "/api/attachments/config" && method === "GET") {
          return await handleAttachmentConfig(env, request, me);
        }
        if (pathname === "/api/attachments/init" && method === "POST") {
          return await handleInitAttachment(env, request, me);
        }
        const attachmentUploadMatch = /^\/api\/attachments\/([^/]+)\/upload$/.exec(pathname);
        if (attachmentUploadMatch?.[1] && method === "PUT") {
          return await handleUploadAttachment(
            env,
            request,
            me,
            decodeURIComponent(attachmentUploadMatch[1]),
          );
        }
        const attachmentMatch = /^\/api\/attachments\/([^/]+)$/.exec(pathname);
        if (attachmentMatch?.[1] && method === "GET") {
          return await handleDownloadAttachment(
            env,
            request,
            me,
            decodeURIComponent(attachmentMatch[1]),
          );
        }
        if (attachmentMatch?.[1] && method === "DELETE") {
          return await handleDeleteAttachment(
            env,
            request,
            me,
            decodeURIComponent(attachmentMatch[1]),
          );
        }
        if (pathname === "/api/presence" && method === "POST") {
          return await handlePresence(env, request, me);
        }
        if (pathname === "/api/conversations" && method === "GET") {
          return await handleListConversations(env, request, me);
        }
        if (pathname === "/api/calls" && method === "POST") {
          return await handleCreateCall(env, request, me, ctx);
        }
        if (pathname === "/api/calls" && method === "GET") {
          return await handleListCalls(env, request, me);
        }
        const callMatch = /^\/api\/calls\/([^/]+)$/.exec(pathname);
        if (callMatch?.[1] && method === "PATCH") {
          return await handlePatchCall(
            env,
            request,
            me,
            decodeURIComponent(callMatch[1]),
            ctx,
          );
        }
        return fail(env, request, 404, "not_found");
      }

      return fail(env, request, 404, "not_found");
    } catch (err) {
      console.error("unhandled error", err);
      return fail(env, request, 500, "internal_error");
    }
  },
};
