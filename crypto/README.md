# VuCall crypto core

End-to-end encryption for VuCall chat and backups: a small Rust crate
compiled to WebAssembly with a raw C ABI (no wasm-bindgen), plus a
TypeScript wrapper at `src/lib/crypto.ts`. The built module is served as
a static file from `public/crypto/vucall_crypto.wasm`, so it works on
GitHub Pages with no server component.

## Design

### Identity

One X25519 keypair per account (`generateIdentity()`). The private key
never leaves the device except inside a passphrase-encrypted backup.
The public key is published to contacts/server.

### Message encryption — "X3DH-lite", not Double Ratchet

Per message, the sender generates a fresh ephemeral X25519 keypair and
derives the message key from two DH outputs:

```
shared = DH(eph_priv, recip_pub) || DH(sender_priv, recip_pub)
key    = HKDF-SHA256(ikm = shared,
                     salt = eph_pub || sender_pub || recip_pub,
                     info = "vucall-msg-v1")        -> 32 bytes
ct     = ChaCha20-Poly1305(key, random 12-byte nonce, plaintext,
                           AAD = 0x01 || eph_pub || sender_pub || recip_pub)
envelope = [0x01][epk 32][nonce 12][ciphertext || tag 16]   (61 B overhead)
```

The recipient recomputes `DH(my_priv, epk) || DH(my_priv, sender_pub)`.
Both DH outputs are checked for contributory behaviour: an all-zero
output (small-order peer public key) is rejected on encrypt and decrypt.
The sender/recipient public keys are bound into both the HKDF salt and
the AEAD AAD, so a substituted sender key fails authentication.

#### Trade-offs vs. the Double Ratchet (Signal)

This is deliberately simpler than Signal's X3DH + Double Ratchet, and
the difference matters:

- **Partial forward secrecy only.** The per-message ephemeral means that
  later compromise of the long-term identity key alone does not decrypt
  past messages (the ephemeral private keys are erased after sending),
  and each message uses an independent key. But there is no symmetric
  ratchet: if a *recipient device* is compromised while it holds its
  identity key, every message ever sent *to* that key that the attacker
  can obtain (e.g. from server-stored ciphertext) decrypts, because the
  recipient side of the DH never changes. The Double Ratchet bounds this
  by continuously rotating keys and deleting old message keys.
- **No post-compromise security / healing.** If an identity private key
  leaks, all future messages to/from that identity are readable until
  the key is replaced and contacts pick up the new public key. A
  ratchet heals after one round-trip; this design does not.
- **No asynchronous prekey story.** There are no signed prekeys or
  one-time prekeys; the recipient's long-term key is used directly.
  That is exactly why recipient-side compromise is so total.
- **Replay / ordering / multi-device** are out of scope: envelopes are
  self-contained and stateless, so the transport layer must handle
  duplicates, ordering, and per-device keys if those are ever needed.

What it does provide, assuming keys are verified (next section):
confidentiality and integrity against a passive or active server that
only relays/stores envelopes, sender authentication to the recipient
(only the holder of `sender_priv` + a fresh ephemeral could produce an
envelope that decrypts under the claimed `sender_pub`), and tamper
evidence on every byte of the envelope.

### Threat: server MITM on public keys — fingerprint verification

Nothing here stops a malicious or compromised server from handing Alice
a fake public key for Bob and relaying/re-encrypting traffic. The
defence is out-of-band verification: `fingerprint(publicKey)` returns
the first 16 bytes of SHA-256(publicKey) as grouped hex
(e.g. `703E CBFF 9626 81A5 360F DE13 0520 0A94`) for users to compare in
person or over another trusted channel. The UI should also warn loudly
when a contact's public key changes. Without that, "E2EE" against the
server is only as strong as the server's honesty about keys.

### Backup & private-key-at-rest wrap

