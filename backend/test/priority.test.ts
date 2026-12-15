// Tes P1/P2: profil/avatar, pengaturan percakapan, subscription push,
// enkripsi Web Push generik, dan event realtime inbox.

import { applyD1Migrations, env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { genericPushPayload, sendWebPush } from "../src/push";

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
): Promise<{ status: number; body: any; headers: Headers }> {
  const { token, ...rest } = init;
  const res = await SELF.fetch(`${BASE}${path}`, {
    ...rest,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(rest.headers ?? {}),
    },
  });
  const body = await res.clone().json().catch(() => null);
  return { status: res.status, body, headers: res.headers };
}

const post = (path: string, data: unknown, token?: string) =>
  api(path, { method: "POST", body: JSON.stringify(data), token });

let seq = 0;
async function registerUser(label: string) {
  seq += 1;
  const email = `${label}-priority-${seq}@example.com`;
  const res = await post("/api/auth/register", {
    email,
    password: "password-rahasia-1",
    displayName: `User ${label}`,
  });
  expect(res.status).toBe(201);
  expect(res.body.user.avatarUpdatedAt).toBeNull();
  return { email, token: res.body.token as string, user: res.body.user };
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const byte of bytes) bin += String.fromCharCode(byte);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
  return Uint8Array.from(bin, (char) => char.charCodeAt(0));
}

async function hkdf(
  salt: Uint8Array,
  ikm: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, [
    "deriveBits",
  ]);
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource },
      key,
      length * 8,
    ),
  );
}

describe("profil + avatar + pengaturan percakapan", () => {
  it("unggah avatar kecil, sajikan publik dengan ETag, hapus lagi", async () => {
    const a = await registerUser("avatar");
    // PNG 1x1 transparan.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const updated = await api("/api/me/profile", {
      method: "PUT",
      token: a.token,
      body: JSON.stringify({
        displayName: "Avatar Baru",
        avatarDataUrl: `data:image/png;base64,${png}`,
      }),
    });
    expect(updated.status).toBe(200);
    expect(updated.body.user.displayName).toBe("Avatar Baru");
    expect(typeof updated.body.user.avatarUpdatedAt).toBe("number");

    const avatarRes = await SELF.fetch(`${BASE}/api/users/${a.user.id}/avatar`);
    expect(avatarRes.status).toBe(200);
    expect(avatarRes.headers.get("Content-Type")).toBe("image/png");
    expect(avatarRes.headers.get("ETag")).toContain("avatar-");
    expect(new Uint8Array(await avatarRes.arrayBuffer()).byteLength).toBeGreaterThan(20);

    const invalid = await api("/api/me/profile", {
      method: "PUT",
      token: a.token,
      body: JSON.stringify({ avatarDataUrl: "data:text/html;base64,PHNjcmlwdD4=" }),
    });
    expect(invalid.status).toBe(400);

    const removed = await api("/api/me/profile", {
      method: "PUT",
      token: a.token,
      body: JSON.stringify({ avatarDataUrl: null }),
    });
    expect(removed.body.user.avatarUpdatedAt).toBeNull();
    expect((await SELF.fetch(`${BASE}/api/users/${a.user.id}/avatar`)).status).toBe(404);
  });

  it("nickname/tema/emoji cepat bersifat personal per pemilik", async () => {
    const a = await registerUser("settinga");
    const b = await registerUser("settingb");
    const saved = await api(`/api/conversation-settings/${b.user.id}`, {
      method: "PUT",
      token: a.token,
      body: JSON.stringify({ nickname: "Sayang", theme: "purple", quickEmoji: "🥰" }),
    });
    expect(saved.status).toBe(200);
    expect(saved.body.setting).toMatchObject({
      peerId: b.user.id,
      nickname: "Sayang",
      theme: "purple",
      quickEmoji: "🥰",
    });

    const listA = await api("/api/conversation-settings", { token: a.token });
    expect(listA.body.settings).toHaveLength(1);
    const listB = await api("/api/conversation-settings", { token: b.token });
    expect(listB.body.settings).toHaveLength(0);

    const badTheme = await api(`/api/conversation-settings/${b.user.id}`, {
      method: "PUT",
      token: a.token,
      body: JSON.stringify({ nickname: null, theme: "rainbow", quickEmoji: "👍" }),
    });
    expect(badTheme.status).toBe(400);
  });
});

