'use client'

import { apiConfigured, signalingWsUrl } from './api'
import { useAuthStore } from './auth'

/**
 * Signaling over the VuCall Cloudflare Worker (Durable Object room,
 * max 2 peers). Replaces the old public-MQTT fallback: the socket is
 * authenticated with the account session token, `pair:` rooms only admit
 * the two named users, and chat payloads relayed here are E2EE ciphertext
 * envelopes (the Worker never sees plaintext).
 *
 * The class API is unchanged from the MQTT era so CallManager/call-room
 * keep working: joinRoom/sendSignal/leaveRoom/disconnect + handlers.
 * Polite/impolite (perfect-negotiation glare) is derived deterministically
 * from the two user ids: polite = (myId > peerId).
 */

export type SignalType =
  | 'offer'
  | 'answer'
  | 'ice'
  | 'renegotiate-request'
  | 'chat'
  | 'reaction'
  | 'typing'

export type PeerJoinedInfo = { from: string; polite: boolean }
export type PeerLeftInfo = { from: string }
export type IncomingSignal = { type: string; data: unknown; from: string }
export type JoinResult = { ok: boolean; youAreCaller: boolean; roomId: string }

/** A chat message in the local log (already decrypted for display). */
export type ChatMessage = {
  id: string
  from: 'me' | 'peer' | 'system'
  text: string
  ts: number
}

/** A floating emoji reaction received from a peer. */
export type ReactionEvent = {
  id: string
  emoji: string
  from: 'me' | 'peer'
  ts: number
}

export type InboxEvent = {
  event: string
  peerId: string | null
  messageId: string | null
  callId: string | null
  mode: 'audio' | 'video' | null
  status: string | null
}

export type SignalingHandlers = {
  onConnect?: () => void
  onDisconnect?: () => void
  onError?: (message: string) => void
  onPeerJoined?: (info: PeerJoinedInfo) => void
  onPeerLeft?: (info: PeerLeftInfo) => void
  onSignal?: (msg: IncomingSignal) => void
  /** E2EE chat ciphertext envelope (base64) from the peer. */
  onChat?: (envelopeB64: string, from: string) => void
  onRoomFull?: () => void
  /** Event realtime inbox personal (metadata saja, tanpa plaintext). */
  onInboxEvent?: (event: InboxEvent) => void
}

type WireMessage = {
  kind: string
  event?: string
  peerId?: string | null
  messageId?: string | null
  callId?: string | null
  mode?: 'audio' | 'video' | null
  status?: string | null
  from?: string
  type?: string
  data?: unknown
  envelope?: string
  youAreCaller?: boolean
  peers?: string[]
  message?: string
}

export class Signaling {
  private handlers: SignalingHandlers
  private ws: WebSocket | null = null
  private room: string | null = null
  private myId = ''
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private closedByUs = false
  private reconnects = 0
  // Generasi socket: event dari socket lama (digantikan reconnect/join ulang)
  // tidak boleh memicu disconnect/reconnect palsu.
  private socketGen = 0
  private lastMessageAt = 0
  // Sinyal WebRTC yang dibuat saat socket putus/menyambung: antre terbatas
  // lalu kirim saat terbuka, bukan dibuang diam-diam (offer hilang = macet).
  private outbox: Array<{ msg: Record<string, unknown>; at: number }> = []
  private reconnectDelayProvider: ((attempt: number) => number) | null = null

  constructor(handlers: SignalingHandlers) {
    this.handlers = handlers
  }

  get connected() {
    return this.ws?.readyState === WebSocket.OPEN
  }

  get myPeerId() {
    return this.myId
  }

  /** Inti Rust/WASM memasok backoff reconnect dari chunk call. */
  setReconnectDelayProvider(provider: (attempt: number) => number) {
    this.reconnectDelayProvider = provider
  }

  connect() {
    // Connection happens in joinRoom (needs room + session token).
  }

  async joinRoom(room: string, _rejoin = false): Promise<JoinResult> {
    if (this.room === room && this.ws && this.ws.readyState <= WebSocket.OPEN && !_rejoin) {
      return { ok: this.connected, youAreCaller: false, roomId: room }
    }
    this.room = room
    this.closedByUs = false
    const { token, user } = useAuthStore.getState()
    if (!apiConfigured || !token || !user) {
      this.handlers.onError?.(
        'Masuk dengan akun VuCall dulu untuk memulai panggilan terenkripsi.',
      )
      return { ok: false, youAreCaller: false, roomId: room }
    }
    this.myId = user.id
    return this.openSocket(room, token)
  }

