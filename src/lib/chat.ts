'use client'

/**
 * Plaintext payloads carried inside the E2EE envelope.
 *
 * Older VuCall builds encrypted the raw message string. New builds encrypt
 * a small versioned JSON document so reactions, likes and small attachments
 * can travel through the same ciphertext-only message store. Parsing falls
 * back to raw text for backwards compatibility.
 */

export type ReplyReference = {
  id: string
  text: string
  from: 'me' | 'peer'
}

export type ChatPayload =
  | { v: 1; type: 'text'; text: string; replyTo?: ReplyReference }
  | { v: 1; type: 'like'; emoji?: string }
  | { v: 1; type: 'reaction'; targetId: string; emoji: string }
  | {
      v: 1
      type: 'attachment'
      name: string
      mime: string
      size: number
      /** Lampiran kecil inline lama (<=32 KB). */
      dataUrl?: string
      /** Lampiran besar R2: ciphertext di server, kunci hanya di payload E2EE ini. */
      remote?: { id: string; key: string; iv: string; size: number }
      caption?: string
    }

export type LocalMessage = {
  id: string
  /** Kunci render stabil: ID sementara optimistis dipertahankan setelah server ID tiba. */
  clientKey?: string
  from: 'me' | 'peer'
  /** Human-readable fallback used by previews and encrypted backup. */
  text: string
  ts: number
  kind?: 'text' | 'like' | 'reaction' | 'attachment'
  targetId?: string
  emoji?: string
  attachmentName?: string
  attachmentMime?: string
  attachmentSize?: number
  attachmentDataUrl?: string
  attachmentRemoteId?: string
  attachmentKey?: string
  attachmentIv?: string
  replyToId?: string
  replyToText?: string
  replyToFrom?: 'me' | 'peer'
  /** Perangkat penerima menerima (belum tentu dibaca). */
  deliveredAt?: number | null
  /** Penerima membaca. Pesan lokal lama tanpa field ini: deliveredAt
   *  lama sebenarnya berarti dibaca (ack lama saat thread dibuka). */
  readAt?: number | null
  /** Kunci idempotency stabil per pesan antrean; sama di setiap retry. */
  clientMessageId?: string
  status?: 'sending' | 'sent' | 'failed'
  /** Payload plaintext lokal untuk retry antrean keluar; tidak dikirim ke server. */
  retryPayload?: ChatPayload
  retryAttempts?: number
}

export type ChatHistory = Record<string, LocalMessage[]>

export const LEGACY_HISTORY_KEY = 'vucall:chat-history:v1'
const LEGACY_OWNER_KEY = 'vucall:chat-history:legacy-owner'
const SESSION_KEY = 'vucall:session:v1'
const LEGACY_IDENTITY_KEY = 'vucall:identity:v1'

/** Riwayat lokal ter-scope per akun: akun lain di perangkat yang sama
 *  tidak pernah membaca/mencampur riwayat plaintext akun ini. */
export function historyStorageKey(ownerId: string): string {
  return `vucall:chat-history:v2:${ownerId}`
}

function readStoredUserId(key: string): string | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || 'null') as {
      userId?: unknown
      user?: { id?: unknown }
    } | null
    if (typeof parsed?.userId === 'string') return parsed.userId
    if (typeof parsed?.user?.id === 'string') return parsed.user.id
    return null
  } catch {
    return null
  }
}

/**
 * Pemilik riwayat legacy (belum ter-scope) ditentukan SEKALI, saat modul
 * pertama dimuat — sebelum login/logout apa pun di page-load ini mengubah
 * sesi/identitas tersimpan. Urutan bukti: sesi aktif, lalu identitas
 * perangkat terakhir. Bila tidak bisa ditentukan, riwayat legacy
 * dikarantina ('unknown'): tidak ditampilkan ke akun mana pun daripada
 * bocor ke akun yang salah. Riwayat server (ciphertext) tetap bisa
 * disinkron ulang oleh pemilik aslinya.
 */