```
key      = Argon2id(passphrase, salt 16 B, m = 64 MiB, t = 3, p = 1) -> 32 B
envelope = "VCBK1" || m,t,p (u32 LE each) || salt 16 || nonce 12
           || ChaCha20-Poly1305(key, nonce, plaintext, AAD = header)
           || tag 16                                          (61 B overhead)
```

`encryptBackup`/`decryptBackup` handle arbitrary bytes;
`wrapPrivateKey`/`unwrapPrivateKey` are the same mechanism applied to
the 32-byte identity private key for at-rest storage. Parameters are
stored in the envelope, so defaults can be raised later without
breaking old backups. On decrypt, parameters from the (attacker-
controlled) header are bounds-checked before use
(m ≤ 1 GiB, t ≤ 16, p ≤ 16) so a crafted envelope cannot force huge
allocations or hours of Argon2 work. Empty passphrases are rejected.

Measured cost of the default parameters in WASM under Node on the dev
VM: ~1.0 s per encrypt and per decrypt. That is acceptable for
backup/unlock flows but blocks the calling thread; run it in a Web
Worker if the UI must stay responsive. Security of a backup is bounded
by passphrase strength — Argon2id only slows guessing down.

## WASM ABI (raw, no wasm-bindgen)

The module exports `memory` and the `vc_*` functions below, and imports
exactly one host function:

```
env.vc_host_random(ptr: i32, len: i32) -> i32   // 0 = success
```

which must fill `len` bytes at `ptr` from a CSPRNG
(`crypto.getRandomValues` in the browser; see `src/lib/crypto.ts`).
Randomness inside Rust goes through getrandom's *custom* backend
(selected in `.cargo/config.toml`) forwarding to this import. The
getrandom `wasm_js` backend was evaluated and rejected: it drags in
`__wbindgen_placeholder__`/externref imports that require the
wasm-bindgen CLI glue, contradicting the raw-ABI design.

Conventions:

- Buffers are caller-allocated with `vc_alloc(len) -> ptr` (null on
  `len == 0` or OOM) and freed with `vc_dealloc(ptr, len)` using the
  exact same length.
- Variable-length outputs go into a caller-provided `out` buffer of
  `out_cap` bytes; the return value is bytes written (≥ 0) or a
  negative error code. Required capacities: `vc_encrypt`:
  `pt_len + vc_msg_overhead()`; `vc_decrypt`:
  `env_len - vc_msg_overhead()`; `vc_backup_encrypt`:
  `pt_len + vc_backup_overhead()`; `vc_backup_decrypt`:
  `env_len - vc_backup_overhead()`. Both overheads are currently 61.
- Fixed-size outputs return 0 or a negative error code.
- Plaintexts are capped at 16 MiB, passphrases at 1024 bytes
  (non-empty). Keys are always 32 bytes.

| Export | Signature | Notes |
|---|---|---|
| `vc_version` | `() -> u32` | ABI version, currently 1 |
| `vc_msg_overhead` / `vc_backup_overhead` | `() -> u32` | 61 / 61 |
| `vc_alloc` / `vc_dealloc` | `(len) -> ptr` / `(ptr, len)` | caller-owned buffers |
| `vc_keygen` | `(out_priv, out_pub) -> i32` | two 32-byte buffers |
| `vc_public_from_private` | `(priv, out_pub) -> i32` | |
| `vc_fingerprint` | `(pub, out16) -> i32` | SHA-256(pub)[..16] |
| `vc_encrypt` | `(my_priv, my_pub, their_pub, pt, pt_len, out, out_cap) -> i32` | envelope length or error |
| `vc_decrypt` | `(my_priv, my_pub, their_pub, env, env_len, out, out_cap) -> i32` | plaintext length or error |
| `vc_backup_encrypt` | `(pass, pass_len, pt, pt_len, out, out_cap) -> i32` | Argon2id, ~1 s |
| `vc_backup_decrypt` | `(pass, pass_len, env, env_len, out, out_cap) -> i32` | Argon2id, ~1 s |
| `vc_last_error_code` | `() -> i32` | error of most recent call, 0 = ok |
| `vc_last_error_len` | `() -> u32` | message length for last error |
| `vc_error_message` | `(code, out, out_cap) -> i32` | full message length; writes min(len, cap) bytes, no NUL |