describe("Web Push", () => {
  it("config belum terprovisioning jujur; subscription valid bisa simpan/hapus", async () => {
    const a = await registerUser("pushapi");
    const config = await api("/api/push/config", { token: a.token });
    expect(config.body).toEqual({ configured: false, publicKey: null });

    const keys = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const p256dh = b64url(
      new Uint8Array((await crypto.subtle.exportKey("raw", keys.publicKey)) as ArrayBuffer),
    );
    const auth = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const endpoint = "https://push.example.test/subscription/abc";
    const saved = await post(
      "/api/push/subscriptions",
      { endpoint, keys: { p256dh, auth } },
      a.token,
    );
    expect(saved.status).toBe(201);

    const test = await post("/api/push/test", {}, a.token);
    expect(test.status).toBe(503);
    expect(test.body.error).toBe("push_not_configured");

    const removed = await api("/api/push/subscriptions", {
      method: "DELETE",
      token: a.token,
      body: JSON.stringify({ endpoint }),
    });
    expect(removed.body.removed).toBe(true);
  });

  it("payload aes128gcm + VAPID JWT dapat diverifikasi dan didekripsi penerima", async () => {
    const vapid = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const vapidJwk = await crypto.subtle.exportKey("jwk", vapid.privateKey);
    const vapidPublic = b64url(
      new Uint8Array((await crypto.subtle.exportKey("raw", vapid.publicKey)) as ArrayBuffer),
    );
    const vapidPrivate = vapidJwk.d as string;

    const receiver = (await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" },
      true,
      ["deriveBits"],
    )) as CryptoKeyPair;
    const receiverPublic = new Uint8Array(
      (await crypto.subtle.exportKey("raw", receiver.publicKey)) as ArrayBuffer,
    );
    const authSecret = crypto.getRandomValues(new Uint8Array(16));
    const endpoint = "https://push.example.test/subscription/xyz";

    let captured: { url: string; init: RequestInit } | null = null;
    const result = await sendWebPush(
      { endpoint, p256dh: b64url(receiverPublic), auth: b64url(authSecret) },
      genericPushPayload("message"),
      {
        publicKey: vapidPublic,
        privateKey: vapidPrivate,
        subject: "mailto:operator@example.com",
      },
      (async (url: string, init: RequestInit) => {
        captured = { url, init };
        return new Response(null, { status: 201 });
      }) as typeof fetch,
    );
    expect(result).toEqual({ status: 201, ok: true, gone: false });
    expect(captured).not.toBeNull();
    const headers = captured!.init.headers as Record<string, string>;
    expect(headers["Content-Encoding"]).toBe("aes128gcm");
    expect(headers.Topic).toBe("message");

    const authHeader = headers.Authorization;
    const jwt = /vapid t=([^,]+), k=(.+)/.exec(authHeader);
    expect(jwt?.[2]).toBe(vapidPublic);
    const [jwtHeader, jwtClaims, jwtSignature] = jwt![1].split(".");
    expect(JSON.parse(new TextDecoder().decode(fromB64url(jwtHeader)))).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    const claims = JSON.parse(new TextDecoder().decode(fromB64url(jwtClaims)));
    expect(claims.aud).toBe("https://push.example.test");
    expect(claims.sub).toBe("mailto:operator@example.com");
    const signatureOk = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      vapid.publicKey,
      fromB64url(jwtSignature) as BufferSource,
      new TextEncoder().encode(`${jwtHeader}.${jwtClaims}`) as BufferSource,
    );
    expect(signatureOk).toBe(true);

    // Dekripsi independen ala browser penerima (RFC 8291).
    const body = captured!.init.body as Uint8Array;
    const salt = body.slice(0, 16);
    const idLength = body[20];
    const senderPublic = body.slice(21, 21 + idLength);
    const ciphertext = body.slice(21 + idLength);
    const senderKey = await crypto.subtle.importKey(
      "raw",
      senderPublic as BufferSource,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const ecdhSecret = new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "ECDH", public: senderKey } as unknown as SubtleCryptoDeriveKeyAlgorithm,
        receiver.privateKey,
        256,
      ),
    );
    const encoder = new TextEncoder();
    const keyInfo = new Uint8Array([
      ...encoder.encode("WebPush: info\0"),
      ...receiverPublic,
      ...senderPublic,
    ]);
    const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
    const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
    const aesKey = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, [
      "decrypt",
    ]);
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: nonce as BufferSource, tagLength: 128 },
        aesKey,
        ciphertext as BufferSource,
      ),
    );
    expect(plaintext.at(-1)).toBe(0x02);
    const payload = JSON.parse(new TextDecoder().decode(plaintext.slice(0, -1)));
    expect(payload).toEqual({
      kind: "message",
      title: "VuCall",
      body: "Pesan baru",
      url: "./",
    });
    expect(JSON.stringify(payload)).not.toContain("ciphertext-rahasia");
  });
});