let legacyOwnerResolved: string | null | undefined
export function legacyHistoryOwnerId(): string | null {
  if (legacyOwnerResolved !== undefined) return legacyOwnerResolved
  legacyOwnerResolved = null
  try {
    const marked = localStorage.getItem(LEGACY_OWNER_KEY)
    if (marked) {
      legacyOwnerResolved = marked === 'unknown' ? null : marked
      return legacyOwnerResolved
    }
    if (!localStorage.getItem(LEGACY_HISTORY_KEY)) return null
    const owner = readStoredUserId(SESSION_KEY) ?? readStoredUserId(LEGACY_IDENTITY_KEY)
    localStorage.setItem(LEGACY_OWNER_KEY, owner ?? 'unknown')
    legacyOwnerResolved = owner
    return owner
  } catch {
    return null
  }
}
// Tentukan pemilik legacy SEKARANG (modul pertama dimuat, sebelum
// login/logout page-load ini mengubah sesi/identitas tersimpan).
if (typeof window !== 'undefined') legacyHistoryOwnerId()

export const MAX_ATTACHMENT_BYTES = 32 * 1024
/** Cap lampiran ciphertext R2 (P3); plaintext sama besar minus tag AES-GCM. */
export const MAX_REMOTE_ATTACHMENT_BYTES = 25 * 1024 * 1024

export function encodeChatPayload(payload: ChatPayload): string {
  return JSON.stringify(payload)
}

export function parseChatPayload(raw: string): ChatPayload {
  try {
    const parsed = JSON.parse(raw) as Partial<ChatPayload> & Record<string, unknown>
    if (parsed.v === 1 && parsed.type === 'text' && typeof parsed.text === 'string') {
      const reply = parsed.replyTo as Partial<ReplyReference> | undefined
      return {
        v: 1,
        type: 'text',
        text: parsed.text,
        replyTo:
          reply &&
          typeof reply.id === 'string' &&
          typeof reply.text === 'string' &&
          (reply.from === 'me' || reply.from === 'peer')
            ? { id: reply.id, text: reply.text.slice(0, 280), from: reply.from }
            : undefined,
      }
    }
    if (parsed.v === 1 && parsed.type === 'like') {
      return {
        v: 1,
        type: 'like',
        emoji: typeof parsed.emoji === 'string' ? parsed.emoji : undefined,
      }
    }
    if (
      parsed.v === 1 &&
      parsed.type === 'reaction' &&
      typeof parsed.targetId === 'string' &&
      typeof parsed.emoji === 'string'
    ) {
      return { v: 1, type: 'reaction', targetId: parsed.targetId, emoji: parsed.emoji }
    }
    if (
      parsed.v === 1 &&
      parsed.type === 'attachment' &&
      typeof parsed.name === 'string' &&
      typeof parsed.mime === 'string' &&
      typeof parsed.size === 'number'
    ) {
      const remote = parsed.remote as
        | { id?: unknown; key?: unknown; iv?: unknown; size?: unknown }
        | undefined
      const validRemote =
        remote &&
        typeof remote.id === 'string' &&
        typeof remote.key === 'string' &&
        typeof remote.iv === 'string' &&
        typeof remote.size === 'number'
          ? { id: remote.id, key: remote.key, iv: remote.iv, size: remote.size }
          : undefined
      const validDataUrl =
        typeof parsed.dataUrl === 'string' && parsed.dataUrl.startsWith('data:')
          ? parsed.dataUrl
          : undefined
      if (validRemote || validDataUrl) {
        return {
          v: 1,
          type: 'attachment',
          name: parsed.name,
          mime: parsed.mime,
          size: parsed.size,
          dataUrl: validDataUrl,
          remote: validRemote,
          caption: typeof parsed.caption === 'string' ? parsed.caption : undefined,
        }
      }
    }
  } catch {
    // Legacy plaintext message.
  }
  return { v: 1, type: 'text', text: raw }
}

