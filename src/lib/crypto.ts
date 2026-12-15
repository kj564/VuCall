'use client'

/**
 * VuCall end-to-end encryption wrapper.
 *
 * Thin TypeScript layer over the Rust crypto core compiled to WebAssembly
 * (`crypto/` in this repo, raw C ABI, no wasm-bindgen). The module is
 * served as a static file from `public/crypto/vucall_crypto.wasm`.
 *
 * Usage:
 *   await initCrypto({ basePath: process.env.NEXT_PUBLIC_BASE_PATH ?? '' })
 *   const me = generateIdentity()
 *   const envelope = await encryptMessage(me.privateKey, me.publicKey, theirPub, 'halo')
 *   const text = await decryptMessage(me.privateKey, me.publicKey, theirPub, envelope)
 *
 * Design summary (full details + trade-offs in crypto/README.md):
 * - Identity: X25519 keypair per account; private key stays on-device,
 *   optionally wrapped at rest with wrapPrivateKey(passphrase, ...).
 * - Messages: per-message ephemeral X25519 + identity DH ("X3DH-lite"),
 *   HKDF-SHA256, ChaCha20-Poly1305. NOT the Double Ratchet: no ratcheting
 *   or post-compromise healing. A server that substitutes public keys can
 *   MITM unless users compare fingerprint() out of band.
 * - Backup: Argon2id (64 MiB, t=3, p=1) + ChaCha20-Poly1305. Expect ~1s
 *   per backup encrypt/decrypt; it runs synchronously in WASM and will
 *   block the main thread for that long (consider a Web Worker in UI code
 *   if that matters).
 *
 * All functions except initCrypto/toB64/fromB64 require initCrypto() to
 * have completed first and throw otherwise.
 */

export interface Identity {
  privateKey: Uint8Array // 32 bytes — secret, keep on-device
  publicKey: Uint8Array // 32 bytes — safe to publish
}

export interface InitCryptoOptions {
  /**
   * URL prefix the app is served under (Next.js basePath), e.g. '/vucall'
   * on GitHub Pages project sites. The module is fetched from
   * `${basePath}/crypto/vucall_crypto.wasm`. Default: ''.
   */
  basePath?: string
  /** Explicit WASM URL, overrides basePath. */
  wasmUrl?: string
  /** Preloaded WASM bytes (tests / non-fetch environments). Overrides URL. */
  wasmBytes?: ArrayBuffer | Uint8Array
}

/** Error thrown for failures reported by the WASM core. `code` is the
 *  stable negative ABI error code documented in crypto/README.md. */
export class CryptoError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.name = 'CryptoError'
    this.code = code
  }
}

interface WasmExports {
  memory: WebAssembly.Memory
  vc_alloc(len: number): number
  vc_dealloc(ptr: number, len: number): void
  vc_version(): number
  vc_msg_overhead(): number
  vc_backup_overhead(): number
  vc_last_error_code(): number
  vc_last_error_len(): number
  vc_error_message(code: number, out: number, outCap: number): number
  vc_keygen(outPriv: number, outPub: number): number
  vc_public_from_private(priv: number, outPub: number): number
  vc_fingerprint(pub: number, out: number): number
  vc_encrypt(
    myPriv: number, myPub: number, theirPub: number,
    pt: number, ptLen: number, out: number, outCap: number,
  ): number
  vc_decrypt(
    myPriv: number, myPub: number, theirPub: number,
    envelope: number, envLen: number, out: number, outCap: number,
  ): number
  vc_backup_encrypt(
    passphrase: number, passLen: number,
    pt: number, ptLen: number, out: number, outCap: number,
  ): number
  vc_backup_decrypt(
    passphrase: number, passLen: number,
    envelope: number, envLen: number, out: number, outCap: number,
  ): number
}

const KEY_LEN = 32
const FINGERPRINT_LEN = 16

let wasm: WasmExports | null = null
let memory: WebAssembly.Memory | null = null
let initPromise: Promise<void> | null = null

/**
 * Load and instantiate the WASM crypto module. Idempotent: the first
 * call wins, later calls return the same promise.
 */
