// Standalone tests for the pure backup format logic in src/lib/backup.ts.
//
// Run:  node --experimental-strip-types tests/backup-format.test.mjs
// (Node >= 22.6; on Node 24 type stripping is on by default, the flag is
// accepted either way.)
//
// These tests intentionally do NOT depend on src/lib/crypto.ts: backup.ts
// loads the crypto module lazily, so serialize/parse/merge/validation can be
// exercised without the Rust/WASM core. The encrypt/decrypt round-trip is
// covered by the crypto worker's own tests; here we only assert that the
// passphrase/envelope guards fire *before* any crypto is attempted.

import assert from 'node:assert/strict'
import {
  BackupFormatError,
  MAX_BACKUP_BYTES,
  MAX_ENCRYPTED_BACKUP_BYTES,
  MAX_MESSAGE_TEXT_LENGTH,
  backupFileName,
  createEncryptedBackup,
  isBackupFileName,
  mergeBackup,
  parseBackup,
  readEncryptedBackupFile,
  restoreEncryptedBackup,
  serializeBackup,
} from '../src/lib/backup.ts'

let assertions = 0
function check(fn) {
  assertions++
  fn()
}
function checkThrows(fn, pattern) {
  assertions++
  assert.throws(fn, (err) => err instanceof BackupFormatError && pattern.test(err.message))
}
async function checkRejects(promise, pattern) {
  assertions++
  await assert.rejects(promise, (err) => err instanceof BackupFormatError && pattern.test(err.message))
}

const payload = {
  version: 1,
  exportedAt: 1_765_000_000_000,
  accountEmail: 'imi@example.com',
  conversations: [
    {
      contactId: 'budi',
      contactEmail: 'budi@example.com',
      messages: [
        { id: 'm2', from: 'peer', text: 'halo juga 👋', ts: 1_765_000_100_000 },
        { id: 'm1', from: 'me', text: 'halo', ts: 1_765_000_000_000 },
      ],
    },
    { contactId: 'ani', messages: [{ id: 'a1', from: 'me', text: '', ts: 1_765_000_050_000 }] },
  ],
}

// --- serialize / parse round-trip (normalized: sorted conv + messages) ---
const bytes = serializeBackup(payload)
check(() => assert.ok(bytes instanceof Uint8Array && bytes.length > 0))
const parsed = parseBackup(bytes)
check(() => assert.equal(parsed.version, 1))
check(() => assert.equal(parsed.accountEmail, 'imi@example.com'))
check(() => assert.deepEqual(parsed.conversations.map((c) => c.contactId), ['ani', 'budi']))
check(() =>
  assert.deepEqual(parsed.conversations[1].messages.map((m) => m.id), ['m1', 'm2']),
)
check(() => assert.equal(parsed.conversations[1].messages[1].text, 'halo juga 👋'))
check(() => assert.equal(parsed.conversations[0].contactEmail, undefined))
// Round-trip is stable.
check(() => assert.deepEqual(parseBackup(serializeBackup(parsed)), parsed))

// --- file naming ---
check(() => assert.equal(backupFileName(new Date(2026, 11, 14, 23, 43)), 'vucall-backup-20261214-2343.vcbk'))
check(() => assert.equal(backupFileName(new Date(2026, 0, 5, 3, 7)), 'vucall-backup-20260105-0307.vcbk'))
check(() => assert.ok(isBackupFileName('vucall-backup-20261214-2343.vcbk')))
check(() => assert.ok(!isBackupFileName('vucall-backup-20261214-2343.json')))
check(() => assert.ok(!isBackupFileName('backup-20261214-2343.vcbk')))
check(() => assert.ok(!isBackupFileName('../vucall-backup-20261214-2343.vcbk')))
checkThrows(() => backupFileName(new Date('bukan tanggal')), /tanggal tidak valid/)

// --- parse rejects corrupt / hostile payloads ---
const enc = (obj) => new TextEncoder().encode(JSON.stringify(obj))
checkThrows(() => parseBackup(new Uint8Array(0)), /file kosong/)
checkThrows(() => parseBackup(new TextEncoder().encode('bukan json')), /bukan JSON/)
checkThrows(() => parseBackup(new Uint8Array([0xff, 0xfe, 0xfd])), /bukan UTF-8/)
checkThrows(() => parseBackup(enc([1, 2, 3])), /harus berupa objek/)
checkThrows(() => parseBackup(enc({ ...payload, version: 2 })), /versi 2 tidak didukung/)
checkThrows(() => parseBackup(enc({ ...payload, version: '1' })), /tidak didukung/)
checkThrows(() => parseBackup(enc({ version: 1, exportedAt: 1, accountEmail: 'a@b.c' })), /conversations.*tidak ada/)
checkThrows(() => parseBackup(enc({ ...payload, extra: true })), /field tidak dikenal "extra"/)
checkThrows(() => parseBackup(enc({ ...payload, exportedAt: 'kemarin' })), /exportedAt/)
checkThrows(() => parseBackup(enc({ ...payload, exportedAt: -5 })), /di luar rentang/)
checkThrows(() => parseBackup(enc({ ...payload, accountEmail: 'bukan-email' })), /accountEmail/)
checkThrows(() => parseBackup(enc({ ...payload, conversations: {} })), /conversations: harus array/)