describe("realtime inbox", () => {
  it("pesan dan panggilan mendorong event metadata; inbox orang lain ditolak", async () => {
    const a = await registerUser("inboxa");
    const b = await registerUser("inboxb");
    const c = await registerUser("inboxc");

    const forbidden = await SELF.fetch(
      `${BASE}/ws?room=${encodeURIComponent(`inbox:${b.user.id}`)}&token=${c.token}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(forbidden.status).toBe(403);

    const res = await SELF.fetch(
      `${BASE}/ws?room=${encodeURIComponent(`inbox:${b.user.id}`)}&token=${b.token}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(res.status).toBe(101);
    const ws = res.webSocket!;
    ws.accept();
    const events: any[] = [];
    const waiters: Array<{ pred: (m: any) => boolean; resolve: (m: any) => void }> = [];
    ws.addEventListener("message", (event: MessageEvent) => {
      const msg = JSON.parse(event.data as string);
      events.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) waiters.splice(i, 1)[0].resolve(msg);
      }
    });
    const waitFor = (pred: (m: any) => boolean) =>
      events.find(pred) ??
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`timeout; events=${JSON.stringify(events)}`)),
          5000,
        );
        waiters.push({
          pred,
          resolve: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });

    await waitFor((m) => m.kind === "joined");
    const sent = await post(
      "/api/messages",
      { recipientId: b.user.id, envelope: "ciphertext-rahasia" },
      a.token,
    );
    expect(sent.status).toBe(201);
    const messageEvent = await waitFor(
      (m) => m.kind === "inbox-event" && m.event === "message",
    );
    expect(messageEvent.peerId).toBe(a.user.id);
    expect(messageEvent.messageId).toBe(sent.body.id);
    expect(JSON.stringify(messageEvent)).not.toContain("ciphertext-rahasia");

    const call = await post("/api/calls", { calleeId: b.user.id, mode: "video" }, a.token);
    const callEvent = await waitFor((m) => m.kind === "inbox-event" && m.event === "call");
    expect(callEvent.callId).toBe(call.body.call.id);
    expect(callEvent.mode).toBe("video");

    // Inbox receive-only: sinyal client ditolak, bukan di-relay.
    ws.send(JSON.stringify({ kind: "signal", type: "offer", data: {} }));
    const error = await waitFor((m) => m.kind === "error");
    expect(error.error).toBe("inbox_is_receive_only");
    ws.close();
  });
});

describe("lampiran besar terenkripsi R2", () => {
  it("init/unggah ciphertext/unduh hanya pemilik+penerima", async () => {
    const a = await registerUser("attacha");
    const b = await registerUser("attachb");
    const c = await registerUser("attachc");

    const config = await api("/api/attachments/config", { token: a.token });
    expect(config.body.configured).toBe(true);
    expect(config.body.maxBytes).toBeGreaterThan(25 * 1024 * 1024);

    // Ciphertext pura-pura: server tidak boleh peduli isinya.
    const ciphertext = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 42]);
    const init = await post(
      "/api/attachments/init",
      { recipientId: b.user.id, size: ciphertext.byteLength },
      a.token,
    );
    expect(init.status).toBe(201);
    const attachmentId = init.body.attachment.id as string;
    const uploadPath = init.body.attachment.uploadPath as string;
    expect(uploadPath).toBe(`/api/attachments/${attachmentId}/upload`);

    // Penerima belum bisa unduh sebelum unggah; orang ketiga tidak pernah bisa.
    expect((await api(`/api/attachments/${attachmentId}`, { token: b.token })).status).toBe(404);

    const wrongSize = await SELF.fetch(`${BASE}${uploadPath}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${a.token}`, "Content-Type": "application/octet-stream" },
      body: new Uint8Array([1, 2, 3]),
    });
    expect(wrongSize.status).toBe(400);

    const forbiddenUpload = await SELF.fetch(`${BASE}${uploadPath}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${b.token}`, "Content-Type": "application/octet-stream" },
      body: ciphertext,
    });
    expect(forbiddenUpload.status).toBe(403);

    const uploaded = await SELF.fetch(`${BASE}${uploadPath}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${a.token}`, "Content-Type": "application/octet-stream" },
      body: ciphertext,
    });
    expect(uploaded.status).toBe(200);

    const downloaded = await SELF.fetch(`${BASE}/api/attachments/${attachmentId}`, {
      headers: { Authorization: `Bearer ${b.token}` },
    });
    expect(downloaded.status).toBe(200);
    expect(downloaded.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(ciphertext);

    expect((await api(`/api/attachments/${attachmentId}`, { token: c.token })).status).toBe(403);
    expect((await SELF.fetch(`${BASE}/api/attachments/${attachmentId}`)).status).toBe(401);

    const tooLarge = await post(
      "/api/attachments/init",
      { recipientId: b.user.id, size: 26 * 1024 * 1024 },
      a.token,
    );
    expect(tooLarge.status).toBe(413);

    const removed = await api(`/api/attachments/${attachmentId}`, {
      method: "DELETE",
      token: a.token,
    });
    expect(removed.body.removed).toBe(true);
    expect((await api(`/api/attachments/${attachmentId}`, { token: b.token })).status).toBe(404);
  });
});
