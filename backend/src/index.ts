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
import { hitRateLimit } from "./ratelimit";
import { MAX_ENVELOPE_BYTES, SignalingRoom } from "./signaling";
import { toPublicUser, type Env, type UserRow } from "./types";

export { SignalingRoom };

const MAX_BODY_BYTES = 128 * 1024; // envelope maks 64 KiB + overhead JSON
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

async function createSession(env: Env, userId: string): Promise<string> {
  const token = newSessionToken();
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
  )
    .bind(await hashToken(token), userId, now + SESSION_TTL_MS, now)
    .run();
  return token;
}

/** Verifikasi token sesi mentah ke D1. Return user atau null. */
async function authenticateToken(env: Env, token: string): Promise<AuthUser | null> {
  if (!token || token.length > 256) return null;
  const tokenHash = await hashToken(token);
  const row = await env.DB.prepare(
    `SELECT u.id, u.email, u.display_name, u.identity_pubkey, u.created_at, u.last_seen_at,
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

  const token = await createSession(env, user.id);
  return json(env, request, 201, { token, user: toPublicUser(user) });
}

async function handleLogin(env: Env, request: Request): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  const email = validEmail(body.email);
  const password = validPassword(body.password);
  if (!email || !password) return fail(env, request, 400, "invalid_credentials_format");

  const row = await env.DB.prepare(
    `SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at,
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
  const token = await createSession(env, row.id);
  return json(env, request, 200, { token, user: toPublicUser(row) });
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
    `SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at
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
    "SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at FROM users WHERE id = ?",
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
    `SELECT u.id, u.email, u.display_name, u.identity_pubkey, u.created_at, u.last_seen_at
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

async function handlePostMessage(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  if (!hitRateLimit(`msg:${me.id}`, MESSAGE_LIMIT, MESSAGE_WINDOW_MS)) {
    return fail(env, request, 429, "rate_limited");
  }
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

  const recipient = await env.DB.prepare("SELECT id FROM users WHERE id = ?")
    .bind(recipientId)
    .first();
  if (!recipient) return fail(env, request, 404, "user_not_found");

  // Envelope = ciphertext dari client; disimpan apa adanya, tak pernah dibaca.
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  await env.DB.prepare(
    `INSERT INTO messages (id, sender_id, recipient_id, envelope, created_at, delivered_at)
     VALUES (?, ?, ?, ?, ?, NULL)`,
  )
    .bind(id, me.id, recipientId, body.envelope, createdAt)
    .run();
  // `message` lengkap untuk client baru; id/createdAt top-level dipertahankan
  // untuk kompatibilitas client lama.
  return json(env, request, 201, {
    id,
    createdAt,
    message: {
      id,
      senderId: me.id,
      recipientId,
      envelope: body.envelope,
      createdAt,
      deliveredAt: null,
    },
  });
}

interface MessageRow {
  id: string;
  sender_id: string;
  recipient_id: string;
  envelope: string;
  created_at: number;
  delivered_at: number | null;
}

/** Envelope tetap ciphertext apa adanya; server tidak membacanya. */
function toPublicMessage(m: MessageRow) {
  return {
    id: m.id,
    senderId: m.sender_id,
    recipientId: m.recipient_id,
    envelope: m.envelope,
    createdAt: m.created_at,
    deliveredAt: m.delivered_at,
  };
}

async function handleListMessages(
  env: Env,
  request: Request,
  me: AuthUser,
  url: URL,
): Promise<Response> {
  const withId = validUserId(url.searchParams.get("with"));
  if (!withId) return fail(env, request, 400, "invalid_with");
  const sinceRaw = url.searchParams.get("since") ?? "0";
  const since = Number(sinceRaw);
  if (!Number.isSafeInteger(since) || since < 0) {
    return fail(env, request, 400, "invalid_since");
  }
  const { results } = await env.DB.prepare(
    `SELECT id, sender_id, recipient_id, envelope, created_at, delivered_at
       FROM messages
      WHERE ((sender_id = ? AND recipient_id = ?)
          OR (sender_id = ? AND recipient_id = ?))
        AND created_at > ?
      ORDER BY created_at ASC, id ASC
      LIMIT 200`,
  )
    .bind(me.id, withId, withId, me.id, since)
    .all<MessageRow>();
  return json(env, request, 200, { messages: results.map(toPublicMessage) });
}

async function handleAckMessages(
  env: Env,
  request: Request,
  me: AuthUser,
): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body) return fail(env, request, 400, "invalid_json");
  if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 200) {
    return fail(env, request, 400, "invalid_ids");
  }
  const ids: string[] = [];
  for (const id of body.ids) {
    const valid = validUserId(id);
    if (!valid) return fail(env, request, 400, "invalid_ids");
    ids.push(valid);
  }
  const placeholders = ids.map(() => "?").join(",");
  const res = await env.DB.prepare(
    `UPDATE messages SET delivered_at = ?
      WHERE recipient_id = ? AND delivered_at IS NULL AND id IN (${placeholders})`,
  )
    .bind(Date.now(), me.id, ...ids)
    .run();
  return json(env, request, 200, { ok: true, updated: res.meta.changes ?? 0 });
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
  unread_count: number;
}

/**
 * Daftar percakapan ala Messenger Chats: gabungan kontak DAN semua user
 * yang pernah bertukar pesan dengan saya (termasuk pengirim yang belum
 * jadi kontak, agar pesan masuk tidak tersembunyi). latestMessage hanya
 * metadata + envelope ciphertext untuk preview terdekripsi di client;
 * unreadCount = pesan masuk yang belum di-ack (delivered_at IS NULL).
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
            u.last_seen_at,
            lm.id AS lm_id, lm.sender_id AS lm_sender_id,
            lm.recipient_id AS lm_recipient_id, lm.envelope AS lm_envelope,
            lm.created_at AS lm_created_at, lm.delivered_at AS lm_delivered_at,
            (SELECT COUNT(*) FROM messages um
              WHERE um.sender_id = u.id AND um.recipient_id = ?
                AND um.delivered_at IS NULL) AS unread_count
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
    "SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at FROM users WHERE id = ?",
  )
    .bind(id)
    .first<UserRow>();
}

async function handleCreateCall(
  env: Env,
  request: Request,
  me: AuthUser,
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
  return json(env, request, 201, { call: toPublicCall(call, me.id, callee) });
}

interface CallHistoryRow extends CallRow {
  peer_id: string;
  peer_email: string;
  peer_display_name: string;
  peer_identity_pubkey: string | null;
  peer_created_at: number;
  peer_last_seen_at: number | null;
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
            p.last_seen_at AS peer_last_seen_at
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
  async fetch(request: Request, env: Env): Promise<Response> {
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
            "SELECT id, email, display_name, identity_pubkey, created_at, last_seen_at FROM users WHERE id = ?",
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
          return await handlePostMessage(env, request, me);
        }
        if (pathname === "/api/messages" && method === "GET") {
          return await handleListMessages(env, request, me, url);
        }
        if (pathname === "/api/messages/ack" && method === "POST") {
          return await handleAckMessages(env, request, me);
        }
        if (pathname === "/api/presence" && method === "POST") {
          return await handlePresence(env, request, me);
        }
        if (pathname === "/api/conversations" && method === "GET") {
          return await handleListConversations(env, request, me);
        }
        if (pathname === "/api/calls" && method === "POST") {
          return await handleCreateCall(env, request, me);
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