const withConv = (conv) => enc({ ...payload, conversations: [conv] })
checkThrows(() => parseBackup(withConv({ contactId: '', messages: [] })), /contactId/)
checkThrows(() => parseBackup(withConv({ contactId: 'x', messages: 'halo' })), /messages: harus array/)
checkThrows(
  () => parseBackup(withConv({ contactId: 'x', messages: [{ id: 'm', from: 'admin', text: 'hi', ts: 1 }] })),
  /harus "me" atau "peer"/,
)
checkThrows(
  () => parseBackup(withConv({ contactId: 'x', messages: [{ id: 'm', from: 'me', text: 42, ts: 1 }] })),
  /text: harus string/,
)
checkThrows(
  () =>
    parseBackup(
      withConv({
        contactId: 'x',
        messages: [{ id: 'm', from: 'me', text: 'a'.repeat(MAX_MESSAGE_TEXT_LENGTH + 1), ts: 1 }],
      }),
    ),
  /text: melebihi batas/,
)
checkThrows(
  () => parseBackup(withConv({ contactId: 'x', messages: [{ id: 'm', from: 'me', text: 'hi', ts: '1' }] })),
  /ts: harus angka/,
)
checkThrows(
  () =>
    parseBackup(
      withConv({
        contactId: 'x',
        messages: [
          { id: 'm', from: 'me', text: 'satu', ts: 1 },
          { id: 'm', from: 'peer', text: 'dua', ts: 2 },
        ],
      }),
    ),
  /id pesan duplikat/,
)
checkThrows(
  () =>
    parseBackup(
      enc({
        ...payload,
        conversations: [
          { contactId: 'x', messages: [] },
          { contactId: 'x', messages: [] },
        ],
      }),
    ),
  /contactId duplikat/,
)
checkThrows(
  () => parseBackup(withConv({ contactId: 'x', contactEmail: 'rusak', messages: [] })),
  /contactEmail/,
)
// Oversized blob rejected before any JSON parsing happens.
checkThrows(() => parseBackup(new Uint8Array(MAX_BACKUP_BYTES + 1)), /melebihi batas/)

// --- serialize validates too (never emit a payload parse would reject) ---
checkThrows(() => serializeBackup({ ...payload, version: 2 }), /tidak didukung/)
checkThrows(() => serializeBackup(null), /harus berupa objek/)

// --- merge: dedupe, union, sort, conflict, account guard ---
const local = {
  version: 1,
  exportedAt: 2_000,
  accountEmail: 'imi@example.com',
  conversations: [
    {
      contactId: 'budi',
      messages: [
        { id: 'm1', from: 'me', text: 'halo', ts: 1_000 },
        { id: 'm2', from: 'peer', text: 'versi lama', ts: 2_000 },
      ],
    },
  ],
}
const incoming = {
  version: 1,
  exportedAt: 3_000,
  accountEmail: 'IMI@example.com',
  conversations: [
    {
      contactId: 'budi',
      contactEmail: 'budi@example.com',
      messages: [
        { id: 'm1', from: 'me', text: 'halo', ts: 1_000 }, // duplicate
        { id: 'm2', from: 'peer', text: 'versi baru', ts: 2_500 }, // conflict, later ts wins
        { id: 'm3', from: 'me', text: 'dari perangkat lain', ts: 1_500 },
      ],
    },
    { contactId: 'ani', messages: [{ id: 'a1', from: 'peer', text: 'hai', ts: 500 }] },
  ],
}
const merged = mergeBackup(local, incoming)
check(() => assert.equal(merged.exportedAt, 3_000))
check(() => assert.equal(merged.accountEmail, 'imi@example.com'))
check(() => assert.deepEqual(merged.conversations.map((c) => c.contactId), ['ani', 'budi']))
const budi = merged.conversations[1]
check(() => assert.deepEqual(budi.messages.map((m) => m.id), ['m1', 'm3', 'm2']))
check(() => assert.equal(budi.messages.find((m) => m.id === 'm2').text, 'versi baru'))
check(() => assert.equal(budi.contactEmail, 'budi@example.com'))
// Inputs not mutated.
check(() => assert.equal(local.conversations[0].messages.length, 2))
check(() => assert.equal(incoming.conversations[0].messages.length, 3))
// Merging a payload with itself is a no-op (idempotent restore).
check(() => assert.deepEqual(mergeBackup(merged, merged), merged))
checkThrows(
  () => mergeBackup(local, { ...incoming, accountEmail: 'orang-lain@example.com' }),
  /akun tidak sama/,
)

// --- crypto guards fire before ./crypto is even loaded ---
await checkRejects(createEncryptedBackup('pendek', payload), /minimal 8 karakter/)
await checkRejects(restoreEncryptedBackup('pendek', new Uint8Array([1, 2, 3])), /minimal 8 karakter/)
await checkRejects(restoreEncryptedBackup('passphrase-cukup-panjang', new Uint8Array(0)), /envelope kosong/)
await checkRejects(
  restoreEncryptedBackup('passphrase-cukup-panjang', new Uint8Array(MAX_ENCRYPTED_BACKUP_BYTES + 1)),
  /melebihi batas/,
)

// --- local file import validation (export/import without Drive) ---
const fakeFile = (bytes) => ({
  size: bytes.length,
  arrayBuffer: async () => bytes.slice().buffer,
})
const envelope = new Uint8Array([0x56, 0x43, 0x42, 0x4b, 1, 2, 3, 4])
check(() => assert.ok(envelope.length > 0))
const readBack = await readEncryptedBackupFile(fakeFile(envelope))
assertions++
assert.deepEqual([...readBack], [...envelope])
await checkRejects(readEncryptedBackupFile(fakeFile(new Uint8Array(0))), /file kosong/)
await checkRejects(
  readEncryptedBackupFile(fakeFile(serializeBackup(payload))),
  /plaintext JSON/,
)
await checkRejects(
  readEncryptedBackupFile({
    size: MAX_ENCRYPTED_BACKUP_BYTES + 1,
    arrayBuffer: async () => new ArrayBuffer(0),
  }),
  /melebihi batas/,
)

console.log(`backup-format: ${assertions} assertions passed`)
