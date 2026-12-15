// Durable Object signaling 1:1.
//
// Satu instance DO per room (idFromName(room)). Maks 2 peer = 2 user
// berbeda; reconnect user yang sama menggantikan koneksi lamanya.
// Media WebRTC mengalir P2P antar-browser — DO ini hanya me-relay pesan
// signaling kecil + envelope chat terenkripsi, tidak pernah media.
//
// Hibernation API (ctx.acceptWebSocket + handler webSocketMessage/Close):
// saat tidak ada pesan, DO bisa hibernate sehingga koneksi WS idle tidak
// menghabiskan durasi berbayar. State per-socket disimpan lewat
// serializeAttachment karena variabel instance hilang saat hibernasi.

import type { Env } from "./types";

export const MAX_FRAME_BYTES = 256 * 1024; // SDP bisa besar
export const MAX_ENVELOPE_BYTES = 64 * 1024;

const SIGNAL_TYPES = new Set([
  "offer",
  "answer",
  "ice",
  "renegotiate-request",
  "reaction",
  "typing",
]);

/**
 * Room chat khusus `chat:pair:<idA>:<idB>` (divalidasi Worker: hanya dua
 * user bernama, UUID terurut). Typing HANYA boleh di room ini, dan sinyal
 * panggilan (offer/answer/ice/...) TIDAK boleh di room ini — isolasi dua
 * arah agar indikator mengetik tidak pernah mengganggu signaling call di
 * room `pair:` dan sebaliknya.
 */
function isChatRoom(room: string): boolean {
  return room.startsWith("chat:pair:");
}

/**
 * Room inbox personal `inbox:<userId>` (divalidasi Worker: hanya pemilik).
 * Berbeda dari room call/chat: satu user boleh punya banyak socket
 * (tab/perangkat), tidak ada peer, dan client tidak boleh mengirim sinyal
 * apa pun selain ping. Server mendorong event generik realtime
 * (pesan/panggilan/status berubah) lewat fetch internal Worker -> DO.
 */
function isInboxRoom(room: string): boolean {
  return room.startsWith("inbox:");
}

/**
 * Normalisasi data typing menjadi boolean. Client boleh mengirim boolean
 * langsung atau objek kecil {isTyping: boolean} / {typing: boolean};
 * yang di-relay selalu boolean agar bentuknya pasti untuk penerima.
 * Return null bila tidak valid.
 */
function normalizeTypingData(data: unknown): boolean | null {
  if (typeof data === "boolean") return data;
  if (typeof data === "object" && data !== null && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    if (typeof obj.isTyping === "boolean") return obj.isTyping;
    if (typeof obj.typing === "boolean") return obj.typing;
  }
  return null;
}

interface Attachment {
  userId: string;
  room: string;
  caller: boolean;
  /** Socket yang ditolak (room penuh) — bukan peer, abaikan di semua logika. */
  rejected?: boolean;
}

const encoder = new TextEncoder();

function send(ws: WebSocket, payload: unknown): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // Socket sudah tertutup; webSocketClose akan membersihkan sisanya.
  }
}

export class SignalingRoom {
  constructor(
    private ctx: DurableObjectState,
    private env: Env,
  ) {}

  private attachment(ws: WebSocket): Attachment | null {
    try {
      return (ws.deserializeAttachment() as Attachment | null) ?? null;
    } catch {
      return null;
    }
  }

