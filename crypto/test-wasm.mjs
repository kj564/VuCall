// Node test for the raw WASM ABI (no wasm-bindgen, no TypeScript wrapper).
//
// Usage: node crypto/test-wasm.mjs [path-to-vucall_crypto.wasm]
// Default path: ../public/crypto/vucall_crypto.wasm relative to this file.
//
// Exercises: keygen, encrypt/decrypt both directions, wrong key, tampered
// ciphertext, small-order key rejection, Argon2id backup round-trip with
// the shipped default parameters (timed), wrong passphrase, fingerprint,
// and the error-message exports. Exits non-zero on the first failure.

import { readFileSync } from 'node:fs'
import { randomFillSync } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const wasmPath = process.argv[2] ?? join(here, '..', 'public', 'crypto', 'vucall_crypto.wasm')
const bytes = readFileSync(wasmPath)

let memory = null
const { instance } = await WebAssembly.instantiate(bytes, {
  env: {
    // Host RNG import required by the module. In the browser the
    // TypeScript wrapper backs this with crypto.getRandomValues.
    vc_host_random(ptr, len) {
      randomFillSync(new Uint8Array(memory.buffer, ptr, len))
      return 0
    },
  },
})
const ex = instance.exports
memory = ex.memory

let passed = 0
function check(name, cond) {
  if (!cond) {
    console.error(`FAIL: ${name}`)
    process.exit(1)
  }
  passed++
  console.log(`ok: ${name}`)
}

// --- memory helpers mirroring src/lib/crypto.ts ---------------------------
function alloc(data) {
  const ptr = ex.vc_alloc(data.length)
  if (data.length > 0 && ptr === 0) throw new Error('vc_alloc failed')
  if (data.length > 0) new Uint8Array(memory.buffer, ptr, data.length).set(data)
  return ptr
}
function read(ptr, len) {
  return new Uint8Array(memory.buffer, ptr, len).slice() // copy out before free
}
function free(ptr, len) {
  if (ptr !== 0) ex.vc_dealloc(ptr, len)
}
function withBufs(datas, fn) {
  const ptrs = datas.map(alloc)
  try {
    return fn(...ptrs)
  } finally {
    ptrs.forEach((p, i) => free(p, datas[i].length))
  }
}
function errorMessage(code) {
  const cap = 128
  const ptr = ex.vc_alloc(cap)
  try {
    const len = ex.vc_error_message(code, ptr, cap)
    return new TextDecoder().decode(read(ptr, Math.min(len, cap)))
  } finally {
    free(ptr, cap)
  }
}

// --- basics ---------------------------------------------------------------
check('vc_version() === 1', ex.vc_version() === 1)
check('vc_msg_overhead() === 61', ex.vc_msg_overhead() === 61)
check('vc_backup_overhead() === 61', ex.vc_backup_overhead() === 61)

function keygen() {
  const privPtr = ex.vc_alloc(32)
  const pubPtr = ex.vc_alloc(32)
  try {
    const rc = ex.vc_keygen(privPtr, pubPtr)
    if (rc !== 0) throw new Error(`vc_keygen rc=${rc} ${errorMessage(rc)}`)
    return { privateKey: read(privPtr, 32), publicKey: read(pubPtr, 32) }
  } finally {
    free(privPtr, 32)
    free(pubPtr, 32)
  }
}

const alice = keygen()
const bob = keygen()
const carol = keygen()
check('keygen: distinct public keys', Buffer.compare(alice.publicKey, bob.publicKey) !== 0)
check('keygen: keys are 32 bytes', alice.privateKey.length === 32 && alice.publicKey.length === 32)

// public_from_private agrees with keygen
{
  const out = withBufs([alice.privateKey, new Uint8Array(32)], (priv, outPtr) => {
    const rc = ex.vc_public_from_private(priv, outPtr)
    return rc === 0 ? read(outPtr, 32) : null
  })
  check('vc_public_from_private matches keygen', out !== null && Buffer.compare(out, alice.publicKey) === 0)
}

// fingerprint: 16 bytes, deterministic, distinct
function fingerprint(pub) {
  return withBufs([pub, new Uint8Array(16)], (pubPtr, outPtr) => {
    const rc = ex.vc_fingerprint(pubPtr, outPtr)
    if (rc !== 0) throw new Error(`vc_fingerprint rc=${rc}`)
    return read(outPtr, 16)
  })
}
check(
  'fingerprint deterministic + distinct',
  Buffer.compare(fingerprint(alice.publicKey), fingerprint(alice.publicKey)) === 0 &&
    Buffer.compare(fingerprint(alice.publicKey), fingerprint(bob.publicKey)) !== 0,
)

// --- message encrypt/decrypt ----------------------------------------------
function encrypt(me, theirPub, plaintext) {
  const pt = new TextEncoder().encode(plaintext)
  const outCap = pt.length + ex.vc_msg_overhead()
  return withBufs([me.privateKey, me.publicKey, theirPub, pt, new Uint8Array(outCap)],
    (priv, pub, their, ptPtr, outPtr) => {
      const n = ex.vc_encrypt(priv, pub, their, ptPtr, pt.length, outPtr, outCap)
      return n < 0 ? n : read(outPtr, n)
    })
}
function decrypt(me, theirPub, envelope) {
  const outCap = Math.max(envelope.length - ex.vc_msg_overhead(), 0)
  return withBufs([me.privateKey, me.publicKey, theirPub, envelope, new Uint8Array(outCap)],
    (priv, pub, their, envPtr, outPtr) => {
      const n = ex.vc_decrypt(priv, pub, their, envPtr, envelope.length, outPtr, outCap)
      return n < 0 ? n : new TextDecoder().decode(read(outPtr, n))
    })
}