export function initCrypto(options: InitCryptoOptions = {}): Promise<void> {
  if (initPromise) return initPromise
  initPromise = (async () => {
    let bytes: BufferSource
    if (options.wasmBytes) {
      bytes = options.wasmBytes as BufferSource
    } else {
      const url = options.wasmUrl ?? `${options.basePath ?? ''}/crypto/vucall_crypto.wasm`
      const response = await fetch(url)
      if (!response.ok) {
        throw new Error(`failed to load crypto module from ${url}: HTTP ${response.status}`)
      }
      bytes = await response.arrayBuffer()
    }
    const { instance } = await WebAssembly.instantiate(bytes, {
      env: {
        // The module's only import: fill WASM memory with CSPRNG bytes.
        // crypto.getRandomValues accepts at most 65536 bytes per call.
        vc_host_random(ptr: number, len: number): number {
          if (!memory) return -1
          try {
            let offset = 0
            while (offset < len) {
              const chunk = Math.min(len - offset, 65536)
              // Fresh view each chunk: memory.buffer detaches on growth.
              crypto.getRandomValues(new Uint8Array(memory.buffer, ptr + offset, chunk))
              offset += chunk
            }
            return 0
          } catch {
            return -1
          }
        },
      },
    })
    wasm = instance.exports as unknown as WasmExports
    memory = wasm.memory
    if (wasm.vc_version() !== 1) {
      const v = wasm.vc_version()
      wasm = null
      memory = null
      throw new Error(`unsupported vucall_crypto ABI version: ${v}`)
    }
  })()
  // Allow retry after a failed load (e.g. transient network error).
  initPromise.catch(() => {
    initPromise = null
  })
  return initPromise
}

export function isCryptoInitialized(): boolean {
  return wasm !== null
}

/**
 * Akses ekspor inti Rust untuk modul lazy `rust-core.ts` (motion,
 * signaling, kualitas, pencarian). Mengembalikan null sebelum WASM
 * dimuat agar shell awal tidak perlu menunggu inti untuk tampil.
 */
export function getCoreExports(): Record<string, unknown> | null {
  return wasm as unknown as Record<string, unknown> | null
}

export function getCoreMemory(): WebAssembly.Memory | null {
  return memory
}

function ensureInit(): WasmExports {
  if (!wasm || !memory) {
    throw new Error('crypto module not initialized: await initCrypto() first')
  }
  return wasm
}

function errorFromCode(ex: WasmExports, code: number): CryptoError {
  const cap = 256
  const ptr = ex.vc_alloc(cap)
  let message = `crypto error ${code}`
  if (ptr !== 0) {
    try {
      const len = ex.vc_error_message(code, ptr, cap)
      if (len > 0 && memory) {
        message = new TextDecoder().decode(
          new Uint8Array(memory.buffer, ptr, Math.min(len, cap)).slice(),
        )
      }
    } finally {
      ex.vc_dealloc(ptr, cap)
    }
  }
  return new CryptoError(code, message)
}

/** Copy `data` into WASM memory; returns pointer (0 for empty input). */
function allocCopy(ex: WasmExports, data: Uint8Array): number {
  if (data.length === 0) return 0
  const ptr = ex.vc_alloc(data.length)
  if (ptr === 0 || !memory) throw new Error('crypto module out of memory')
  new Uint8Array(memory.buffer, ptr, data.length).set(data)
  return ptr
}

function allocEmpty(ex: WasmExports, len: number): number {
  if (len === 0) return 0
  const ptr = ex.vc_alloc(len)
  if (ptr === 0) throw new Error('crypto module out of memory')
  return ptr
}

/** Copy bytes out of WASM memory (must happen before freeing the buffer). */
function readCopy(ptr: number, len: number): Uint8Array {
  if (len === 0) return new Uint8Array(0)
  if (!memory) throw new Error('crypto module not initialized')
  return new Uint8Array(memory.buffer, ptr, len).slice()
}

function freeBuffer(ex: WasmExports, ptr: number, len: number, wipe: boolean): void {
  if (ptr === 0 || len === 0) return
  if (wipe && memory) {
    // Best-effort scrub of key/passphrase material before returning the
    // buffer to the WASM allocator.
    new Uint8Array(memory.buffer, ptr, len).fill(0)
  }
  ex.vc_dealloc(ptr, len)
}