(`__getrandom_v03_custom` is also exported; it is the getrandom custom
backend entry point and not part of the public ABI.)

Error codes: `-1` null pointer, `-2` invalid length, `-3` unsupported
envelope version, `-4` bad backup magic, `-5` Argon2 parameters out of
bounds, `-6` weak/small-order public key, `-7` public key does not
match private key, `-8` decryption failed (wrong key/passphrase or
tampered data), `-9` output buffer too small, `-10` RNG failure.

Note `vc_encrypt`/`vc_decrypt` verify that `my_pub` actually belongs to
`my_priv` (`-7` otherwise) to catch integration bugs that would
otherwise produce undecryptable messages.

## TypeScript wrapper

`src/lib/crypto.ts`:

```ts
await initCrypto({ basePath: process.env.NEXT_PUBLIC_BASE_PATH ?? '' })
const me = generateIdentity()                       // { privateKey, publicKey }
const env = await encryptMessage(me.privateKey, me.publicKey, theirPub, 'halo')
const text = await decryptMessage(me.privateKey, me.publicKey, theirPub, env)
const wrapped = await wrapPrivateKey(passphrase, me.privateKey)
const restored = await unwrapPrivateKey(passphrase, wrapped)
const backup = await encryptBackup(passphrase, bytes)
const plain = await decryptBackup(passphrase, backup)
fingerprint(theirPub)                               // grouped hex string
toB64(env); fromB64(wire)                           // transport helpers
```

`initCrypto` fetches `${basePath}/crypto/vucall_crypto.wasm` (basePath
defaults to `''`; pass Next's `NEXT_PUBLIC_BASE_PATH` on GitHub Pages
project sites). Everything except `initCrypto`/`toB64`/`fromB64`
requires init to have completed. Failures from the core throw
`CryptoError` with the numeric ABI `code`. The wrapper copies outputs
out of WASM memory before freeing, and wipes input buffers (keys,
passphrases) before deallocating them.

## Build & test

```sh
# Rust unit tests (native): keygen, both-direction round-trips, wrong
# key, bit-flip tampering, small-order rejection, backup/wrap, malformed
# envelopes, default Argon2 parameters.
cd crypto && cargo test

# Build the WASM module into public/crypto/ (needs the
# wasm32-unknown-unknown target: rustup target add wasm32-unknown-unknown)
./crypto/build.sh

# Node tests against the built module: raw ABI, then the TS wrapper
# (wrapper test needs Node >= 23 for native TypeScript stripping).
node crypto/test-wasm.mjs
node crypto/test-wrapper.mjs

# Native smoke binary (also the REA/inspection target):
cd crypto && cargo run --release --example native_demo
```

Dependencies are pinned by `Cargo.lock`: x25519-dalek 2,
chacha20poly1305 0.10, hkdf 0.12, sha2 0.10, argon2 0.5,
getrandom 0.3. Default features of several crates are trimmed in
`Cargo.toml` because they otherwise pull in getrandom 0.2's
wasm-bindgen-based backend, which cannot build for
wasm32-unknown-unknown in this raw-ABI setup; all randomness is
supplied by this crate instead.

## Honest limitations

- Not audited. The construction uses standard primitives from
  established crates, composed as documented above; the composition
  itself has only the test coverage in this repo.
- No Double Ratchet (see trade-offs), no multi-device, no group
  messaging, no metadata protection (the server still sees who talks
  to whom, when, and envelope sizes).
- Private keys in JS memory (`Uint8Array`) cannot be reliably erased;
  the wrapper wipes its WASM-side copies, but GC copies of JS buffers
  are out of reach. XSS on the page defeats everything here.
- Backup security = passphrase strength × Argon2id cost. There is no
  recovery if the passphrase is forgotten.
