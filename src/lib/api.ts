'use client'

/**
 * Client for the VuCall Cloudflare Worker backend (accounts, contacts,
 * identity public keys, ciphertext message store, signaling).
 *
 * The frontend is a static GitHub Pages export, so the API base URL is a
 * public build-time variable. When NEXT_PUBLIC_API_URL is unset the app
 * runs in legacy room-code mode (no accounts) — see auth.ts.
 */

export const API_URL = (process.env.NEXT_PUBLIC_API_URL || '').replace(/\/$/, '')

export const apiConfigured = API_URL.length > 0

export type ApiUser = {
  id: string
  email: string
  displayName: string
  identityPublicKey: string | null
  lastSeenAt?: number | null
  avatarUpdatedAt?: number | null
}

export type ConversationSetting = {
  peerId: string
  nickname: string | null
  theme: string
  quickEmoji: string
  updatedAt: number
}

export type StoredMessage = {
  id: string
  senderId: string
  recipientId: string
  /** Base64 E2EE envelope produced by the Rust/WASM crypto core. */
  envelope: string
  createdAt: number
  /** Perangkat penerima sudah menerima; belum tentu dibaca. */
  deliveredAt: number | null
  /** Penerima sudah membaca (thread dibuka). Null pada backend lama. */
  readAt?: number | null
  /** Kunci idempotency pengirim; null untuk pesan/client lama. */
  clientMessageId?: string | null
}

/** Metadata cursor pagination thread; cursor diperlakukan opaque. */
export type MessagePage = {
  limit: number
  hasMoreOlder: boolean
  hasMoreNewer: boolean
  /** Pakai sebagai `before` untuk memuat halaman lebih lama. */
  olderCursor: string | null
  /** Pakai sebagai `after` untuk sinkron inkremental berikutnya. */
  newerCursor: string | null
}

export type ListMessagesOptions = {
  since?: number
  before?: string
  after?: string
  limit?: number
}

export type ConversationSummary = {
  user: ApiUser
  latestMessage: StoredMessage | null
  unreadCount: number
  lastMessageAt: number | null
}

export type CallMode = 'audio' | 'video'
export type CallStatus = 'ringing' | 'answered' | 'ended' | 'missed' | 'declined'

export type CallRecord = {
  id: string
  callerId: string
  calleeId: string
  peer: ApiUser
  direction: 'outgoing' | 'incoming'
  mode: CallMode
  status: CallStatus
  createdAt: number
  answeredAt: number | null
  endedAt: number | null
}