interface BufferSpec {
  data?: Uint8Array // copied in (and wiped on free)
  size?: number // empty output buffer of this size
}

/**
 * Allocate all buffers, run `fn` with their pointers, then wipe inputs
 * and free everything — including on throw. `fn` must copy any output
 * bytes out (readCopy) before returning.
 */
function withBuffers<T>(ex: WasmExports, specs: BufferSpec[], fn: (ptrs: number[]) => T): T {
  const ptrs: number[] = []
  const lens: number[] = []
  try {
    for (const spec of specs) {
      if (spec.data) {
        ptrs.push(allocCopy(ex, spec.data))
        lens.push(spec.data.length)
      } else {
        const size = spec.size ?? 0
        ptrs.push(allocEmpty(ex, size))
        lens.push(size)
      }
    }
    return fn(ptrs)
  } finally {
    for (let i = 0; i < ptrs.length; i++) {
      freeBuffer(ex, ptrs[i], lens[i], specs[i].data !== undefined)
    }
  }
}

function checkKey(name: string, key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== KEY_LEN) {
    throw new TypeError(`${name} must be a ${KEY_LEN}-byte Uint8Array`)
  }
}

/** Generate a fresh X25519 identity keypair. */
export function generateIdentity(): Identity {
  const ex = ensureInit()
  return withBuffers(ex, [{ size: KEY_LEN }, { size: KEY_LEN }], ([privPtr, pubPtr]) => {
    const rc = ex.vc_keygen(privPtr, pubPtr)
    if (rc !== 0) throw errorFromCode(ex, rc)
    return { privateKey: readCopy(privPtr, KEY_LEN), publicKey: readCopy(pubPtr, KEY_LEN) }
  })
}

/** Derive the public key belonging to a private key. */
export function publicFromPrivate(privateKey: Uint8Array): Uint8Array {
  const ex = ensureInit()
  checkKey('privateKey', privateKey)
  return withBuffers(ex, [{ data: privateKey }, { size: KEY_LEN }], ([privPtr, pubPtr]) => {
    const rc = ex.vc_public_from_private(privPtr, pubPtr)
    if (rc !== 0) throw errorFromCode(ex, rc)
    return readCopy(pubPtr, KEY_LEN)
  })
}

/**
 * Encrypt a UTF-8 message to `theirPublic`. Returns the binary envelope
 * (61 bytes overhead + ciphertext). Transport it base64-encoded
 * (toB64) if the channel is text-only.
 */
export async function encryptMessage(
  myPrivate: Uint8Array,
  myPublic: Uint8Array,
  theirPublic: Uint8Array,
  plaintext: string,
): Promise<Uint8Array> {
  const ex = ensureInit()
  checkKey('myPrivate', myPrivate)
  checkKey('myPublic', myPublic)
  checkKey('theirPublic', theirPublic)
  const pt = new TextEncoder().encode(plaintext)
  const outCap = pt.length + ex.vc_msg_overhead()
  return withBuffers(
    ex,
    [{ data: myPrivate }, { data: myPublic }, { data: theirPublic }, { data: pt }, { size: outCap }],
    ([privPtr, pubPtr, theirPtr, ptPtr, outPtr]) => {
      const n = ex.vc_encrypt(privPtr, pubPtr, theirPtr, ptPtr, pt.length, outPtr, outCap)
      if (n < 0) throw errorFromCode(ex, n)
      return readCopy(outPtr, n)
    },
  )
}

/**
 * Decrypt an envelope from the holder of `theirPublic`.
 * Throws CryptoError (code -8) on wrong key or tampered envelope.
 */
