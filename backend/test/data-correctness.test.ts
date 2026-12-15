// Tes kebenaran data: idempotency kirim, cursor pagination thread,
// semantik delivered vs read, dan sesi kedaluwarsa (migration 0005).

import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

const BASE = "http://vucall.test";

interface TestEnv {
  DB: D1Database;
  TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
}

beforeAll(async () => {
  await applyD1Migrations((env as TestEnv).DB, (env as TestEnv).TEST_MIGRATIONS);
});

async function api(
  path: string,
  init: RequestInit & { token?: string } = {},
): Promise<{ status: number; body: any }> {
  const { token, ...rest } = init;
  const res = await SELF.fetch(`${BASE}${path}`, {
    ...rest,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(rest.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => null);
  return { status: res.status, body };
}

const post = (path: string, data: unknown, token?: string) =>
  api(path, { method: "POST", body: JSON.stringify(data), token });

let seq = 0;
async function registerUser(label: string) {
  seq += 1;
  const email = `${label}${seq}@example.com`;
  const res = await post("/api/auth/register", {
    email,
    password: "password-rahasia-1",
    displayName: `User ${label}`,
  });
  expect(res.status).toBe(201);
  return { email, token: res.body.token as string, user: res.body.user, body: res.body };
}

describe("idempotency kirim pesan", () => {
  it("retry kunci sama mengembalikan pesan asli, tidak menduplikasi", async () => {
    const a = await registerUser("idem-a");
    const b = await registerUser("idem-b");
    const key = "temp-123e4567-e89b-12d3-a456-426614174000";

    const first = await post(
      "/api/messages",
      { recipientId: b.user.id, envelope: "cipher-1", clientMessageId: key },
      a.token,
    );
    expect(first.status).toBe(201);
    expect(first.body.deduplicated).toBe(false);
    expect(first.body.message.clientMessageId).toBe(key);
    expect(first.body.message.readAt).toBeNull();

    // Retry: envelope berbeda (enkripsi ulang) tetap pesan yang sama.
    const retry = await post(
      "/api/messages",
      { recipientId: b.user.id, envelope: "cipher-1-retry", clientMessageId: key },
      a.token,
    );
    expect(retry.status).toBe(200);
    expect(retry.body.deduplicated).toBe(true);
    expect(retry.body.id).toBe(first.body.id);
    expect(retry.body.createdAt).toBe(first.body.createdAt);
    expect(retry.body.message.envelope).toBe("cipher-1");

    const list = await api(`/api/messages?with=${a.user.id}`, { token: b.token });
    expect(list.body.messages).toHaveLength(1);

    // Kunci sama, penerima lain = konflik, bukan pesan baru.
    const c = await registerUser("idem-c");
    const conflict = await post(
      "/api/messages",
      { recipientId: c.user.id, envelope: "cipher-x", clientMessageId: key },
      a.token,
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.error).toBe("idempotency_conflict");

    // Pengirim lain boleh memakai kunci yang sama persis.
    const otherSender = await post(
      "/api/messages",
      { recipientId: a.user.id, envelope: "cipher-2", clientMessageId: key },
      b.token,
    );
    expect(otherSender.status).toBe(201);
    expect(otherSender.body.id).not.toBe(first.body.id);

    // Tanpa kunci (client lama): perilaku lama, tiap POST pesan baru.
    const noKey1 = await post("/api/messages", { recipientId: b.user.id, envelope: "x1" }, a.token);
    const noKey2 = await post("/api/messages", { recipientId: b.user.id, envelope: "x1" }, a.token);
    expect(noKey1.status).toBe(201);
    expect(noKey2.body.id).not.toBe(noKey1.body.id);
    expect(noKey1.body.message.clientMessageId).toBeNull();

    const badKey = await post(
      "/api/messages",
      { recipientId: b.user.id, envelope: "x", clientMessageId: "!!" },
      a.token,
    );
    expect(badKey.status).toBe(400);
    expect(badKey.body.error).toBe("invalid_client_message_id");
  });
});

describe("cursor pagination thread", () => {
  it("250 pesan: halaman terbaru, before, after, since tanpa hilang/duplikat", async () => {
    const a = await registerUser("page-a");
    const b = await registerUser("page-b");
    const db = (env as TestEnv).DB;
    // Sisipkan langsung ke D1 (API dibatasi 120/menit) dengan timestamp
    // berkelompok semilisekon untuk menguji tie-break id.
    const ids: string[] = [];
    const stmts = [];
    for (let i = 0; i < 250; i++) {
      const id = crypto.randomUUID();
      ids.push(id);
      const sender = i % 2 === 0 ? a.user.id : b.user.id;
      const recipient = i % 2 === 0 ? b.user.id : a.user.id;
      stmts.push(
        db
          .prepare(
            `INSERT INTO messages (id, sender_id, recipient_id, envelope, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .bind(id, sender, recipient, `cipher-${i}`, 1_700_000_000_000 + Math.floor(i / 3)),
      );
    }
    await db.batch(stmts);

    // Urutan kanonik (created_at, id) dari server sendiri sebagai acuan:
    // kumpulkan via after-cursor dari awal.
    const viaAfter: any[] = [];
    let after: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const q = after
        ? `/api/messages?with=${b.user.id}&limit=60&after=${encodeURIComponent(after)}`
        : `/api/messages?with=${b.user.id}&limit=60&since=0`;
      const res = await api(q, { token: a.token });
      expect(res.status).toBe(200);
      viaAfter.push(...res.body.messages);
      if (!res.body.page.hasMoreNewer) break;
      after = res.body.page.newerCursor;
      expect(after).toBeTruthy();
    }
    expect(viaAfter).toHaveLength(250);
    expect(new Set(viaAfter.map((m) => m.id)).size).toBe(250);
    expect(new Set(viaAfter.map((m) => m.id))).toEqual(new Set(ids));
    const sorted = [...viaAfter].sort(
      (x, y) => x.createdAt - y.createdAt || x.id.localeCompare(y.id),
    );
    expect(viaAfter.map((m) => m.id)).toEqual(sorted.map((m) => m.id));

    // Tanpa cursor = halaman TERBARU, bukan 200 pertama.
    const latest = await api(`/api/messages?with=${b.user.id}&limit=60`, { token: a.token });
    expect(latest.body.messages.map((m: any) => m.id)).toEqual(
      viaAfter.slice(-60).map((m) => m.id),
    );
    expect(latest.body.page.hasMoreOlder).toBe(true);
    expect(latest.body.page.hasMoreNewer).toBe(false);

    // Jalan mundur dengan before sampai habis = seluruh riwayat.
    const viaBeforePages: any[][] = [latest.body.messages];
    let before: string | null = latest.body.page.olderCursor;
    for (let guard = 0; guard < 10 && before; guard++) {
      const res = await api(
        `/api/messages?with=${b.user.id}&limit=60&before=${encodeURIComponent(before)}`,
        { token: a.token },
      );
      expect(res.status).toBe(200);
      viaBeforePages.unshift(res.body.messages);
      before = res.body.page.hasMoreOlder ? res.body.page.olderCursor : null;
    }
    const viaBefore = viaBeforePages.flat();
    expect(viaBefore.map((m) => m.id)).toEqual(viaAfter.map((m) => m.id));

    // Default limit 200: terbaru 200, sisanya terjangkau via before.
    const def = await api(`/api/messages?with=${b.user.id}`, { token: a.token });
    expect(def.body.messages).toHaveLength(200);
    expect(def.body.messages.at(-1).id).toBe(viaAfter.at(-1).id);
    expect(def.body.page.hasMoreOlder).toBe(true);
    const older = await api(
      `/api/messages?with=${b.user.id}&before=${encodeURIComponent(def.body.page.olderCursor)}`,
      { token: a.token },
    );
    expect(older.body.messages).toHaveLength(50);
    expect(older.body.page.hasMoreOlder).toBe(false);
    expect(older.body.page.hasMoreNewer).toBe(true);

    // Halaman kosong sesudah pesan terakhir / sebelum pesan pertama:
    // hasMore arah berlawanan tetap jujur.
    const tail = await api(
      `/api/messages?with=${b.user.id}&after=${encodeURIComponent(
        `${viaAfter.at(-1).createdAt}:${viaAfter.at(-1).id}`,
      )}`,
      { token: a.token },
    );
    expect(tail.body.messages).toHaveLength(0);
    expect(tail.body.page.hasMoreNewer).toBe(false);
    expect(tail.body.page.hasMoreOlder).toBe(true);
    const head = await api(
      `/api/messages?with=${b.user.id}&before=${encodeURIComponent(
        `${viaAfter[0].createdAt}:${viaAfter[0].id}`,
      )}`,
      { token: a.token },
    );
    expect(head.body.messages).toHaveLength(0);
    expect(head.body.page.hasMoreOlder).toBe(false);
    expect(head.body.page.hasMoreNewer).toBe(true);

    // Validasi pagination.
    for (const q of [
      "limit=0",
      "limit=201",
      "limit=abc",
      "before=ngawur",
      `before=${encodeURIComponent(def.body.page.olderCursor)}&after=${encodeURIComponent(def.body.page.newerCursor)}`,
      "since=-1",
      "since=0&after=1700000000000:123e4567-e89b-12d3-a456-426614174000",
    ]) {
      const res = await api(`/api/messages?with=${b.user.id}&${q}`, { token: a.token });
      expect(res.status, q).toBe(400);
    }
  });
});

describe("delivered vs read", () => {
  it("delivered tidak mengurangi unread; read mengisi keduanya", async () => {
    const a = await registerUser("read-a");
    const b = await registerUser("read-b");
    const m1 = await post("/api/messages", { recipientId: b.user.id, envelope: "c1" }, a.token);
    const m2 = await post("/api/messages", { recipientId: b.user.id, envelope: "c2" }, a.token);

    const unreadOf = async () => {
      const res = await api("/api/conversations", { token: b.token });
      return res.body.conversations.find((x: any) => x.user.id === a.user.id)?.unreadCount;
    };
    expect(await unreadOf()).toBe(2);

    // Ack delivered per id: deliveredAt terisi, readAt tetap null, unread utuh.
    const ackDelivered = await post(
      "/api/messages/ack",
      { ids: [m1.body.id], kind: "delivered" },
      b.token,
    );
    expect(ackDelivered.body).toMatchObject({ kind: "delivered", updated: 1 });
    let list = await api(`/api/messages?with=${b.user.id}`, { token: a.token });
    const seen1 = list.body.messages.find((m: any) => m.id === m1.body.id);
    expect(seen1.deliveredAt).not.toBeNull();
    expect(seen1.readAt).toBeNull();
    expect(await unreadOf()).toBe(2);

    // Ack delivered ulang idempotent.
    const again = await post(
      "/api/messages/ack",
      { ids: [m1.body.id], kind: "delivered" },
      b.token,
    );
    expect(again.body.updated).toBe(0);

    // Mark delivered per peer (inbox tersinkron): m2 ikut delivered, unread utuh.
    const marked = await post("/api/messages/delivered", { peerIds: [a.user.id] }, b.token);
    expect(marked.body.updated).toBe(1);
    expect(await unreadOf()).toBe(2);

    // Pengirim tidak bisa ack pesannya sendiri.
    const selfAck = await post(
      "/api/messages/ack",
      { ids: [m1.body.id, m2.body.id], kind: "read" },
      a.token,
    );
    expect(selfAck.body.updated).toBe(0);
    expect(await unreadOf()).toBe(2);

    // Ack read: readAt terisi, deliveredAt tidak mundur, unread turun.
    const ackRead = await post(
      "/api/messages/ack",
      { ids: [m1.body.id, m2.body.id], kind: "read" },
      b.token,
    );
    expect(ackRead.body).toMatchObject({ kind: "read", updated: 2 });
    list = await api(`/api/messages?with=${b.user.id}`, { token: a.token });
    for (const m of list.body.messages) {
      expect(m.readAt).not.toBeNull();
      expect(m.deliveredAt).not.toBeNull();
      expect(m.deliveredAt).toBeLessThanOrEqual(m.readAt);
    }
    expect(await unreadOf()).toBe(0);

    // Ack tanpa kind (client lama) = read.
    const m3 = await post("/api/messages", { recipientId: b.user.id, envelope: "c3" }, a.token);
    expect(await unreadOf()).toBe(1);
    const legacy = await post("/api/messages/ack", { ids: [m3.body.id] }, b.token);
    expect(legacy.body).toMatchObject({ kind: "read", updated: 1 });
    expect(await unreadOf()).toBe(0);
    list = await api(`/api/messages?with=${b.user.id}`, { token: a.token });
    const seen3 = list.body.messages.find((m: any) => m.id === m3.body.id);
    expect(seen3.readAt).not.toBeNull();
    expect(seen3.deliveredAt).toBe(seen3.readAt);

    const badKind = await post(
      "/api/messages/ack",
      { ids: [m3.body.id], kind: "seen" },
      b.token,
    );
    expect(badKind.status).toBe(400);
    const badPeers = await post("/api/messages/delivered", { peerIds: ["ngawur"] }, b.token);
    expect(badPeers.status).toBe(400);
  });
});

describe("auth + sesi", () => {
  it("sessionExpiresAt, sesi kedaluwarsa ditolak+dibersihkan, error jujur", async () => {
    const a = await registerUser("sess-a");
    const now = Date.now();
    expect(a.body.sessionExpiresAt).toBeGreaterThan(now + 29 * 24 * 3600 * 1000);
    expect(a.body.sessionExpiresAt).toBeLessThan(now + 31 * 24 * 3600 * 1000);

    const login = await post("/api/auth/login", {
      email: a.email,
      password: "password-rahasia-1",
    });
    expect(login.status).toBe(200);
    expect(login.body.sessionExpiresAt).toBeGreaterThan(now);

    // Sesi kedaluwarsa buatan: token mentah diketahui, hash disimpan manual.
    const db = (env as TestEnv).DB;
    const rawToken = "token-kedaluwarsa-untuk-tes-1234567890";
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawToken));
    const tokenHash = btoa(String.fromCharCode(...new Uint8Array(digest)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    await db
      .prepare(
        "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
      )
      .bind(tokenHash, a.user.id, now - 1000, now - 31 * 24 * 3600 * 1000)
      .run();
    const expired = await api("/api/me", { token: rawToken });
    expect(expired.status).toBe(401);
    const row = await db
      .prepare("SELECT token_hash FROM sessions WHERE token_hash = ?")
      .bind(tokenHash)
      .first();
    expect(row).toBeNull();

    // Email tak dikenal vs password salah: status+error sama persis.
    const unknown = await post("/api/auth/login", {
      email: "tidak-ada@example.com",
      password: "password-rahasia-1",
    });
    const wrong = await post("/api/auth/login", {
      email: a.email,
      password: "password-salah-1",
    });
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body.error).toBe("invalid_credentials");
    expect(wrong.body.error).toBe(unknown.body.error);
  });
});
