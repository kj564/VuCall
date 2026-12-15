// VuCall encrypted chat backup — format layer (version 1).
//
// WhatsApp-style model: the chat history is serialized and encrypted on the
// client with a key derived from the user's passphrase, then the resulting
// opaque envelope is stored in cloud storage owned by the user (see
// drive-backup.ts). The VuCall server never sees plaintext or the passphrase.
//
// This module owns the *plaintext* payload format and validation. The actual
// cryptography lives in ./crypto (Rust/WASM core) behind this agreed API:
//
//   encryptBackup(passphrase: string, plaintext: Uint8Array): Promise<Uint8Array>
//   decryptBackup(passphrase: string, envelope: Uint8Array): Promise<Uint8Array>
//
// ./crypto is loaded lazily (dynamic import) so that (a) the WASM core is
// code-split out of the initial bundle and only fetched when the user backs
// up / restores, and (b) the pure format logic below stays importable and
// testable in plain Node without the crypto module present.

export const BACKUP_VERSION = 1

/** Hard cap on the serialized plaintext JSON, so a hostile/corrupt backup
 *  file cannot exhaust memory during restore. 25 MiB of text-only chat
 *  history is far beyond realistic 1:1 usage. */
export const MAX_BACKUP_BYTES = 25 * 1024 * 1024

/** Cap on the encrypted envelope accepted for restore / upload. Allows 1 MiB
 *  of envelope overhead (salt, nonce, tag, headers) over the plaintext cap. */
export const MAX_ENCRYPTED_BACKUP_BYTES = MAX_BACKUP_BYTES + 1024 * 1024

export const MAX_CONVERSATIONS = 1_000
export const MAX_MESSAGES_PER_CONVERSATION = 50_000
export const MAX_TOTAL_MESSAGES = 200_000
export const MAX_MESSAGE_TEXT_LENGTH = 65_536
export const MIN_PASSPHRASE_LENGTH = 8

const MAX_ID_LENGTH = 256
const MAX_EMAIL_LENGTH = 320
/** Timestamps (ms since epoch) must fall in [0, 2100-01-01). */
const MAX_TIMESTAMP = Date.UTC(2100, 0, 1)

export const BACKUP_FILE_PREFIX = 'vucall-backup-'
export const BACKUP_FILE_EXTENSION = '.vcbk'

export interface BackupMessage {
  id: string
  from: 'me' | 'peer'
  text: string
  /** Milliseconds since epoch. */
  ts: number
}

export interface BackupConversation {
  contactId: string
  contactEmail?: string
  messages: BackupMessage[]
}

export interface BackupPayload {
  version: 1
  /** Milliseconds since epoch. */
  exportedAt: number
  accountEmail: string
  conversations: BackupConversation[]
}

/**
 * Bytes that have already been encrypted by {@link createEncryptedBackup}
 * (or downloaded from the user's cloud storage). The brand makes it a type
 * error to hand plaintext to the upload layer in drive-backup.ts.
 */
export type EncryptedBackupBytes = Uint8Array & {
  readonly __vucallEncryptedBackup: 'EncryptedBackupBytes'
}

export class BackupFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BackupFormatError'
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function fail(message: string): never {
  throw new BackupFormatError(message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertExactKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`${path}: field tidak dikenal "${key}"`)
  }
  for (const key of required) {
    if (!(key in obj)) fail(`${path}: field wajib "${key}" tidak ada`)
  }
}

