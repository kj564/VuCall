// Tes integrasi lokal (workerd via @cloudflare/vitest-pool-workers):
// D1 + Durable Object sungguhan di Miniflare, tanpa deploy / biaya.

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
  return { email, token: res.body.token as string, user: res.body.user };
}

/** Kumpulkan pesan WS dan sediakan penunggu predikat. */
class WsClient {
  messages: any[] = [];
  private waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];

  constructor(private ws: WebSocket) {
    ws.accept();
    ws.addEventListener("message", (event: MessageEvent) => {
      const msg = JSON.parse(event.data as string);
      this.messages.push(msg);
      this.waiters = this.waiters.filter((w) => {
        if (w.pred(msg)) {
          w.resolve(msg);
          return false;
        }
        return true;
      });
    });
  }

  send(payload: unknown) {
    this.ws.send(JSON.stringify(payload));
  }

  waitFor(pred: (m: any) => boolean, timeoutMs = 5000): Promise<any> {
    const found = this.messages.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timeout menunggu pesan WS; diterima: ${JSON.stringify(this.messages)}`)),
        timeoutMs,
      );
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* abaikan */
    }
  }
}

async function connectWs(room: string, token: string): Promise<{ status: number; client?: WsClient }> {
  const res = await SELF.fetch(`${BASE}/ws?room=${room}&token=${encodeURIComponent(token)}`, {
    headers: { Upgrade: "websocket" },
  });
  if (!res.webSocket) return { status: res.status };
  return { status: res.status, client: new WsClient(res.webSocket) };
}

describe("auth", () => {
  it("register -> login -> me -> logout", async () => {
    const { email, token, user } = await registerUser("alice");
    expect(user.email).toBe(email);
    expect(user.identityPublicKey).toBeNull();
    expect(typeof user.lastSeenAt).toBe("number");

    const me = await api("/api/me", { token });
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(user.id);

    const login = await post("/api/auth/login", { email, password: "password-rahasia-1" });
    expect(login.status).toBe(200);
    expect(login.body.user.id).toBe(user.id);
    expect(login.body.user.lastSeenAt).toBeGreaterThanOrEqual(user.lastSeenAt);
    expect(login.body.token).not.toBe(token);

    const wrong = await post("/api/auth/login", { email, password: "password-salah-1" });
    expect(wrong.status).toBe(401);

    const dup = await post("/api/auth/register", {
      email,
      password: "password-rahasia-1",
      displayName: "Duplikat",
    });
    expect(dup.status).toBe(409);

    const noAuth = await api("/api/me");
    expect(noAuth.status).toBe(401);

    const logout = await post("/api/auth/logout", {}, token);
    expect(logout.status).toBe(200);
    const meAfter = await api("/api/me", { token });
    expect(meAfter.status).toBe(401);
  });

  it("validasi input register", async () => {
    const bad = await post("/api/auth/register", {
      email: "bukan-email",
      password: "pendek",
      displayName: "",
    });
    expect(bad.status).toBe(400);
  });
});

describe("identity key, search, kontak", () => {
  it("unggah kunci publik, cari user, tambah/hapus kontak", async () => {
    const a = await registerUser("budi");
    const b = await registerUser("citra");

    const pubkey = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
    const put = await api("/api/me/identity-key", {
      method: "PUT",
      body: JSON.stringify({ publicKey: pubkey }),
      token: b.token,
    });
    expect(put.status).toBe(200);
    expect(put.body.identityPublicKey).toBe(pubkey);

    const badKey = await api("/api/me/identity-key", {
      method: "PUT",
      body: JSON.stringify({ publicKey: btoa("terlalu-pendek") }),
      token: b.token,
    });
    expect(badKey.status).toBe(400);

    const search = await api(`/api/users/search?q=${encodeURIComponent(b.email.slice(0, 6))}`, {
      token: a.token,
    });
    expect(search.status).toBe(200);
    const found = search.body.users.find((u: any) => u.id === b.user.id);
    expect(found).toBeTruthy();
    expect(found.identityPublicKey).toBe(pubkey);
    expect(found.password_hash).toBeUndefined();
    expect(found.passwordHash).toBeUndefined();

    const add = await post("/api/contacts", { contactId: b.user.id }, a.token);
    expect(add.status).toBe(201);
    expect(typeof add.body.contact.lastSeenAt).toBe("number");
    const list = await api("/api/contacts", { token: a.token });
    expect(list.body.contacts).toHaveLength(1);
    expect(list.body.contacts[0].identityPublicKey).toBe(pubkey);

    // Timbal balik: b juga melihat a sebagai kontak; add ulang idempotent.
    const listB = await api("/api/contacts", { token: b.token });
    expect(listB.body.contacts.map((c: any) => c.id)).toEqual([a.user.id]);
    const addAgain = await post("/api/contacts", { contactId: b.user.id }, a.token);
    expect(addAgain.status).toBe(201);
    expect((await api("/api/contacts", { token: a.token })).body.contacts).toHaveLength(1);

    // Delete hanya sisi pemanggil; sisi b tetap ada.
    const del = await api(`/api/contacts/${b.user.id}`, { method: "DELETE", token: a.token });
    expect(del.body.removed).toBe(true);
    const list2 = await api("/api/contacts", { token: a.token });
    expect(list2.body.contacts).toHaveLength(0);
    const listB2 = await api("/api/contacts", { token: b.token });
    expect(listB2.body.contacts.map((c: any) => c.id)).toEqual([a.user.id]);
  });
});

describe("pesan ciphertext tersimpan", () => {
  it("simpan + ambil dua arah + ack delivered", async () => {
    const a = await registerUser("dodi");
    const b = await registerUser("ema");
    const envelope = JSON.stringify({ v: 1, ct: "Y2lwaGVydGV4dA==", nonce: "bm9uY2U=" });

    const sent = await post("/api/messages", { recipientId: b.user.id, envelope }, a.token);
    expect(sent.status).toBe(201);
    // Kompat top-level + message lengkap.
    expect(sent.body.id).toBe(sent.body.message.id);
    expect(sent.body.createdAt).toBe(sent.body.message.createdAt);
    expect(sent.body.message).toMatchObject({
      senderId: a.user.id,
      recipientId: b.user.id,
      envelope,
      deliveredAt: null,
    });

    const inbox = await api(`/api/messages?with=${a.user.id}`, { token: b.token });
    expect(inbox.status).toBe(200);
    expect(inbox.body.messages).toHaveLength(1);
    expect(inbox.body.messages[0].envelope).toBe(envelope);
    expect(inbox.body.messages[0].senderId).toBe(a.user.id);
    expect(inbox.body.messages[0].deliveredAt).toBeNull();

    const ack = await post("/api/messages/ack", { ids: [sent.body.id] }, b.token);
    expect(ack.body.updated).toBe(1);

    const after = await api(`/api/messages?with=${b.user.id}`, { token: a.token });
    expect(after.body.messages[0].deliveredAt).not.toBeNull();

    const tooBig = await post(
      "/api/messages",
      { recipientId: b.user.id, envelope: "x".repeat(64 * 1024 + 1) },
      a.token,
    );
    expect(tooBig.status).toBe(413);
  });
});

describe("signaling WebSocket", () => {
  it("dua client relay offer/chat, peer ketiga room-full, token salah ditolak", async () => {
    const a = await registerUser("fajar");
    const b = await registerUser("gita");
    const c = await registerUser("hadi");
    const room = `room-test-${Date.now()}`;

    const badToken = await connectWs(room, "token-ngawur");
    expect(badToken.status).toBe(401);
    expect(badToken.client).toBeUndefined();

    const connA = await connectWs(room, a.token);
    expect(connA.status).toBe(101);
    const joinedA = await connA.client!.waitFor((m) => m.kind === "joined");
    expect(joinedA.youAreCaller).toBe(true);
    expect(joinedA.peers).toEqual([]);

    const connB = await connectWs(room, b.token);
    const joinedB = await connB.client!.waitFor((m) => m.kind === "joined");
    expect(joinedB.youAreCaller).toBe(false);
    expect(joinedB.peers).toEqual([a.user.id]);
    const peerJoined = await connA.client!.waitFor((m) => m.kind === "peer-joined");
    expect(peerJoined.from).toBe(b.user.id);

    // Relay offer A -> B
    connA.client!.send({ kind: "signal", type: "offer", data: { sdp: "fake-offer-sdp" } });
    const offer = await connB.client!.waitFor((m) => m.kind === "signal" && m.type === "offer");
    expect(offer.from).toBe(a.user.id);
    expect(offer.data.sdp).toBe("fake-offer-sdp");

    // Relay chat ciphertext B -> A
    connB.client!.send({ kind: "chat", envelope: "ciphertext-envelope" });
    const chat = await connA.client!.waitFor((m) => m.kind === "chat");
    expect(chat.envelope).toBe("ciphertext-envelope");
    expect(chat.from).toBe(b.user.id);

    // Ping/pong + tipe tak dikenal ditolak (error, tidak di-relay)
    connA.client!.send({ kind: "ping" });
    await connA.client!.waitFor((m) => m.kind === "pong");
    connA.client!.send({ kind: "signal", type: "teleport", data: {} });
    const err = await connA.client!.waitFor((m) => m.kind === "error");
    expect(err.error).toBe("unknown_signal_type");

    // Peer ketiga ditolak room-full
    const connC = await connectWs(room, c.token);
    const full = await connC.client!.waitFor((m) => m.kind === "room-full");
    expect(full.kind).toBe("room-full");

    // B keluar -> A menerima peer-left
    connB.client!.close();
    const left = await connA.client!.waitFor((m) => m.kind === "peer-left");
    expect(left.from).toBe(b.user.id);

    connA.client!.close();
    connC.client!.close();
  });

  it("reconnect user sama menggantikan koneksi lama, peran caller dipertahankan", async () => {
    const a = await registerUser("intan");
    const b = await registerUser("joko");
    const room = `room-reconnect-${Date.now()}`;

    const connA = await connectWs(room, a.token);
    await connA.client!.waitFor((m) => m.kind === "joined");
    const connB = await connectWs(room, b.token);
    await connB.client!.waitFor((m) => m.kind === "joined");

    // A reconnect (mis. jaringan putus): koneksi baru menggantikan lama.
    const connA2 = await connectWs(room, a.token);
    const rejoined = await connA2.client!.waitFor((m) => m.kind === "joined");
    expect(rejoined.youAreCaller).toBe(true);
    expect(rejoined.peers).toEqual([b.user.id]);

    // Relay tetap jalan lewat koneksi baru.
    connA2.client!.send({ kind: "signal", type: "ice", data: { candidate: "x" } });
    const ice = await connB.client!.waitFor((m) => m.kind === "signal" && m.type === "ice");
    expect(ice.from).toBe(a.user.id);

    connA.client!.close();
    connA2.client!.close();
    connB.client!.close();
  });
});

describe("presence + lastSeenAt", () => {
  it("POST /api/presence memperbarui lastSeenAt dan terlihat di search/me", async () => {
    const a = await registerUser("laras");
    const b = await registerUser("made");

    const noAuth = await post("/api/presence", {});
    expect(noAuth.status).toBe(401);

    const before = Date.now();
    const res = await post("/api/presence", {}, a.token);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.lastSeenAt).toBeGreaterThanOrEqual(before);

    const me = await api("/api/me", { token: a.token });
    expect(me.body.user.lastSeenAt).toBe(res.body.lastSeenAt);

    const search = await api(`/api/users/search?q=${encodeURIComponent(a.email.slice(0, 6))}`, {
      token: b.token,
    });
    const found = search.body.users.find((u: any) => u.id === a.user.id);
    expect(found.lastSeenAt).toBe(res.body.lastSeenAt);
  });
});

describe("conversations", () => {
  it("gabungan kontak + lawan pesan, preview, unread, urutan lastMessageAt", async () => {
    const a = await registerUser("nina");
    const b = await registerUser("oman");
    const c = await registerUser("putri");
    const d = await registerUser("qori");

    // b dan d kontak (belum ada pesan); c BUKAN kontak a.
    await post("/api/contacts", { contactId: b.user.id }, a.token);
    await post("/api/contacts", { contactId: d.user.id }, a.token);

    const cipher = (n: number) => JSON.stringify({ v: 1, ct: `cipher-${n}` });
    const m1 = await post("/api/messages", { recipientId: a.user.id, envelope: cipher(1) }, c.token);
    const m2 = await post("/api/messages", { recipientId: a.user.id, envelope: cipher(2) }, c.token);
    const m3 = await post("/api/messages", { recipientId: b.user.id, envelope: cipher(3) }, a.token);
    expect(m1.status).toBe(201);

    // Paksa urutan waktu deterministik (pesan nyata bisa semilisekon).
    const db = (env as TestEnv).DB;
    await db.prepare("UPDATE messages SET created_at = 1000 WHERE id = ?").bind(m1.body.id).run();
    await db.prepare("UPDATE messages SET created_at = 2000 WHERE id = ?").bind(m2.body.id).run();
    await db.prepare("UPDATE messages SET created_at = 3000 WHERE id = ?").bind(m3.body.id).run();

    const res = await api("/api/conversations", { token: a.token });
    expect(res.status).toBe(200);
    const convs = res.body.conversations;
    // b (pesan terakhir 3000), c (2000, bukan kontak tapi muncul), d (tanpa pesan).
    expect(convs.map((x: any) => x.user.id)).toEqual([b.user.id, c.user.id, d.user.id]);

    expect(convs[0].latestMessage.envelope).toBe(cipher(3));
    expect(convs[0].latestMessage.senderId).toBe(a.user.id);
    expect(convs[0].unreadCount).toBe(0);
    expect(convs[0].lastMessageAt).toBe(3000);
    expect(typeof convs[0].user.lastSeenAt).toBe("number");

    expect(convs[1].latestMessage.id).toBe(m2.body.id);
    expect(convs[1].latestMessage.envelope).toBe(cipher(2));
    expect(convs[1].unreadCount).toBe(2);
    expect(convs[1].lastMessageAt).toBe(2000);

    expect(convs[2].latestMessage).toBeNull();
    expect(convs[2].unreadCount).toBe(0);
    expect(convs[2].lastMessageAt).toBeNull();

    // Ack satu pesan c -> unread turun.
    await post("/api/messages/ack", { ids: [m1.body.id] }, a.token);
    const res2 = await api("/api/conversations", { token: a.token });
    const convC = res2.body.conversations.find((x: any) => x.user.id === c.user.id);
    expect(convC.unreadCount).toBe(1);

    // Dari sisi c: a muncul walau c tidak pernah menambah kontak,
    // dan pesan keluar tidak dihitung unread.
    const resC = await api("/api/conversations", { token: c.token });
    const convA = resC.body.conversations.find((x: any) => x.user.id === a.user.id);
    expect(convA).toBeTruthy();
    expect(convA.unreadCount).toBe(0);
    expect(convA.latestMessage.id).toBe(m2.body.id);

    const noAuth = await api("/api/conversations");
    expect(noAuth.status).toBe(401);
  });
});

describe("calls", () => {
  it("lifecycle ringing->answered->ended + otorisasi + riwayat dua arah", async () => {
    const a = await registerUser("rudi");
    const b = await registerUser("sari");
    const c = await registerUser("tito");

    expect((await post("/api/calls", { calleeId: b.user.id, mode: "video" })).status).toBe(401);
    expect(
      (await post("/api/calls", { calleeId: a.user.id, mode: "video" }, a.token)).status,
    ).toBe(400);
    expect(
      (await post("/api/calls", { calleeId: b.user.id, mode: "hologram" }, a.token)).status,
    ).toBe(400);
    expect(
      (
        await post(
          "/api/calls",
          { calleeId: "00000000-0000-4000-8000-000000000000", mode: "audio" },
          a.token,
        )
      ).status,
    ).toBe(404);

    const created = await post("/api/calls", { calleeId: b.user.id, mode: "video" }, a.token);
    expect(created.status).toBe(201);
    const call = created.body.call;
    expect(call).toMatchObject({
      callerId: a.user.id,
      calleeId: b.user.id,
      mode: "video",
      status: "ringing",
      answeredAt: null,
      endedAt: null,
      direction: "outgoing",
    });
    expect(call.peer.id).toBe(b.user.id);
    expect(typeof call.createdAt).toBe("number");

    const patch = (id: string, status: string, token: string) =>
      api(`/api/calls/${id}`, { method: "PATCH", body: JSON.stringify({ status }), token });

    // Caller tidak boleh menjawab panggilannya sendiri; pihak ketiga ditolak.
    expect((await patch(call.id, "answered", a.token)).status).toBe(403);
    expect((await patch(call.id, "ended", c.token)).status).toBe(403);
    expect((await patch(call.id, "teleport", b.token)).status).toBe(400);

    const answered = await patch(call.id, "answered", b.token);
    expect(answered.status).toBe(200);
    expect(answered.body.call.status).toBe("answered");
    expect(answered.body.call.direction).toBe("incoming");
    expect(answered.body.call.peer.id).toBe(a.user.id);
    expect(typeof answered.body.call.answeredAt).toBe("number");
    expect(answered.body.call.endedAt).toBeNull();

    // Dari answered tidak bisa declined/missed.
    expect((await patch(call.id, "declined", b.token)).status).toBe(409);
    expect((await patch(call.id, "missed", b.token)).status).toBe(409);

    const ended = await patch(call.id, "ended", a.token);
    expect(ended.status).toBe(200);
    expect(typeof ended.body.call.endedAt).toBe("number");
    expect(ended.body.call.answeredAt).toBe(answered.body.call.answeredAt);

    // Idempotent untuk pihak berhak; terminal tidak bisa hidup lagi.
    expect((await patch(call.id, "ended", b.token)).status).toBe(200);
    expect((await patch(call.id, "answered", b.token)).status).toBe(409);
    expect((await patch(call.id, "ringing", b.token)).status).toBe(409);

    // Declined + missed dari ringing oleh callee.
    const c2 = await post("/api/calls", { calleeId: b.user.id, mode: "audio" }, a.token);
    const declined = await patch(c2.body.call.id, "declined", b.token);
    expect(declined.body.call.status).toBe("declined");
    expect(typeof declined.body.call.endedAt).toBe("number");
    expect(declined.body.call.answeredAt).toBeNull();
    // Caller tidak berhak declined, bahkan saat sudah declined.
    expect((await patch(c2.body.call.id, "declined", a.token)).status).toBe(403);

    const c3 = await post("/api/calls", { calleeId: a.user.id, mode: "audio" }, b.token);
    const missed = await patch(c3.body.call.id, "missed", a.token);
    expect(missed.body.call.status).toBe("missed");
    expect(typeof missed.body.call.endedAt).toBe("number");

    // Caller membatalkan saat ringing = ended.
    const c4 = await post("/api/calls", { calleeId: b.user.id, mode: "video" }, a.token);
    const cancelled = await patch(c4.body.call.id, "ended", a.token);
    expect(cancelled.body.call.status).toBe("ended");
    expect(cancelled.body.call.answeredAt).toBeNull();

    // Riwayat dua arah dengan peer + direction, terbaru dulu.
    const histA = await api("/api/calls", { token: a.token });
    expect(histA.status).toBe(200);
    expect(histA.body.calls).toHaveLength(4);
    expect(histA.body.calls[0].id).toBe(c4.body.call.id);
    const incoming = histA.body.calls.find((x: any) => x.id === c3.body.call.id);
    expect(incoming.direction).toBe("incoming");
    expect(incoming.peer.id).toBe(b.user.id);
    expect(typeof incoming.peer.lastSeenAt).toBe("number");

    const histB = await api("/api/calls", { token: b.token });
    expect(histB.body.calls).toHaveLength(4);
    expect(histB.body.calls.find((x: any) => x.id === c3.body.call.id).direction).toBe(
      "outgoing",
    );

    const histC = await api("/api/calls", { token: c.token });
    expect(histC.body.calls).toHaveLength(0);
  });

  it("CORS preflight mengizinkan PATCH", async () => {
    const res = await SELF.fetch(`${BASE}/api/calls`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://kj564.github.io",
        "Access-Control-Request-Method": "PATCH",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("PATCH");
  });
});

describe("typing di chat:pair room", () => {
  it("hanya dua user bernama, relay boolean, terisolasi dari room call", async () => {
    const a = await registerUser("umar");
    const b = await registerUser("vina");
    const c = await registerUser("wawan");
    const [first, second] = [a.user.id, b.user.id].sort();
    const room = `chat:pair:${first}:${second}`;

    // Pihak ketiga tidak bisa masuk walau tahu room id.
    const connC = await connectWs(room, c.token);
    expect(connC.status).toBe(403);
    expect(connC.client).toBeUndefined();

    // Bentuk tidak kanonik ditolak: urutan terbalik + chat: generik.
    const reversed = await connectWs(`chat:pair:${second}:${first}`, a.token);
    expect(reversed.status).toBe(400);
    const generic = await connectWs("chat:acak", a.token);
    expect(generic.status).toBe(400);

    const connA = await connectWs(room, a.token);
    expect(connA.status).toBe(101);
    await connA.client!.waitFor((m) => m.kind === "joined");
    const connB = await connectWs(room, b.token);
    await connB.client!.waitFor((m) => m.kind === "joined");

    // Boolean langsung dan objek kecil sama-sama di-relay sebagai boolean.
    connA.client!.send({ kind: "signal", type: "typing", data: true });
    const t1 = await connB.client!.waitFor((m) => m.kind === "signal" && m.type === "typing");
    expect(t1.data).toBe(true);
    expect(t1.from).toBe(a.user.id);

    connA.client!.send({ kind: "signal", type: "typing", data: { isTyping: false } });
    const t2 = await connB.client!.waitFor(
      (m) => m.kind === "signal" && m.type === "typing" && m.data === false,
    );
    expect(t2.from).toBe(a.user.id);

    // Data typing tidak valid ditolak, tidak di-relay.
    connA.client!.send({ kind: "signal", type: "typing", data: "yes" });
    const err1 = await connA.client!.waitFor(
      (m) => m.kind === "error" && m.error === "invalid_typing_data",
    );
    expect(err1.error).toBe("invalid_typing_data");

    // Sinyal panggilan tidak boleh lewat room chat.
    connA.client!.send({ kind: "signal", type: "offer", data: { sdp: "x" } });
    const err2 = await connA.client!.waitFor(
      (m) => m.kind === "error" && m.error === "signal_not_allowed_in_chat_room",
    );
    expect(err2.error).toBe("signal_not_allowed_in_chat_room");

    connA.client!.close();
    connB.client!.close();

    // Typing tidak boleh lewat room call pair:.
    const [pf, ps] = [a.user.id, b.user.id].sort();
    const callRoom = `pair:${pf}:${ps}`;
    const callA = await connectWs(callRoom, a.token);
    await callA.client!.waitFor((m) => m.kind === "joined");
    const callB = await connectWs(callRoom, b.token);
    await callB.client!.waitFor((m) => m.kind === "joined");
    callA.client!.send({ kind: "signal", type: "typing", data: true });
    const err3 = await callA.client!.waitFor(
      (m) => m.kind === "error" && m.error === "typing_not_allowed_in_room",
    );
    expect(err3.error).toBe("typing_not_allowed_in_room");
    // Offer tetap jalan di room call.
    callA.client!.send({ kind: "signal", type: "offer", data: { sdp: "fake" } });
    const offer = await callB.client!.waitFor((m) => m.kind === "signal" && m.type === "offer");
    expect(offer.from).toBe(a.user.id);

    callA.client!.close();
    callB.client!.close();
  });
});