  /** Socket peer aktif (bukan yang ditolak), opsional kecuali satu socket. */
  private peers(except?: WebSocket): { ws: WebSocket; att: Attachment }[] {
    const out: { ws: WebSocket; att: Attachment }[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except) continue;
      const att = this.attachment(ws);
      if (att && !att.rejected) out.push({ ws, att });
    }
    return out;
  }

  async fetch(request: Request): Promise<Response> {
    // Notifikasi internal Worker -> DO. Header ini hanya bisa dipasang
    // Worker pemilik binding (client tidak bisa menjangkau DO langsung),
    // sama seperti x-vucall-user-id di bawah.
    if (request.method === "POST" && request.headers.get("x-vucall-internal-notify") === "1") {
      let event: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("bad");
        event = parsed as Record<string, unknown>;
      } catch {
        return new Response(JSON.stringify({ error: "invalid_json" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      // Hanya field metadata yang dikenal yang diteruskan. Envelope/plaintext
      // tidak pernah masuk jalur ini; client mengambil pesan via API E2EE.
      const payload = {
        kind: "inbox-event",
        event: typeof event.event === "string" ? event.event : "changed",
        peerId: typeof event.peerId === "string" ? event.peerId : null,
        messageId: typeof event.messageId === "string" ? event.messageId : null,
        callId: typeof event.callId === "string" ? event.callId : null,
        mode: event.mode === "audio" || event.mode === "video" ? event.mode : null,
        status: typeof event.status === "string" ? event.status : null,
      };
      let delivered = 0;
      for (const peer of this.peers()) {
        if (!isInboxRoom(peer.att.room)) continue;
        send(peer.ws, payload);
        delivered += 1;
      }
      return new Response(JSON.stringify({ ok: true, delivered }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(JSON.stringify({ error: "expected_websocket" }), {
        status: 426,
        headers: { "Content-Type": "application/json" },
      });
    }
    // Header ini dipasang Worker setelah token sesi terverifikasi ke D1.
    // DO hanya bisa dijangkau lewat binding Worker, jadi header internal
    // ini tidak bisa dipalsukan client.
    const userId = request.headers.get("x-vucall-user-id");
    const room = request.headers.get("x-vucall-room");
    if (!userId || !room) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    const existing = this.peers();
    const sameUser = existing.filter((p) => p.att.userId === userId);
    const others = existing.filter((p) => p.att.userId !== userId);

    if (isInboxRoom(room)) {
      // Inbox personal: banyak socket pemilik yang sama boleh hidup
      // bersamaan; tidak ada caller/peer dan tidak ada penggantian.
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ userId, room, caller: false } satisfies Attachment);
      send(server, { kind: "joined", room, you: userId, youAreCaller: false, peers: [] });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (sameUser.length === 0 && others.length >= 2) {
      // Room penuh: terima sebentar agar client menerima {kind:'room-full'}
      // yang bisa dibaca, lalu tutup. Ditandai rejected agar tidak dihitung
      // sebagai peer dan tidak memicu peer-left.
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ userId, room, caller: false, rejected: true } satisfies Attachment);
      send(server, { kind: "room-full", room });
      server.close(1008, "room-full");
      return new Response(null, { status: 101, webSocket: client });
    }

    // youAreCaller = peer pertama. Reconnect mewarisi peran koneksi lama;
    // pendatang pertama di room kosong adalah caller.
    const caller =
      sameUser.length > 0 ? sameUser.some((p) => p.att.caller) : others.length === 0;

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ userId, room, caller } satisfies Attachment);

    // Reconnect user sama menggantikan koneksi lama.
    for (const old of sameUser) {
      try {
        old.ws.close(1000, "replaced");
      } catch {
        /* sudah tertutup */
      }
    }

    send(server, {
      kind: "joined",
      room,
      you: userId,
      youAreCaller: caller,
      peers: others.map((p) => p.att.userId),
    });
    for (const other of others) {
      send(other.ws, { kind: "peer-joined", room, from: userId });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = this.attachment(ws);
    if (!att || att.rejected) return;

    if (typeof message !== "string") {
      send(ws, { kind: "error", error: "binary_not_supported" });
      return;
    }
    if (encoder.encode(message).byteLength > MAX_FRAME_BYTES) {
      send(ws, { kind: "error", error: "frame_too_large" });
      ws.close(1009, "frame-too-large");
      return;
    }

    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(message);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("not an object");
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      send(ws, { kind: "error", error: "invalid_json" });
      return;
    }

    if (isInboxRoom(att.room) && msg.kind !== "ping") {
      send(ws, { kind: "error", error: "inbox_is_receive_only" });
      return;
    }

    switch (msg.kind) {
      case "ping":
        send(ws, { kind: "pong" });
        return;

      case "signal": {
        if (typeof msg.type !== "string" || !SIGNAL_TYPES.has(msg.type)) {
          send(ws, { kind: "error", error: "unknown_signal_type" });
          return;
        }
        if (!("data" in msg)) {
          send(ws, { kind: "error", error: "missing_data" });
          return;
        }
        let data: unknown = msg.data;
        if (msg.type === "typing") {
          if (!isChatRoom(att.room)) {
            send(ws, { kind: "error", error: "typing_not_allowed_in_room" });
            return;
          }
          const typing = normalizeTypingData(msg.data);
          if (typing === null) {
            send(ws, { kind: "error", error: "invalid_typing_data" });
            return;
          }
          data = typing;
        } else if (isChatRoom(att.room)) {
          send(ws, { kind: "error", error: "signal_not_allowed_in_chat_room" });
          return;
        }
        for (const peer of this.peers(ws)) {
          if (peer.att.userId === att.userId) continue;
          send(peer.ws, {
            kind: "signal",
            type: msg.type,
            data,
            from: att.userId,
          });
        }
        return;
      }

      case "chat": {
        if (typeof msg.envelope !== "string" || msg.envelope.length === 0) {
          send(ws, { kind: "error", error: "invalid_envelope" });
          return;
        }
        if (encoder.encode(msg.envelope).byteLength > MAX_ENVELOPE_BYTES) {
          send(ws, { kind: "error", error: "envelope_too_large" });
          return;
        }
        for (const peer of this.peers(ws)) {
          if (peer.att.userId === att.userId) continue;
          send(peer.ws, { kind: "chat", envelope: msg.envelope, from: att.userId });
        }
        return;
      }

      default:
        send(ws, { kind: "error", error: "unknown_kind" });
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = this.attachment(ws);
    if (!att || att.rejected || isInboxRoom(att.room)) return;

    const remaining = this.peers(ws);
    // Bila user yang sama masih punya koneksi pengganti, ini bukan "pergi".
    if (remaining.some((p) => p.att.userId === att.userId)) return;

    for (const peer of remaining) {
      // Jaga invariant tepat satu caller: bila caller pergi, peer yang
      // tersisa naik jadi caller agar pendatang berikutnya bukan caller
      // juga (menghindari dua-duanya menunggu / glare tanpa penengah).
      if (att.caller && !peer.att.caller) {
        peer.ws.serializeAttachment({ ...peer.att, caller: true });
      }
      send(peer.ws, { kind: "peer-left", room: att.room, from: att.userId });
    }
  }

  async webSocketError(_ws: WebSocket, _error: unknown): Promise<void> {
    // webSocketClose menyusul setelah error; pembersihan di sana.
  }
}
