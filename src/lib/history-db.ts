'use client'

import { legacyHistoryOwnerId, type ChatHistory, type LocalMessage } from './chat'
import { sanitizeLocalMessages } from './chat-history'

/**
 * Riwayat terdekripsi di IndexedDB (P2), ter-scope per akun pemilik.
 * Modul ini diimpor dinamis dari MessengerApp agar kode IndexedDB tidak
 * masuk initial load Chats. localStorage tetap fallback instan/migrasi;
 * IndexedDB adalah penyimpanan utama yang lebih besar untuk pencarian
 * lokal dan lampiran inline lama. Data di sini plaintext lokal perangkat
 * (sama seperti riwayat lama); server tetap hanya ciphertext E2EE.
 *
 * Skema v2: store `conversations_v2` dengan kunci `${ownerId}:${contactId}`
 * sehingga ganti akun tidak pernah membaca/menimpa/menghapus riwayat akun
 * lain. Store v1 `conversations` (tanpa pemilik) hanya dibaca untuk
 * migrasi satu kali ke pemilik legacy yang ditentukan chat.ts; bila
 * pemilik tidak diketahui, isinya dikarantina (tidak ditampilkan ke akun
 * mana pun) dan tidak dihapus.
 */

const DB_NAME = 'vucall-history'
const DB_VERSION = 2
const LEGACY_STORE = 'conversations'
const STORE = 'conversations_v2'

type ConversationRecord = {
  key: string
  ownerId: string
  contactId: string
  messages: LocalMessage[]
  updatedAt: number
}

type LegacyConversationRecord = {
  contactId: string
  messages: LocalMessage[]
  updatedAt: number
}

function recordKey(ownerId: string, contactId: string): string {
  return `${ownerId}:${contactId}`
}

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return new Promise((resolve) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'key' })
      }
      // Store legacy sengaja dipertahankan untuk migrasi/karantina.
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
}

function getAll<T>(db: IDBDatabase, store: string): Promise<T[]> {
  return new Promise((resolve) => {
    if (!db.objectStoreNames.contains(store)) {
      resolve([])
      return
    }
    const tx = db.transaction(store, 'readonly')
    const request = tx.objectStore(store).getAll()
    request.onsuccess = () => resolve(request.result as T[])
    request.onerror = () => resolve([])
  })
}

export async function loadHistoryFromIndexedDb(ownerId: string): Promise<ChatHistory> {
  const db = await openDb()
  if (!db) return {}
  try {
    const history: ChatHistory = {}
    for (const record of await getAll<ConversationRecord>(db, STORE)) {
      if (record && record.ownerId === ownerId && typeof record.contactId === 'string') {
        history[record.contactId] = sanitizeLocalMessages(record.messages)
      }
    }
    // Migrasi legacy hanya ke pemilik yang ditentukan sebelum login apa
    // pun (chat.ts); akun lain tidak pernah melihat isi store v1.
    if (legacyHistoryOwnerId() === ownerId) {
      const legacy = await getAll<LegacyConversationRecord>(db, LEGACY_STORE)
      if (legacy.length) {
        for (const record of legacy) {
          if (record && typeof record.contactId === 'string') {
            const existing = history[record.contactId] ?? []
            const known = new Set(existing.map((message) => message.id))
            history[record.contactId] = [
              ...sanitizeLocalMessages(record.messages).filter(
                (message) => !known.has(message.id),
              ),
              ...existing,
            ].sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))
          }
        }
        // Tulis hasil migrasi ke store ter-scope lalu kosongkan legacy
        // agar tidak dimigrasi dua kali / bocor ke akun berikutnya.
        await saveHistoryToIndexedDb(ownerId, history, db)
        await new Promise<void>((resolve) => {
          if (!db.objectStoreNames.contains(LEGACY_STORE)) {
            resolve()
            return
          }
          const tx = db.transaction(LEGACY_STORE, 'readwrite')
          tx.objectStore(LEGACY_STORE).clear()
          tx.oncomplete = () => resolve()
          tx.onerror = () => resolve()
          tx.onabort = () => resolve()
        })
      }
    }
    return history
  } catch {
    return {}
  } finally {
    db.close()
  }
}

export async function saveHistoryToIndexedDb(
  ownerId: string,
  history: ChatHistory,
  existingDb?: IDBDatabase,
): Promise<void> {
  const db = existingDb ?? (await openDb())
  if (!db) return
  try {
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE, 'readwrite')
      const store = tx.objectStore(STORE)
      const now = Date.now()
      const keep = new Set<string>()
      for (const [contactId, messages] of Object.entries(history)) {
        const key = recordKey(ownerId, contactId)
        keep.add(key)
        store.put({
          key,
          ownerId,
          contactId,
          messages,
          updatedAt: now,
        } satisfies ConversationRecord)
      }
      // Hanya hapus record milik ownerId ini yang sudah tidak ada;
      // record akun lain tidak disentuh sama sekali.
      const allRequest = store.getAll()
      allRequest.onsuccess = () => {
        for (const record of allRequest.result as ConversationRecord[]) {
          if (record?.ownerId === ownerId && !keep.has(record.key)) {
            store.delete(record.key)
          }
        }
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    })
  } finally {
    if (!existingDb) db.close()
  }
}