export async function decryptMessage(
  myPrivate: Uint8Array,
  myPublic: Uint8Array,
  theirPublic: Uint8Array,
  envelope: Uint8Array,
): Promise<string> {
  const ex = ensureInit()
  checkKey('myPrivate', myPrivate)
  checkKey('myPublic', myPublic)
  checkKey('theirPublic', theirPublic)
  const outCap = Math.max(envelope.length - ex.vc_msg_overhead(), 0)
  const plain = withBuffers(
    ex,
    [{ data: myPrivate }, { data: myPublic }, { data: theirPublic }, { data: envelope }, { size: outCap }],
    ([privPtr, pubPtr, theirPtr, envPtr, outPtr]) => {
      const n = ex.vc_decrypt(privPtr, pubPtr, theirPtr, envPtr, envelope.length, outPtr, outCap)
      if (n < 0) throw errorFromCode(ex, n)
      return readCopy(outPtr, n)
    },
  )
  return new TextDecoder('utf-8', { fatal: true }).decode(plain)
}

/**
 * Encrypt arbitrary bytes under a passphrase (Argon2id + ChaCha20-Poly1305).
 * Async signature, but the Argon2id work itself runs synchronously in
 * WASM (~1s, blocks the calling thread); see module doc comment.
 */
export async function encryptBackup(passphrase: string, plaintext: Uint8Array): Promise<Uint8Array> {
  const ex = ensureInit()
  const pass = new TextEncoder().encode(passphrase)
  const outCap = plaintext.length + ex.vc_backup_overhead()
  return withBuffers(
    ex,
    [{ data: pass }, { data: plaintext }, { size: outCap }],
    ([passPtr, ptPtr, outPtr]) => {
      const n = ex.vc_backup_encrypt(passPtr, pass.length, ptPtr, plaintext.length, outPtr, outCap)
      if (n < 0) throw errorFromCode(ex, n)
      return readCopy(outPtr, n)
    },
  )
}

/** Decrypt a backup envelope. Throws CryptoError (code -8) on wrong
 *  passphrase or tampered envelope. */
export async function decryptBackup(passphrase: string, envelope: Uint8Array): Promise<Uint8Array> {
  const ex = ensureInit()
  const pass = new TextEncoder().encode(passphrase)
  const outCap = Math.max(envelope.length - ex.vc_backup_overhead(), 0)
  return withBuffers(
    ex,
    [{ data: pass }, { data: envelope }, { size: outCap }],
    ([passPtr, envPtr, outPtr]) => {
      const n = ex.vc_backup_decrypt(passPtr, pass.length, envPtr, envelope.length, outPtr, outCap)
      if (n < 0) throw errorFromCode(ex, n)
      return readCopy(outPtr, n)
    },
  )
}

/** Wrap a private key at rest under the account passphrase. */
export async function wrapPrivateKey(passphrase: string, privateKey: Uint8Array): Promise<Uint8Array> {
  checkKey('privateKey', privateKey)
  return encryptBackup(passphrase, privateKey)
}

/** Unwrap a private key produced by wrapPrivateKey. */
export async function unwrapPrivateKey(passphrase: string, envelope: Uint8Array): Promise<Uint8Array> {
  const key = await decryptBackup(passphrase, envelope)
  if (key.length !== KEY_LEN) {
    throw new CryptoError(-2, 'unwrapped data is not a 32-byte private key')
  }
  return key
}

/**
 * Human-verifiable fingerprint of a public key: the first 16 bytes of
 * SHA-256(publicKey) as grouped uppercase hex, e.g.
 * "3FA9 01BC ...". Users compare this out of band (in person / another
 * trusted channel) to detect a server substituting public keys.
 */
export function fingerprint(publicKey: Uint8Array): string {
  const ex = ensureInit()
  checkKey('publicKey', publicKey)
  const raw = withBuffers(ex, [{ data: publicKey }, { size: FINGERPRINT_LEN }], ([pubPtr, outPtr]) => {
    const rc = ex.vc_fingerprint(pubPtr, outPtr)
    if (rc !== 0) throw errorFromCode(ex, rc)
    return readCopy(outPtr, FINGERPRINT_LEN)
  })
  const hex = Array.from(raw, (b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')
  return hex.replace(/(.{4})(?=.)/g, '$1 ')
}

/** Base64-encode bytes (standard alphabet, with padding). */
export function toB64(data: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < data.length; i += chunk) {
    binary += String.fromCharCode(...data.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** Decode base64 (standard alphabet) to bytes. Throws on invalid input. */
export function fromB64(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}
