'use client'

import type { ChatHistory, LocalMessage } from './chat'

/**
 * Riwayat terdekripsi di IndexedDB (P2). Modul ini diimpor dinamis dari
 * MessengerApp agar kode IndexedDB tidak masuk initial load Chats.
 * localStorage tetap fallback instan/migrasi; IndexedDB adalah penyimpanan
 * utama yang lebih besar untuk pencarian lokal dan lampiran inline lama.
 * Data di sini plaintext lokal perangkat (sama seperti riwayat lama);
 * server tetap hanya menyimpan ciphertext E2EE.
 */

const DB_NAME = 'vucall-history'
const DB_VERSION = 1
const STORE = 'conversations'

type ConversationRecord = {
  contactId: string
  messages: LocalMessage[]
  updatedAt: number
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'contactId' })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
}

function sanitizeMessages(value: unknown): LocalMessage[] {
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

export async function loadHistoryFromIndexedDb(): Promise<ChatHistory> {
  const db = await openDb()
  if (!db) return {}
  try {
    return await new Promise<ChatHistory>((resolve) => {
      const tx = db.transaction(STORE, 'readonly')
      const request = tx.objectStore(STORE).getAll()
      request.onsuccess = () => {
        const history: ChatHistory = {}
        for (const record of request.result as ConversationRecord[]) {
          if (record && typeof record.contactId === 'string') {
            history[record.contactId] = sanitizeMessages(record.messages)
          }
        }
        resolve(history)
      }
      request.onerror = () => resolve({})
      tx.oncomplete = () => db.close()
      tx.onerror = () => db.close()
    })
  } catch {
    db.close()
    return {}
  }
}

export async function saveHistoryToIndexedDb(history: ChatHistory): Promise<void> {
  const db = await openDb()
  if (!db) return
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, 'readwrite')
      const store = tx.objectStore(STORE)
      const now = Date.now()
      const keep = new Set(Object.keys(history))
      for (const [contactId, messages] of Object.entries(history)) {
        store.put({ contactId, messages, updatedAt: now } satisfies ConversationRecord)
      }
      const keysRequest = store.getAllKeys()
      keysRequest.onsuccess = () => {
        for (const key of keysRequest.result) {
          if (typeof key === 'string' && !keep.has(key)) store.delete(key)
        }
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    })
  } finally {
    db.close()
  }
}