  private openSocket(room: string, token: string): Promise<JoinResult> {
    return new Promise((resolve) => {
      let settled = false
      const settle = (r: JoinResult) => {
        if (!settled) {
          settled = true
          resolve(r)
        }
      }
      // Tutup socket sebelumnya; generasinya membuat handler lamanya bisu.
      const gen = ++this.socketGen
      const previous = this.ws
      if (previous && previous.readyState <= WebSocket.OPEN) {
        try { previous.close() } catch { /* ignore */ }
      }
      const ws = new WebSocket(signalingWsUrl(room, token))
      this.ws = ws
      const isCurrent = () => gen === this.socketGen && this.ws === ws

      const timeout = setTimeout(() => {
        this.handlers.onError?.('Server sinyal belum merespons. Coba muat ulang atau gunakan jaringan lain.')
        settle({ ok: false, youAreCaller: false, roomId: room })
      }, 12000)

      ws.onopen = () => {
        if (!isCurrent()) return
        this.reconnects = 0
        this.lastMessageAt = Date.now()
        if (this.pingTimer) clearInterval(this.pingTimer)
        // Keepalive well inside typical NAT/WS idle windows; the DO uses
        // hibernation so idle sockets cost ~nothing on Cloudflare. Bila pong
        // berhenti >70 dtk socket dianggap half-open dan disambung ulang.
        this.pingTimer = setInterval(() => {
          if (Date.now() - this.lastMessageAt > 70_000) {
            try { ws.close() } catch { /* ignore */ }
            return
          }
          this.send({ kind: 'ping' })
        }, 25000)
        // Kirim antrean sinyal yang masih segar (<30 dtk).
        const queued = this.outbox.splice(0)
        for (const item of queued) {
          if (Date.now() - item.at < 30_000) ws.send(JSON.stringify(item.msg))
        }
        this.handlers.onConnect?.()
      }

      ws.onmessage = (event) => {
        if (!isCurrent()) return
        this.lastMessageAt = Date.now()
        let msg: WireMessage
        try {
          msg = JSON.parse(String(event.data)) as WireMessage
        } catch {
          return
        }
        switch (msg.kind) {
          case 'joined': {
            clearTimeout(timeout)
            settle({ ok: true, youAreCaller: Boolean(msg.youAreCaller), roomId: room })
            for (const peer of msg.peers ?? []) {
              if (peer !== this.myId) {
                this.handlers.onPeerJoined?.({ from: peer, polite: this.myId > peer })
              }
            }
            break
          }
          case 'peer-joined':
            if (msg.from && msg.from !== this.myId) {
              this.handlers.onPeerJoined?.({ from: msg.from, polite: this.myId > msg.from })
            }
            break
          case 'peer-left':
            if (msg.from) this.handlers.onPeerLeft?.({ from: msg.from })
            break
          case 'signal':
            if (
              msg.from &&
              msg.type &&
              ['offer', 'answer', 'ice', 'renegotiate-request', 'reaction', 'typing'].includes(msg.type)
            ) {
              this.handlers.onSignal?.({ type: msg.type, data: msg.data, from: msg.from })
            }
            break
          case 'chat':
            if (msg.from && typeof msg.envelope === 'string') {
              this.handlers.onChat?.(msg.envelope, msg.from)
            }
            break
          case 'inbox-event':
            this.handlers.onInboxEvent?.({
              event: msg.event || 'changed',
              peerId: msg.peerId ?? null,
              messageId: msg.messageId ?? null,
              callId: msg.callId ?? null,
              mode: msg.mode ?? null,
              status: msg.status ?? null,
            })
            break
          case 'room-full':
            clearTimeout(timeout)
            this.handlers.onRoomFull?.()
            this.handlers.onError?.('Ruang sudah penuh (maksimal 2 orang).')
            settle({ ok: false, youAreCaller: false, roomId: room })
            break
          case 'error':
            if (msg.message) console.warn('[signaling]', msg.message)
            break
          default:
            break // pong etc.
        }
      }

      ws.onerror = () => {
        if (!isCurrent()) return
        clearTimeout(timeout)
        if (!settled) {
          this.handlers.onError?.('Tidak dapat terhubung ke server sinyal. Periksa internet atau coba lagi.')
          settle({ ok: false, youAreCaller: false, roomId: room })
        }
      }

      ws.onclose = () => {
        if (!isCurrent()) return
        clearTimeout(timeout)
        if (this.pingTimer) {
          clearInterval(this.pingTimer)
          this.pingTimer = null
        }
        this.handlers.onDisconnect?.()
        settle({ ok: false, youAreCaller: false, roomId: room })
        // Reconnect with backoff while the call screen is still open; the
        // DO replaces our previous socket and preserves the caller role.
        if (!this.closedByUs && this.room === room && this.reconnects < 8) {
          this.reconnects += 1
          const delay = this.reconnectDelayProvider?.(this.reconnects) ?? Math.min(1000 * 2 ** this.reconnects, 15000)
          if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null
            if (!this.closedByUs && this.room === room) void this.joinRoom(room, true)
          }, delay)
        } else if (!this.closedByUs && this.room === room) {
          this.handlers.onError?.('Koneksi sinyal terputus berulang kali. Periksa internet lalu coba lagi.')
        }
      }
    })
  }

  private send(msg: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg))
      return
    }
    // Hanya sinyal panggilan yang diantre; chat/typing basi tidak berguna
    // dan chat punya jalur penyimpanan API sendiri.
    if (msg.kind === 'signal' && !this.closedByUs && this.room) {
      if (this.outbox.length >= 120) this.outbox.shift()
      this.outbox.push({ msg, at: Date.now() })
    }
  }

  sendSignal(type: SignalType, data: unknown) {
    if (type === 'chat') {
      // Chat always travels as an E2EE ciphertext envelope, never plaintext.
      const envelope = (data as { envelope?: string })?.envelope
      if (typeof envelope === 'string') this.send({ kind: 'chat', envelope })
      return
    }
    this.send({ kind: 'signal', type, data })
  }

  async rejoin(): Promise<JoinResult | null> {
    if (!this.room) return null
    return this.joinRoom(this.room, true)
  }

  leaveRoom() {
    this.closedByUs = true
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ kind: 'leave' }))
    }
    this.outbox = []
  }

  disconnect() {
    this.closedByUs = true
    this.socketGen += 1
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.outbox = []
    this.ws?.close()
    this.ws = null
    this.room = null
  }
}