export class ApiError extends Error {
  readonly status: number
  /** Kode error mentah dari server (mis. invalid_credentials), bila ada. */
  readonly code: string | null
  constructor(status: number, message: string, code: string | null = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/** Pesan jujur berbahasa Indonesia untuk kode error server yang dikenal. */
const ERROR_MESSAGES: Record<string, string> = {
  invalid_credentials: 'Email atau kata sandi salah.',
  invalid_credentials_format: 'Format email/kata sandi tidak valid (kata sandi min. 8 karakter).',
  email_taken: 'Email sudah terdaftar. Masuk dengan akun itu atau pakai email lain.',
  invalid_email: 'Format email tidak valid.',
  invalid_password: 'Kata sandi harus 8–128 karakter.',
  invalid_display_name: 'Nama tampilan tidak valid.',
  unauthorized: 'Sesi berakhir. Masuk kembali.',
  rate_limited: 'Terlalu banyak percobaan. Tunggu sebentar lalu coba lagi.',
  user_not_found: 'Pengguna tidak ditemukan.',
  cannot_message_self: 'Tidak bisa mengirim pesan ke diri sendiri.',
  envelope_too_large: 'Pesan terlalu besar untuk dikirim.',
  idempotency_conflict: 'Pesan antrean bentrok dengan pesan lain. Salin teksnya lalu kirim ulang.',
  push_not_configured: 'Notifikasi push belum dikonfigurasi di server.',
  no_push_subscription: 'Belum ada perangkat yang berlangganan notifikasi push.',
  attachment_storage_not_configured: 'Penyimpanan lampiran belum dikonfigurasi di server.',
  attachment_too_large: 'Lampiran terlalu besar (maks. 25 MiB).',
  internal_error: 'Server VuCall bermasalah. Coba lagi sebentar lagi.',
}

let unauthorizedHandler: (() => void) | null = null

/**
 * Daftarkan reaksi global saat request ber-token dijawab 401 (sesi
 * kedaluwarsa/dicabut) agar UI tidak terjebak keadaan "login" palsu.
 * Dipasang auth.ts; request login/register tanpa token tidak memicunya.
 */
export function setUnauthorizedHandler(handler: (() => void) | null) {
  unauthorizedHandler = handler
}

export async function apiRequest<T>(
  path: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<T> {
  if (!apiConfigured) throw new ApiError(0, 'Backend belum dikonfigurasi (NEXT_PUBLIC_API_URL kosong).')
  let res: Response
  try {
    res = await fetch(`${API_URL}${path}`, {
      method: options.method || 'GET',
      headers: {
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
  } catch {
    throw new ApiError(0, 'Tidak dapat menjangkau server VuCall. Periksa koneksi internet.')
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T
  if (!res.ok) {
    const code = typeof data.error === 'string' ? data.error : null
    if (res.status === 401 && options.token) unauthorizedHandler?.()
    throw new ApiError(
      res.status,
      (code && ERROR_MESSAGES[code]) || code || `Server error ${res.status}`,
      code,
    )
  }
  return data
}

export const api = {
  register: (email: string, password: string, displayName: string) =>
    apiRequest<{ token: string; sessionExpiresAt?: number; user: ApiUser }>('/api/auth/register', {
      method: 'POST',
      body: { email, password, displayName },
    }),
  login: (email: string, password: string) =>
    apiRequest<{ token: string; sessionExpiresAt?: number; user: ApiUser }>('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    }),
  logout: (token: string) => apiRequest('/api/auth/logout', { method: 'POST', token }),
  me: (token: string) => apiRequest<{ user: ApiUser }>('/api/me', { token }),
  putIdentityKey: (token: string, publicKey: string) =>
    apiRequest('/api/me/identity-key', { method: 'PUT', token, body: { publicKey } }),
  /**
   * Kirim pesan ciphertext. clientMessageId WAJIB stabil per pesan
   * antrean keluar (sama persis pada setiap retry) agar server
   * mendeduplikasi retry dan mengembalikan pesan asli
   * (deduplicated=true), bukan membuat salinan.
   */
  sendMessage: (token: string, recipientId: string, envelope: string, clientMessageId?: string) =>
    apiRequest<{
      id: string
      createdAt: number
      deduplicated?: boolean
      message: StoredMessage
    }>('/api/messages', {
      method: 'POST',
      token,
      body: { recipientId, envelope, ...(clientMessageId ? { clientMessageId } : {}) },
    }),
  /**
   * Satu halaman thread, urut naik. Tanpa opsi = halaman terbaru;
   * {after} = sinkron inkremental; {before} = muat lebih lama;
   * {since} legacy. Angka sebagai argumen ketiga = since (kompat lama).
   * Ikuti page.hasMoreNewer/hasMoreOlder + cursor agar pesan melewati
   * satu halaman (200) tidak hilang.
   */
  listMessages: (token: string, withId: string, options: number | ListMessagesOptions = {}) => {
    const opts: ListMessagesOptions = typeof options === 'number' ? { since: options } : options
    const params = new URLSearchParams({ with: withId })
    if (opts.since !== undefined) params.set('since', String(opts.since))
    if (opts.before) params.set('before', opts.before)
    if (opts.after) params.set('after', opts.after)
    if (opts.limit !== undefined) params.set('limit', String(opts.limit))
    return apiRequest<{ messages: StoredMessage[]; page?: MessagePage }>(
      `/api/messages?${params.toString()}`,
      { token },
    )
  },
  /**
   * Ack penerima. kind='read' (thread dibuka) mengisi readAt+deliveredAt;
   * kind='delivered' hanya deliveredAt dan pesan tetap unread.
   * Di-chunk 200 id per request sesuai batas server.
   */
  ackMessages: async (token: string, ids: string[], kind: 'delivered' | 'read' = 'read') => {
    let updated = 0
    for (let i = 0; i < ids.length; i += 200) {
      const res = await apiRequest<{ ok: true; kind: string; updated: number }>(
        '/api/messages/ack',
        { method: 'POST', token, body: { ids: ids.slice(i, i + 200), kind } },
      )
      updated += res.updated
    }
    return { ok: true as const, kind, updated }
  },
  /** Tandai semua pesan masuk dari peer ini delivered (bukan read). */
  markDelivered: (token: string, peerIds: string[]) =>
    apiRequest<{ ok: true; updated: number }>('/api/messages/delivered', {
      method: 'POST',
      token,
      body: { peerIds },
    }),
  listConversations: (token: string) =>
    apiRequest<{ conversations: ConversationSummary[] }>('/api/conversations', { token }),
}

/** URL foto profil publik dengan cache-buster versi avatar. */
export function avatarUrl(user: Pick<ApiUser, 'id' | 'avatarUpdatedAt'>): string | null {
  if (!apiConfigured || !user.avatarUpdatedAt) return null
  return `${API_URL}/api/users/${encodeURIComponent(user.id)}/avatar?v=${user.avatarUpdatedAt}`
}

/** WebSocket URL for the signaling Durable Object. */
export function signalingWsUrl(room: string, token: string): string {
  const base = API_URL.replace(/^http/, 'ws')
  return `${base}/ws?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`
}

/** Deterministic 1:1 room for a pair of accounts. The Worker enforces that
 *  only the two named users may join a `pair:` room. */
export function pairRoomId(a: string, b: string): string {
  const [x, y] = [a, b].sort()
  return `pair:${x}:${y}`
}

/** Room inbox realtime personal; Worker hanya mengizinkan pemiliknya. */
export function inboxRoomId(userId: string): string {
  return `inbox:${userId}`
}

/** Separate authenticated room for typing presence. Keeping it apart from
 * the call room prevents opening a thread from looking like joining a call. */
export function chatRoomId(a: string, b: string): string {
  const [x, y] = [a, b].sort()
  return `chat:pair:${x}:${y}`
}