export function payloadPreview(payload: ChatPayload): string {
  switch (payload.type) {
    case 'text':
      return payload.text
    case 'like':
      return payload.emoji || '👍'
    case 'reaction':
      return payload.emoji ? `Bereaksi ${payload.emoji}` : 'Reaksi dihapus'
    case 'attachment':
      return payload.mime.startsWith('image/')
        ? '📷 Foto'
        : payload.mime.startsWith('audio/')
          ? '🎤 Pesan suara'
          : `📎 ${payload.name}`
  }
}

export function localMessageFromPayload(
  id: string,
  from: 'me' | 'peer',
  payload: ChatPayload,
  ts: number,
  deliveredAt: number | null = null,
  readAt: number | null = null,
): LocalMessage {
  const base: LocalMessage = {
    id,
    clientKey: id,
    from,
    text: payloadPreview(payload),
    ts,
    kind: payload.type,
    deliveredAt,
    readAt,
    status: 'sent',
  }
  if (payload.type === 'like' && payload.emoji) base.emoji = payload.emoji
  if (payload.type === 'reaction') {
    base.targetId = payload.targetId
    // emoji kosong = reaksi dihapus (toggle); tetap disimpan agar
    // reaksi sebelumnya dari pengirim yang sama ikut terhapus.
    base.emoji = payload.emoji
  }
  if (payload.type === 'text' && payload.replyTo) {
    base.replyToId = payload.replyTo.id
    base.replyToText = payload.replyTo.text
    base.replyToFrom = payload.replyTo.from
  }
  if (payload.type === 'attachment') {
    base.attachmentName = payload.name
    base.attachmentMime = payload.mime
    base.attachmentSize = payload.size
    base.attachmentDataUrl = payload.dataUrl
    if (payload.remote) {
      base.attachmentRemoteId = payload.remote.id
      base.attachmentKey = payload.remote.key
      base.attachmentIv = payload.remote.iv
    }
    if (payload.caption) base.text = payload.caption
  }
  return base
}

/** Keadaan tanda terima pesan keluar untuk UI (Messenger-style). */
export function messageReceiptState(
  message: LocalMessage,
): 'sending' | 'failed' | 'sent' | 'delivered' | 'read' {
  if (message.status === 'sending') return 'sending'
  if (message.status === 'failed') return 'failed'
  // readAt eksplisit menang; pesan lokal lama (readAt belum ada) memakai
  // deliveredAt lama yang semantiknya memang "dibaca".
  if (message.readAt || (message.readAt === undefined && message.deliveredAt)) return 'read'
  if (message.deliveredAt) return 'delivered'
  return 'sent'
}

export function formatConversationTime(timestamp: number): string {
  const date = new Date(timestamp)
  const now = new Date()
  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)
  if (days === 0) {
    return new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' }).format(date)
  }
  if (days === 1) return 'Kemarin'
  if (days < 7) return new Intl.DateTimeFormat('id-ID', { weekday: 'short' }).format(date)
  return new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'short' }).format(date)
}

export function formatMessageTime(timestamp: number): string {
  return new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' }).format(
    new Date(timestamp),
  )
}

export function formatDayLabel(timestamp: number): string {
  const date = new Date(timestamp)
  const now = new Date()
  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86_400_000)
  if (days === 0) return 'Hari ini'
  if (days === 1) return 'Kemarin'
  return new Intl.DateTimeFormat('id-ID', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
  }).format(date)
}

export function presenceLabel(lastSeenAt?: number | null): string {
  if (!lastSeenAt) return 'VuCall'
  const age = Date.now() - lastSeenAt
  if (age < 75_000) return 'Aktif sekarang'
  if (age < 60 * 60_000) return `Aktif ${Math.max(1, Math.floor(age / 60_000))} mnt lalu`
  if (age < 24 * 60 * 60_000) return `Aktif ${Math.floor(age / 3_600_000)} jam lalu`
  return `Aktif ${formatConversationTime(lastSeenAt)}`
}

export function isOnline(lastSeenAt?: number | null): boolean {
  return Boolean(lastSeenAt && Date.now() - lastSeenAt < 75_000)
}
