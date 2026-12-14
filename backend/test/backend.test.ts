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

    const me = await api("/api/me", { token });
    expect(me.status).toBe(200);
    expect(me.body.user.id).toBe(user.id);

    const login = await post("/api/auth/login", { email, password: "password-rahasia-1" });
    expect(login.status).toBe(200);
    expect(login.body.user.id).toBe(user.id);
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
    const list = await api("/api/contacts", { token: a.token });
    expect(list.body.contacts).toHaveLength(1);
    expect(list.body.contacts[0].identityPublicKey).toBe(pubkey);

    const del = await api(`/api/contacts/${b.user.id}`, { method: "DELETE", token: a.token });
    expect(del.body.removed).toBe(true);
    const list2 = await api("/api/contacts", { token: a.token });
    expect(list2.body.contacts).toHaveLength(0);
  });
});

describe("pesan ciphertext tersimpan", () => {
  it("simpan + ambil dua arah + ack delivered", async () => {
    const a = await registerUser("dodi");
    const b = await registerUser("ema");
    const envelope = JSON.stringify({ v: 1, ct: "Y2lwaGVydGV4dA==", nonce: "bm9uY2U=" });

    const sent = await post("/api/messages", { recipientId: b.user.id, envelope }, a.token);
    expect(sent.status).toBe(201);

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
