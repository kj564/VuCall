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
  deliveredAt: number | null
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
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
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
  if (!res.ok) throw new ApiError(res.status, data.error || `Server error ${res.status}`)
  return data
}

export const api = {
  register: (email: string, password: string, displayName: string) =>
    apiRequest<{ token: string; user: ApiUser }>('/api/auth/register', {
      method: 'POST',
      body: { email, password, displayName },
    }),
  login: (email: string, password: string) =>
    apiRequest<{ token: string; user: ApiUser }>('/api/auth/login', {
      method: 'POST',
      body: { email, password },
    }),
  logout: (token: string) => apiRequest('/api/auth/logout', { method: 'POST', token }),
  me: (token: string) => apiRequest<{ user: ApiUser }>('/api/me', { token }),
  putIdentityKey: (token: string, publicKey: string) =>
    apiRequest('/api/me/identity-key', { method: 'PUT', token, body: { publicKey } }),
  searchUsers: (token: string, q: string) =>
    apiRequest<{ users: ApiUser[] }>(`/api/users/search?q=${encodeURIComponent(q)}`, { token }),
  getUser: (token: string, id: string) =>
    apiRequest<{ user: ApiUser }>(`/api/users/${encodeURIComponent(id)}`, { token }),
  listContacts: (token: string) => apiRequest<{ contacts: ApiUser[] }>('/api/contacts', { token }),
  addContact: (token: string, contactId: string) =>
    apiRequest('/api/contacts', { method: 'POST', token, body: { contactId } }),
  removeContact: (token: string, contactId: string) =>
    apiRequest(`/api/contacts/${encodeURIComponent(contactId)}`, { method: 'DELETE', token }),
  sendMessage: (token: string, recipientId: string, envelope: string) =>
    apiRequest<{ id: string; createdAt: number; message: StoredMessage }>('/api/messages', {
      method: 'POST',
      token,
      body: { recipientId, envelope },
    }),
  listMessages: (token: string, withId: string, since = 0) =>
    apiRequest<{ messages: StoredMessage[] }>(
      `/api/messages?with=${encodeURIComponent(withId)}&since=${since}`,
      { token },
    ),
  ackMessages: (token: string, ids: string[]) =>
    apiRequest('/api/messages/ack', { method: 'POST', token, body: { ids } }),
  listConversations: (token: string) =>
    apiRequest<{ conversations: ConversationSummary[] }>('/api/conversations', { token }),
  listConversationSettings: (token: string) =>
    apiRequest<{ settings: ConversationSetting[] }>('/api/conversation-settings', { token }),
  putConversationSetting: (
    token: string,
    peerId: string,
    setting: { nickname: string | null; theme: string; quickEmoji: string },
  ) =>
    apiRequest<{ setting: ConversationSetting }>(
      `/api/conversation-settings/${encodeURIComponent(peerId)}`,
      { method: 'PUT', token, body: setting },
    ),
  presence: (token: string) =>
    apiRequest<{ ok: true; lastSeenAt: number }>('/api/presence', { method: 'POST', token }),
  listCalls: (token: string) => apiRequest<{ calls: CallRecord[] }>('/api/calls', { token }),
  createCall: (token: string, calleeId: string, mode: CallMode) =>
    apiRequest<{ call: CallRecord }>('/api/calls', {
      method: 'POST',
      token,
      body: { calleeId, mode },
    }),
  updateCall: (token: string, callId: string, status: CallStatus) =>
    apiRequest<{ call: CallRecord }>(`/api/calls/${encodeURIComponent(callId)}`, {
      method: 'PATCH',
      token,
      body: { status },
    }),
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