function validateId(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${path}: harus string tidak kosong`)
  }
  if (value.length > MAX_ID_LENGTH) fail(`${path}: melebihi ${MAX_ID_LENGTH} karakter`)
  if (/[\u0000-\u001f\u007f]/.test(value)) fail(`${path}: mengandung karakter kontrol`)
  return value
}

function validateEmail(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(`${path}: harus string tidak kosong`)
  }
  if (value.length > MAX_EMAIL_LENGTH) fail(`${path}: melebihi ${MAX_EMAIL_LENGTH} karakter`)
  if (/\s/.test(value) || !value.includes('@')) fail(`${path}: bukan alamat email yang valid`)
  return value
}

function validateTimestamp(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(`${path}: harus angka timestamp (ms)`)
  }
  if (value < 0 || value >= MAX_TIMESTAMP) fail(`${path}: timestamp di luar rentang wajar`)
  return value
}

function compareMessages(a: BackupMessage, b: BackupMessage): number {
  if (a.ts !== b.ts) return a.ts - b.ts
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * Strictly validate an unknown value as a BackupPayload and return a
 * normalized copy: conversations sorted by contactId, messages sorted by
 * (ts, id), unknown fields rejected, duplicates rejected, size/count caps
 * enforced. Throws BackupFormatError on any violation.
 */
function validatePayload(value: unknown): BackupPayload {
  if (!isRecord(value)) fail('backup: payload harus berupa objek JSON')
  assertExactKeys(
    value,
    ['version', 'exportedAt', 'accountEmail', 'conversations'],
    ['version', 'exportedAt', 'accountEmail', 'conversations'],
    'backup',
  )
  if (value.version !== BACKUP_VERSION) {
    fail(
      `backup: versi ${JSON.stringify(value.version)} tidak didukung ` +
        `(aplikasi ini hanya membaca versi ${BACKUP_VERSION})`,
    )
  }
  const exportedAt = validateTimestamp(value.exportedAt, 'backup.exportedAt')
  const accountEmail = validateEmail(value.accountEmail, 'backup.accountEmail')

  if (!Array.isArray(value.conversations)) fail('backup.conversations: harus array')
  if (value.conversations.length > MAX_CONVERSATIONS) {
    fail(`backup.conversations: melebihi batas ${MAX_CONVERSATIONS} percakapan`)
  }

  const seenContacts = new Set<string>()
  let totalMessages = 0
  const conversations: BackupConversation[] = value.conversations.map((rawConv, ci) => {
    const cpath = `backup.conversations[${ci}]`
    if (!isRecord(rawConv)) fail(`${cpath}: harus berupa objek`)
    assertExactKeys(rawConv, ['contactId', 'contactEmail', 'messages'], ['contactId', 'messages'], cpath)
    const contactId = validateId(rawConv.contactId, `${cpath}.contactId`)
    if (seenContacts.has(contactId)) fail(`${cpath}: contactId duplikat "${contactId}"`)
    seenContacts.add(contactId)
    const contactEmail =
      rawConv.contactEmail === undefined
        ? undefined
        : validateEmail(rawConv.contactEmail, `${cpath}.contactEmail`)

    if (!Array.isArray(rawConv.messages)) fail(`${cpath}.messages: harus array`)
    if (rawConv.messages.length > MAX_MESSAGES_PER_CONVERSATION) {
      fail(`${cpath}.messages: melebihi batas ${MAX_MESSAGES_PER_CONVERSATION} pesan per percakapan`)
    }
    totalMessages += rawConv.messages.length
    if (totalMessages > MAX_TOTAL_MESSAGES) {
      fail(`backup: total pesan melebihi batas ${MAX_TOTAL_MESSAGES}`)
    }

    const seenIds = new Set<string>()
    const messages: BackupMessage[] = rawConv.messages.map((rawMsg, mi) => {
      const mpath = `${cpath}.messages[${mi}]`
      if (!isRecord(rawMsg)) fail(`${mpath}: harus berupa objek`)
      assertExactKeys(rawMsg, ['id', 'from', 'text', 'ts'], ['id', 'from', 'text', 'ts'], mpath)
      const id = validateId(rawMsg.id, `${mpath}.id`)
      if (seenIds.has(id)) fail(`${mpath}: id pesan duplikat "${id}"`)
      seenIds.add(id)
      if (rawMsg.from !== 'me' && rawMsg.from !== 'peer') {
        fail(`${mpath}.from: harus "me" atau "peer"`)
      }
      if (typeof rawMsg.text !== 'string') fail(`${mpath}.text: harus string`)
      if (rawMsg.text.length > MAX_MESSAGE_TEXT_LENGTH) {
        fail(`${mpath}.text: melebihi batas ${MAX_MESSAGE_TEXT_LENGTH} karakter`)
      }
      const ts = validateTimestamp(rawMsg.ts, `${mpath}.ts`)
      return { id, from: rawMsg.from, text: rawMsg.text, ts }
    })
    messages.sort(compareMessages)

    const conversation: BackupConversation = { contactId, messages }
    if (contactEmail !== undefined) conversation.contactEmail = contactEmail
    return conversation
  })
  conversations.sort((a, b) => (a.contactId < b.contactId ? -1 : a.contactId > b.contactId ? 1 : 0))

  return { version: BACKUP_VERSION, exportedAt, accountEmail, conversations }
}

// ---------------------------------------------------------------------------
// Serialize / parse (plaintext layer — never upload these bytes directly)
// ---------------------------------------------------------------------------

/** Validate and serialize a payload to UTF-8 JSON bytes for encryption. */
export function serializeBackup(payload: BackupPayload): Uint8Array {
  const normalized = validatePayload(payload)
  const bytes = new TextEncoder().encode(JSON.stringify(normalized))
  if (bytes.length > MAX_BACKUP_BYTES) {
    fail(`backup: ukuran ${bytes.length} byte melebihi batas ${MAX_BACKUP_BYTES} byte`)
  }
  return bytes
}

/** Parse and strictly validate decrypted backup bytes. */
export function parseBackup(bytes: Uint8Array): BackupPayload {
  if (!(bytes instanceof Uint8Array)) fail('backup: input harus Uint8Array')
  if (bytes.length === 0) fail('backup: file kosong')
  if (bytes.length > MAX_BACKUP_BYTES) {
    fail(`backup: ukuran ${bytes.length} byte melebihi batas ${MAX_BACKUP_BYTES} byte`)
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    fail('backup: bukan UTF-8 yang valid (file rusak atau passphrase salah)')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    fail('backup: bukan JSON yang valid (file rusak atau passphrase salah)')
  }
  return validatePayload(parsed)
}

// ---------------------------------------------------------------------------
// Merge (restore on another device without clobbering local history)
// ---------------------------------------------------------------------------

/**
 * Merge `incoming` (typically just restored from cloud) into `local`.
 * Messages are deduplicated by (contactId, message id); the result is sorted
 * by timestamp. On an id conflict with different content the copy with the
 * later `ts` wins (ties keep the local copy). Neither input is mutated.
 *
 * Throws if the two payloads belong to different accounts — merging another
 * account's backup into this one is almost certainly a mistake; inspect the
 * restored payload first if that is really intended.
 */
export function mergeBackup(local: BackupPayload, incoming: BackupPayload): BackupPayload {
  const a = validatePayload(local)
  const b = validatePayload(incoming)
  if (a.accountEmail.toLowerCase() !== b.accountEmail.toLowerCase()) {
    fail(
      `backup: akun tidak sama (lokal ${a.accountEmail}, backup ${b.accountEmail}); ` +
        'penggabungan dibatalkan',
    )
  }

  const byContact = new Map<string, { contactEmail?: string; messages: Map<string, BackupMessage> }>()
  const absorb = (payload: BackupPayload, isLocal: boolean) => {
    for (const conv of payload.conversations) {
      let entry = byContact.get(conv.contactId)
      if (!entry) {
        entry = { messages: new Map() }
        byContact.set(conv.contactId, entry)
      }
      // Prefer the local contactEmail; fill from incoming when local lacks one.
      if (entry.contactEmail === undefined || isLocal) {
        if (conv.contactEmail !== undefined) entry.contactEmail = conv.contactEmail
      }
      for (const msg of conv.messages) {
        const existing = entry.messages.get(msg.id)
        if (!existing || msg.ts > existing.ts) entry.messages.set(msg.id, msg)
      }
    }
  }
  absorb(b, false)
  absorb(a, true)

  const conversations: BackupConversation[] = [...byContact.entries()].map(([contactId, entry]) => {
    const conversation: BackupConversation = {
      contactId,
      messages: [...entry.messages.values()].sort(compareMessages),
    }
    if (entry.contactEmail !== undefined) conversation.contactEmail = entry.contactEmail
    return conversation
  })

  // Re-validate so caps still hold for the merged result.
  return validatePayload({
    version: BACKUP_VERSION,
    exportedAt: Math.max(a.exportedAt, b.exportedAt),
    accountEmail: a.accountEmail,
    conversations,
  })
}

// ---------------------------------------------------------------------------
// File naming
// ---------------------------------------------------------------------------

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** e.g. `vucall-backup-20261214-2343.vcbk` (local time of `date`). */
export function backupFileName(date: Date = new Date()): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    fail('backupFileName: tanggal tidak valid')
  }
  const ymd = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`
  const hm = `${pad2(date.getHours())}${pad2(date.getMinutes())}`
  return `${BACKUP_FILE_PREFIX}${ymd}-${hm}${BACKUP_FILE_EXTENSION}`
}

