'use client'

import {
  LEGACY_HISTORY_KEY,
  historyStorageKey,
  legacyHistoryOwnerId,
  type ChatHistory,
  type LocalMessage,
} from './chat'

/**
 * Penyimpanan riwayat lokal ter-scope per akun. Dipisah dari chat.ts
 * (payload/format yang dibutuhkan shell Chats) agar hanya dimuat setelah
 * akun diketahui; penentuan pemilik legacy tetap terjadi saat chat.ts
 * pertama dimuat, sebelum login/logout page-load ini.
 */

export function sanitizeLocalMessages(value: unknown): LocalMessage[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (message): message is LocalMessage =>
      Boolean(message) &&
      typeof message === 'object' &&
      typeof (message as LocalMessage).id === 'string' &&
      typeof (message as LocalMessage).text === 'string' &&
      typeof (message as LocalMessage).ts === 'number' &&
      ((message as LocalMessage).from === 'me' || (message as LocalMessage).from === 'peer'),
  )
}

function parseChatHistory(raw: string | null): ChatHistory {
  try {
    const parsed = JSON.parse(raw || '{}') as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: ChatHistory = {}
    for (const [contactId, messages] of Object.entries(parsed as Record<string, unknown>)) {
      const clean = sanitizeLocalMessages(messages)
      if (clean.length) out[contactId] = clean
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Muat riwayat milik ownerId saja. Riwayat legacy belum ter-scope hanya
 * dimigrasi bila pemiliknya (ditentukan saat modul dimuat, sebelum login
 * apa pun) adalah ownerId ini; sesudah migrasi kunci legacy dihapus.
 */
export function loadChatHistory(ownerId: string): ChatHistory {
  try {
    const scoped = parseChatHistory(localStorage.getItem(historyStorageKey(ownerId)))
    if (legacyHistoryOwnerId() !== ownerId) return scoped
    const legacyRaw = localStorage.getItem(LEGACY_HISTORY_KEY)
    if (!legacyRaw) return scoped
    const merged = mergeChatHistory(parseChatHistory(legacyRaw), scoped)
    saveChatHistory(ownerId, merged)
    localStorage.removeItem(LEGACY_HISTORY_KEY)
    // Marker pemilik sengaja dipertahankan: migrasi IndexedDB berjalan
    // async sesudah ini dan masih membutuhkannya (lihat history-db.ts).
    return merged
  } catch {
    return {}
  }
}

export function saveChatHistory(ownerId: string, history: ChatHistory) {
  try {
    localStorage.setItem(historyStorageKey(ownerId), JSON.stringify(history))
  } catch {
    // Storage quota/private mode: server ciphertext remains the source of truth.
  }
}

export function upsertLocalMessage(
  history: ChatHistory,
  contactId: string,
  message: LocalMessage,
): ChatHistory {
  const existing = history[contactId] ?? []
  const index = existing.findIndex((item) => item.id === message.id)
  const messages =
    index >= 0
      ? existing.map((item, i) =>
          i === index
            ? {
                ...item,
                ...message,
                clientKey: item.clientKey || message.clientKey || message.id,
                clientMessageId: message.clientMessageId || item.clientMessageId,
                retryPayload: message.status === 'sent' ? undefined : item.retryPayload,
                retryAttempts: message.status === 'sent' ? undefined : item.retryAttempts,
              }
            : item,
        )
      : [...existing, message]
  messages.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))
  return { ...history, [contactId]: messages }
}

export function removeLocalMessage(
  history: ChatHistory,
  contactId: string,
  messageId: string,
): ChatHistory {
  return {
    ...history,
    [contactId]: (history[contactId] ?? []).filter((message) => message.id !== messageId),
  }
}

export function mergeChatHistory(a: ChatHistory, b: ChatHistory): ChatHistory {
  let next = a
  for (const [contactId, messages] of Object.entries(b)) {
    for (const message of messages) next = upsertLocalMessage(next, contactId, message)
  }
  return next
}