const envAB = encrypt(alice, bob.publicKey, 'halo Bob, ini pesan rahasia 🔐')
check('encrypt A->B returns envelope', envAB instanceof Uint8Array)
check('envelope version byte 0x01', envAB[0] === 0x01)
check('decrypt B reads A->B', decrypt(bob, alice.publicKey, envAB) === 'halo Bob, ini pesan rahasia 🔐')

const envBA = encrypt(bob, alice.publicKey, 'balasan dari Bob')
check('decrypt A reads B->A', decrypt(alice, bob.publicKey, envBA) === 'balasan dari Bob')

const wrongKey = decrypt(carol, alice.publicKey, envAB)
check(`wrong recipient key rejected (rc=${wrongKey}: ${errorMessage(wrongKey)})`, wrongKey === -8)

const tampered = Uint8Array.from(envAB)
tampered[tampered.length - 1] ^= 0x01
const tamperRc = decrypt(bob, alice.publicKey, tampered)
check(`tampered ciphertext rejected (rc=${tamperRc})`, tamperRc === -8)

const smallOrder = encrypt(alice, new Uint8Array(32), 'x')
check(`small-order recipient key rejected (rc=${smallOrder}: ${errorMessage(smallOrder)})`, smallOrder === -6)

check('empty plaintext round-trip', decrypt(bob, alice.publicKey, encrypt(alice, bob.publicKey, '')) === '')

// too-small output buffer is a clean error, not a trap
{
  const pt = new TextEncoder().encode('hello')
  const rc = withBufs([alice.privateKey, alice.publicKey, bob.publicKey, pt, new Uint8Array(10)],
    (priv, pub, their, ptPtr, outPtr) => ex.vc_encrypt(priv, pub, their, ptPtr, pt.length, outPtr, 10))
  check(`small output buffer rejected (rc=${rc}: ${errorMessage(rc)})`, rc === -9)
  check('vc_last_error_code tracks last error', ex.vc_last_error_code() === -9)
  check('vc_last_error_len > 0', ex.vc_last_error_len() > 0)
}

// --- backup (Argon2id, shipped default params: 64 MiB, t=3, p=1) ---------
function backupEncrypt(passphrase, plaintext) {
  const pass = new TextEncoder().encode(passphrase)
  const outCap = plaintext.length + ex.vc_backup_overhead()
  return withBufs([pass, plaintext, new Uint8Array(outCap)], (passPtr, ptPtr, outPtr) => {
    const n = ex.vc_backup_encrypt(passPtr, pass.length, ptPtr, plaintext.length, outPtr, outCap)
    return n < 0 ? n : read(outPtr, n)
  })
}
function backupDecrypt(passphrase, envelope) {
  const pass = new TextEncoder().encode(passphrase)
  const outCap = Math.max(envelope.length - ex.vc_backup_overhead(), 0)
  return withBufs([pass, envelope, new Uint8Array(outCap)], (passPtr, envPtr, outPtr) => {
    const n = ex.vc_backup_decrypt(passPtr, pass.length, envPtr, envelope.length, outPtr, outCap)
    return n < 0 ? n : read(outPtr, n)
  })
}

let t0 = performance.now()
const wrapped = backupEncrypt('passphrase-akun-saya', bob.privateKey)
const encMs = performance.now() - t0
check('backup encrypt returns envelope', wrapped instanceof Uint8Array)
check('backup magic VCBK1', new TextDecoder().decode(wrapped.slice(0, 5)) === 'VCBK1')

t0 = performance.now()
const restored = backupDecrypt('passphrase-akun-saya', wrapped)
const decMs = performance.now() - t0
check(
  'backup decrypt restores private key',
  restored instanceof Uint8Array && Buffer.compare(restored, bob.privateKey) === 0,
)
console.log(`info: Argon2id default params in WASM/Node: encrypt ${encMs.toFixed(0)} ms, decrypt ${decMs.toFixed(0)} ms`)

const wrongPass = backupDecrypt('passphrase-salah', wrapped)
check(`wrong passphrase rejected (rc=${wrongPass}: ${errorMessage(wrongPass)})`, wrongPass === -8)

const badMagic = Uint8Array.from(wrapped)
badMagic[0] = 0x58
check('bad backup magic rejected', backupDecrypt('passphrase-akun-saya', badMagic) === -4)

// restored key really decrypts
const bobRestored = { privateKey: restored, publicKey: bob.publicKey }
check('restored key decrypts A->B', decrypt(bobRestored, alice.publicKey, envAB) === 'halo Bob, ini pesan rahasia 🔐')

console.log(`\nAll ${passed} checks passed. wasm=${wasmPath} (${bytes.length} bytes)`)