const BACKUP_FILE_NAME_RE = /^vucall-backup-\d{8}-\d{4}\.vcbk$/

export function isBackupFileName(name: string): boolean {
  return typeof name === 'string' && BACKUP_FILE_NAME_RE.test(name)
}

// ---------------------------------------------------------------------------
// Encryption envelope (delegates to ./crypto, Rust/WASM core)
// ---------------------------------------------------------------------------

interface BackupCrypto {
  encryptBackup(passphrase: string, plaintext: Uint8Array): Promise<Uint8Array>
  decryptBackup(passphrase: string, envelope: Uint8Array): Promise<Uint8Array>
}

let cryptoPromise: Promise<BackupCrypto> | null = null

function loadCrypto(): Promise<BackupCrypto> {
  if (!cryptoPromise) {
    cryptoPromise = (async () => {
      try {
        // @ts-ignore -- ./crypto is provided by the Rust/WASM crypto worker;
        // the cast pins the agreed API until that module lands.
        const mod = await import('./crypto')
        return mod as BackupCrypto
      } catch (err) {
        cryptoPromise = null // allow a later retry once the module exists
        throw new BackupFormatError(
          'Modul kripto backup (src/lib/crypto.ts) gagal dimuat, ' +
            'jadi backup terenkripsi belum bisa dibuat/dibuka. ' +
            `(${err instanceof Error ? err.message : String(err)})`,
        )
      }
    })()
  }
  return cryptoPromise
}

function assertPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    fail(`passphrase backup minimal ${MIN_PASSPHRASE_LENGTH} karakter`)
  }
}

/**
 * Serialize + encrypt a payload with a key derived from `passphrase`.
 * The returned envelope is the only thing that may leave the device.
 * If the passphrase is lost, the backup cannot be opened — by design there
 * is no recovery path.
 */
export async function createEncryptedBackup(
  passphrase: string,
  payload: BackupPayload,
): Promise<EncryptedBackupBytes> {
  assertPassphrase(passphrase)
  const plaintext = serializeBackup(payload)
  const crypto = await loadCrypto()
  let envelope: Uint8Array
  try {
    envelope = await crypto.encryptBackup(passphrase, plaintext)
  } catch (err) {
    throw new BackupFormatError(
      `Gagal mengenkripsi backup: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (!(envelope instanceof Uint8Array) || envelope.length === 0) {
    fail('enkripsi backup menghasilkan envelope kosong/tidak valid')
  }
  if (envelope.length > MAX_ENCRYPTED_BACKUP_BYTES) {
    fail(`backup terenkripsi melebihi batas ${MAX_ENCRYPTED_BACKUP_BYTES} byte`)
  }
  return envelope as EncryptedBackupBytes
}

/**
 * Decrypt + validate an envelope. A wrong passphrase or a tampered file
 * surfaces as an error from the crypto layer or from format validation —
 * never as silently garbled history.
 */
export async function restoreEncryptedBackup(
  passphrase: string,
  envelope: Uint8Array,
): Promise<BackupPayload> {
  assertPassphrase(passphrase)
  if (!(envelope instanceof Uint8Array) || envelope.length === 0) {
    fail('backup: envelope kosong/tidak valid')
  }
  if (envelope.length > MAX_ENCRYPTED_BACKUP_BYTES) {
    fail(`backup: envelope ${envelope.length} byte melebihi batas ${MAX_ENCRYPTED_BACKUP_BYTES} byte`)
  }
  const crypto = await loadCrypto()
  let plaintext: Uint8Array
  try {
    plaintext = await crypto.decryptBackup(passphrase, envelope)
  } catch (err) {
    if (err instanceof BackupFormatError) throw err
    throw new BackupFormatError(
      'Gagal membuka backup — passphrase salah atau file rusak/termodifikasi. ' +
        `(${err instanceof Error ? err.message : String(err)})`,
    )
  }
  return parseBackup(plaintext)
}

// ---------------------------------------------------------------------------
// Local file export / import (works without Google Drive configured)
// ---------------------------------------------------------------------------

function assertEncryptedEnvelope(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    fail('backup: envelope kosong/tidak valid')
  }
  if (bytes.length > MAX_ENCRYPTED_BACKUP_BYTES) {
    fail(`backup: envelope ${bytes.length} byte melebihi batas ${MAX_ENCRYPTED_BACKUP_BYTES} byte`)
  }
  // Safety net: a serialized plaintext payload must never be treated as an
  // encrypted backup file (export or import).
  const head = new TextDecoder().decode(bytes.subarray(0, 10))
  if (head.startsWith('{"version"')) {
    fail('backup: file terlihat seperti plaintext JSON, bukan backup terenkripsi')
  }
}

/**
 * Download an encrypted backup envelope as a `.vcbk` file. Only bytes from
 * createEncryptedBackup() may be passed; plaintext-looking data is refused.
 */
export function downloadEncryptedBackupFile(
  encryptedBytes: EncryptedBackupBytes,
  filename: string = backupFileName(),
): void {
  assertEncryptedEnvelope(encryptedBytes)
  if (!isBackupFileName(filename)) fail(`nama file backup tidak valid: ${filename}`)
  const blob = new Blob([encryptedBytes as BlobPart], { type: 'application/octet-stream' })
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    // Revoke after the click has been dispatched; the download keeps its
    // own reference in every supported browser.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}

/**
 * Read and validate a user-picked backup file before decryption: size cap,
 * non-empty, and not plaintext JSON. The `.vcbk` name is expected but a
 * renamed file is still accepted — the envelope itself is authenticated by
 * decryptBackup(), so the name is not a security boundary.
 */
export async function readEncryptedBackupFile(
  file: Pick<File, 'size' | 'arrayBuffer'>,
): Promise<EncryptedBackupBytes> {
  if (!file || typeof file.size !== 'number' || file.size === 0) {
    fail('backup: file kosong/tidak valid')
  }
  if (file.size > MAX_ENCRYPTED_BACKUP_BYTES) {
    fail(`backup: file ${file.size} byte melebihi batas ${MAX_ENCRYPTED_BACKUP_BYTES} byte`)
  }
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.length !== file.size) fail('backup: file berubah saat dibaca, coba lagi')
  assertEncryptedEnvelope(bytes)
  return bytes as EncryptedBackupBytes
}
