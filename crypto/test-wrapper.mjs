// End-to-end test of the TypeScript wrapper (src/lib/crypto.ts) in Node.
//
// Usage: node crypto/test-wrapper.mjs
// Requires Node >= 23 (native TypeScript type-stripping) to import the
// .ts wrapper directly. For older Node, use crypto/test-wasm.mjs, which
// tests the same WASM module through the raw ABI.
//
// The wrapper normally fetches the module over HTTP; here the bytes are
// passed via the wasmBytes option instead.

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const wasmBytes = readFileSync(join(here, '..', 'public', 'crypto', 'vucall_crypto.wasm'))

const crypto = await import(join(here, '..', 'src', 'lib', 'crypto.ts'))
const {
  initCrypto, isCryptoInitialized, generateIdentity, publicFromPrivate,
  encryptMessage, decryptMessage, encryptBackup, decryptBackup,
  wrapPrivateKey, unwrapPrivateKey, fingerprint, toB64, fromB64, CryptoError,
} = crypto

let passed = 0
function check(name, cond) {
  if (!cond) {
    console.error(`FAIL: ${name}`)
    process.exit(1)
  }
  passed++
  console.log(`ok: ${name}`)
}
async function checkThrows(name, fn, code) {
  try {
    await fn()
  } catch (e) {
    check(`${name} (threw ${e.name} code=${e.code}: ${e.message})`,
      e instanceof CryptoError && (code === undefined || e.code === code))
    return
  }
  check(name, false)
}

check('not initialized before initCrypto', !isCryptoInitialized())
await initCrypto({ wasmBytes })
check('initialized after initCrypto', isCryptoInitialized())
await initCrypto({ basePath: '/ignored-second-call' }) // idempotent

const alice = generateIdentity()
const bob = generateIdentity()
check('generateIdentity: 32-byte keys',
  alice.privateKey.length === 32 && alice.publicKey.length === 32)
check('publicFromPrivate matches',
  Buffer.compare(publicFromPrivate(alice.privateKey), alice.publicKey) === 0)

const fp = fingerprint(alice.publicKey)
console.log(`info: alice fingerprint ${fp}`)
check('fingerprint format: 8 groups of 4 uppercase hex',
  /^([0-9A-F]{4} ){7}[0-9A-F]{4}$/.test(fp))
check('fingerprints differ per key', fp !== fingerprint(bob.publicKey))

const envelope = await encryptMessage(alice.privateKey, alice.publicKey, bob.publicKey, 'halo Bob 🔐')
check('encryptMessage envelope overhead 61', envelope.length === 61 + new TextEncoder().encode('halo Bob 🔐').length)
check('decryptMessage round-trip',
  (await decryptMessage(bob.privateKey, bob.publicKey, alice.publicKey, envelope)) === 'halo Bob 🔐')

// base64 transport round-trip, as the chat channel would carry it
const wire = toB64(envelope)
check('toB64/fromB64 round-trip + decrypt',
  (await decryptMessage(bob.privateKey, bob.publicKey, alice.publicKey, fromB64(wire))) === 'halo Bob 🔐')

const carol = generateIdentity()
await checkThrows('wrong recipient throws CryptoError -8',
  () => decryptMessage(carol.privateKey, carol.publicKey, alice.publicKey, envelope), -8)

const tampered = Uint8Array.from(envelope)
tampered[50] ^= 0x01
await checkThrows('tampered envelope throws CryptoError -8',
  () => decryptMessage(bob.privateKey, bob.publicKey, alice.publicKey, tampered), -8)

// backup + private-key wrap
const backup = await encryptBackup('passphrase saya', new TextEncoder().encode('data backup'))
check('backup round-trip',
  new TextDecoder().decode(await decryptBackup('passphrase saya', backup)) === 'data backup')
await checkThrows('wrong backup passphrase throws CryptoError -8',
  () => decryptBackup('salah', backup), -8)

const wrapped = await wrapPrivateKey('pw akun', bob.privateKey)
const restored = await unwrapPrivateKey('pw akun', wrapped)
check('wrap/unwrap private key round-trip', Buffer.compare(restored, bob.privateKey) === 0)
check('restored key decrypts message',
  (await decryptMessage(restored, bob.publicKey, alice.publicKey, envelope)) === 'halo Bob 🔐')

console.log(`\nAll ${passed} wrapper checks passed.`)
