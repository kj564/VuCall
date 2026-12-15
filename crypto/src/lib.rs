//! VuCall end-to-end encryption core.
//!
//! Design (decided by the coordinator; implemented as specified):
//!
//! * Identity: one X25519 keypair per account. The private key never leaves
//!   the device except inside a passphrase-encrypted backup.
//! * Message encryption ("X3DH-lite", NOT the Double Ratchet): the sender
//!   generates an ephemeral X25519 keypair per message and derives the
//!   message key from two DH outputs
//!   `DH(eph_priv, recip_pub) || DH(sender_priv, recip_pub)` via
//!   HKDF-SHA256 (salt = `eph_pub || sender_pub || recip_pub`,
//!   info = `"vucall-msg-v1"`), then encrypts with ChaCha20-Poly1305
//!   (random 12-byte nonce, AAD = header bytes
//!   `version || eph_pub || sender_pub || recip_pub`).
//!   Envelope: `[0x01][epk 32][nonce 12][ciphertext || tag 16]`.
//! * Backup / private-key-at-rest wrap: Argon2id(passphrase, salt 16,
//!   m = 64 MiB, t = 3, p = 1) -> 32-byte key, ChaCha20-Poly1305.
//!   Envelope: `magic "VCBK1" || params (m,t,p as u32 LE) || salt 16 ||
//!   nonce 12 || ciphertext || tag 16`, with the whole header as AAD.
//! * Small-order / non-contributory public keys are rejected: any DH output
//!   of all zero bytes is an error, on both encrypt and decrypt paths.
//!
//! Trade-offs vs. the Double Ratchet are documented in `crypto/README.md`.
//! In short: the per-message ephemeral gives partial forward secrecy
//! (compromise of the long-term key alone does not expose past messages
//! whose ephemeral private keys were erased), but there is no ratcheting,
//! no post-compromise security / healing, and no protection if the server
//! substitutes a public key — users must verify `fingerprint()` out of band.
//!
//! The raw C ABI exported to WASM lives in [`abi`].

pub mod abi;
pub mod core_logic;

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use hkdf::Hkdf;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

/// Envelope format version for message envelopes.
pub const VERSION: u8 = 0x01;
/// X25519 key length (private and public).
pub const KEY_LEN: usize = 32;
/// ChaCha20-Poly1305 nonce length.
pub const NONCE_LEN: usize = 12;
/// Poly1305 tag length appended to every ciphertext.
pub const TAG_LEN: usize = 16;
/// Message envelope overhead: version + epk + nonce + tag = 61 bytes.
pub const MSG_OVERHEAD: usize = 1 + KEY_LEN + NONCE_LEN + TAG_LEN;
/// Backup envelope magic.
pub const BACKUP_MAGIC: &[u8; 5] = b"VCBK1";
/// Backup salt length.
pub const BACKUP_SALT_LEN: usize = 16;
/// Backup envelope overhead: magic + params(12) + salt + nonce + tag = 61.
pub const BACKUP_OVERHEAD: usize = 5 + 12 + BACKUP_SALT_LEN + NONCE_LEN + TAG_LEN;

/// Default Argon2id parameters for new backups: 64 MiB, 3 passes, 1 lane.
/// Measured cost in WASM/Node is reported in the README; the parameters are
/// stored in every envelope, so they can be raised later without breaking
/// old backups.
pub const ARGON_M_KIB: u32 = 64 * 1024;
pub const ARGON_T: u32 = 3;
pub const ARGON_P: u32 = 1;

// Bounds accepted when *decrypting* a backup envelope. The envelope is
// attacker-controlled input; without bounds a crafted header could make the
// client try to allocate terabytes or run Argon2 for hours.
const ARGON_M_MIN_KIB: u32 = 8;
const ARGON_M_MAX_KIB: u32 = 1024 * 1024; // 1 GiB
const ARGON_T_MAX: u32 = 16;
const ARGON_P_MAX: u32 = 16;

/// Hard cap on plaintext size (messages and backups). Keeps ABI lengths
/// comfortably inside i32 and rejects absurd allocations up front.
pub const MAX_PLAINTEXT: usize = 16 * 1024 * 1024;
/// Hard cap on passphrase length in bytes.
pub const MAX_PASSPHRASE: usize = 1024;

const HKDF_INFO: &[u8] = b"vucall-msg-v1";

/// Errors returned by every fallible operation. `code()` is the stable
/// negative value used by the C ABI; see `crypto/README.md`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// Null pointer passed to the C ABI.
    NullPointer,
    /// A length was wrong (key not 32 bytes, envelope too short, input
    /// over the size cap, empty/oversized passphrase, ...).
    InvalidLength,
    /// Message envelope version byte is not [`VERSION`].
    InvalidVersion,
    /// Backup envelope does not start with [`BACKUP_MAGIC`].
    InvalidMagic,
    /// Argon2 parameters in a backup envelope are out of accepted bounds.
    InvalidParams,
    /// A public key is small-order / non-contributory (DH output all zero).
    WeakPublicKey,
    /// The supplied public key does not match the supplied private key.
    KeyMismatch,
    /// AEAD authentication failed: wrong key/passphrase or tampered data.
    DecryptFailed,
    /// Caller-provided output buffer is too small (C ABI only).
    BufferTooSmall,
    /// The RNG failed.
    Rng,
}

impl Error {
    pub fn code(self) -> i32 {
        match self {
            Error::NullPointer => -1,
            Error::InvalidLength => -2,
            Error::InvalidVersion => -3,
            Error::InvalidMagic => -4,
            Error::InvalidParams => -5,
            Error::WeakPublicKey => -6,
            Error::KeyMismatch => -7,
            Error::DecryptFailed => -8,
            Error::BufferTooSmall => -9,
            Error::Rng => -10,
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Error::NullPointer => "null pointer argument",
            Error::InvalidLength => "invalid length",
            Error::InvalidVersion => "unsupported envelope version",
            Error::InvalidMagic => "bad backup magic",
            Error::InvalidParams => "argon2 parameters out of bounds",
            Error::WeakPublicKey => "weak/small-order public key (non-contributory DH)",
            Error::KeyMismatch => "public key does not match private key",
            Error::DecryptFailed => "decryption failed (wrong key/passphrase or tampered data)",
            Error::BufferTooSmall => "output buffer too small",
            Error::Rng => "random number generation failed",
        }
    }

    pub fn from_code(code: i32) -> Option<Error> {
        Some(match code {
            -1 => Error::NullPointer,
            -2 => Error::InvalidLength,
            -3 => Error::InvalidVersion,
            -4 => Error::InvalidMagic,
            -5 => Error::InvalidParams,
            -6 => Error::WeakPublicKey,
            -7 => Error::KeyMismatch,
            -8 => Error::DecryptFailed,
            -9 => Error::BufferTooSmall,
            -10 => Error::Rng,
            _ => return None,
        })
    }
}

impl core::fmt::Display for Error {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for Error {}

pub type Result<T> = core::result::Result<T, Error>;

/// Fill `buf` with cryptographically secure random bytes.
///
/// Native builds use the OS RNG via getrandom. wasm32 builds use
/// getrandom's "custom" backend defined at the bottom of this file, which
/// forwards to the host import `env.vc_host_random` (WebCrypto
/// `crypto.getRandomValues` in the TypeScript wrapper).
fn fill_random(buf: &mut [u8]) -> Result<()> {
    getrandom::fill(buf).map_err(|_| Error::Rng)
}

/// An X25519 identity keypair. `private_key` is the raw 32 bytes to store
/// on-device (ideally wrapped via [`wrap_private_key`]); clamping is applied
/// by x25519-dalek on every use and is idempotent, so storing the bytes
/// returned here round-trips exactly.
#[derive(Clone, PartialEq, Eq)]
pub struct Identity {
    pub private_key: [u8; KEY_LEN],
    pub public_key: [u8; KEY_LEN],
}

impl core::fmt::Debug for Identity {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        // Never print private key material, even in debug logs.
        f.debug_struct("Identity")
            .field("private_key", &"<redacted>")
            .field("public_key", &self.public_key)
            .finish()
    }
}

/// Generate a fresh identity keypair from the OS/host RNG.
pub fn generate_identity() -> Result<Identity> {
    let mut seed = [0u8; KEY_LEN];
    fill_random(&mut seed)?;
    let secret = StaticSecret::from(seed);
    seed.fill(0);
    let public_key = PublicKey::from(&secret).to_bytes();
    // Store the (clamped) scalar bytes so the stored private key is exactly
    // the key that produced this public key.
    let private_key = secret.to_bytes();
    Ok(Identity {
        private_key,
        public_key,
    })
}

/// Derive the public key belonging to a private key.
pub fn public_from_private(private_key: &[u8; KEY_LEN]) -> [u8; KEY_LEN] {
    let secret = StaticSecret::from(*private_key);
    PublicKey::from(&secret).to_bytes()
}

/// First 16 bytes of SHA-256(public_key), for out-of-band verification.
/// The TypeScript wrapper renders this as grouped hex. 128 bits is far
/// beyond brute-force for a key-substitution attack; the weak link is
/// whether users actually compare it.
pub fn fingerprint_bytes(public_key: &[u8; KEY_LEN]) -> [u8; 16] {
    let digest = Sha256::digest(public_key);
    let mut out = [0u8; 16];
    out.copy_from_slice(&digest[..16]);
    out
}

/// X25519 DH with the contributory-behaviour check: an all-zero output
/// means the peer public key is small-order and must be rejected.
fn dh(private_key: &[u8; KEY_LEN], peer_public: &[u8; KEY_LEN]) -> Result<[u8; KEY_LEN]> {
    let secret = StaticSecret::from(*private_key);
    let shared = secret.diffie_hellman(&PublicKey::from(*peer_public));
    let bytes = shared.to_bytes();
    if bytes == [0u8; KEY_LEN] || !shared.was_contributory() {
        return Err(Error::WeakPublicKey);
    }
    Ok(bytes)
}

fn check_keypair(private_key: &[u8; KEY_LEN], public_key: &[u8; KEY_LEN]) -> Result<()> {
    if &public_from_private(private_key) != public_key {
        return Err(Error::KeyMismatch);
    }
    Ok(())
}

/// HKDF-SHA256 over `dh1 || dh2`, salt = `epk || sender_pub || recip_pub`.
fn derive_message_key(
    dh1: &[u8; KEY_LEN],
    dh2: &[u8; KEY_LEN],
    epk: &[u8; KEY_LEN],
    sender_pub: &[u8; KEY_LEN],
    recip_pub: &[u8; KEY_LEN],
) -> [u8; KEY_LEN] {
    let mut ikm = [0u8; 2 * KEY_LEN];
    ikm[..KEY_LEN].copy_from_slice(dh1);
    ikm[KEY_LEN..].copy_from_slice(dh2);
    let mut salt = [0u8; 3 * KEY_LEN];
    salt[..KEY_LEN].copy_from_slice(epk);
    salt[KEY_LEN..2 * KEY_LEN].copy_from_slice(sender_pub);
    salt[2 * KEY_LEN..].copy_from_slice(recip_pub);
    let hkdf = Hkdf::<Sha256>::new(Some(&salt), &ikm);
    let mut key = [0u8; KEY_LEN];
    // expand() only fails if the output length exceeds 255*HashLen; 32 is fine.
    let _ = hkdf.expand(HKDF_INFO, &mut key);
    ikm.fill(0);
    key
}

/// AAD header: `version || epk || sender_pub || recip_pub`.
fn message_header(
    epk: &[u8; KEY_LEN],
    sender_pub: &[u8; KEY_LEN],
    recip_pub: &[u8; KEY_LEN],
) -> [u8; 1 + 3 * KEY_LEN] {
    let mut header = [0u8; 1 + 3 * KEY_LEN];
    header[0] = VERSION;
    header[1..1 + KEY_LEN].copy_from_slice(epk);
    header[1 + KEY_LEN..1 + 2 * KEY_LEN].copy_from_slice(sender_pub);
    header[1 + 2 * KEY_LEN..].copy_from_slice(recip_pub);
    header
}

/// Encrypt `plaintext` from me to `their_public`.
/// Returns the binary envelope `[0x01][epk][nonce][ciphertext||tag]`.
pub fn encrypt_message(
    my_private: &[u8; KEY_LEN],
    my_public: &[u8; KEY_LEN],
    their_public: &[u8; KEY_LEN],
    plaintext: &[u8],
) -> Result<Vec<u8>> {
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(Error::InvalidLength);
    }
    check_keypair(my_private, my_public)?;

    // Fresh ephemeral keypair per message; its private key is dropped
    // (and zeroized by x25519-dalek) at the end of this function.
    let ephemeral = generate_identity()?;
    let epk = ephemeral.public_key;

    let mut dh1 = dh(&ephemeral.private_key, their_public)?;
    let mut dh2 = match dh(my_private, their_public) {
        Ok(v) => v,
        Err(e) => {
            dh1.fill(0);
            return Err(e);
        }
    };
    let mut key = derive_message_key(&dh1, &dh2, &epk, my_public, their_public);
    dh1.fill(0);
    dh2.fill(0);

    let mut nonce = [0u8; NONCE_LEN];
    let rng_result = fill_random(&mut nonce);
    if let Err(e) = rng_result {
        key.fill(0);
        return Err(e);
    }

    let header = message_header(&epk, my_public, their_public);
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key));
    key.fill(0);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: &header,
            },
        )
        .map_err(|_| Error::DecryptFailed)?;

    let mut envelope = Vec::with_capacity(MSG_OVERHEAD + plaintext.len());
    envelope.push(VERSION);
    envelope.extend_from_slice(&epk);
    envelope.extend_from_slice(&nonce);
    envelope.extend_from_slice(&ciphertext);
    Ok(envelope)
}

/// Decrypt an envelope produced by [`encrypt_message`]. `their_public` is
/// the sender's identity public key; it is bound into the key derivation
/// and the AAD, so a substituted sender key fails authentication.
pub fn decrypt_message(
    my_private: &[u8; KEY_LEN],
    my_public: &[u8; KEY_LEN],
    their_public: &[u8; KEY_LEN],
    envelope: &[u8],
) -> Result<Vec<u8>> {
    if envelope.len() < MSG_OVERHEAD || envelope.len() > MSG_OVERHEAD + MAX_PLAINTEXT {
        return Err(Error::InvalidLength);
    }
    if envelope[0] != VERSION {
        return Err(Error::InvalidVersion);
    }
    check_keypair(my_private, my_public)?;

    let mut epk = [0u8; KEY_LEN];
    epk.copy_from_slice(&envelope[1..1 + KEY_LEN]);
    let nonce = &envelope[1 + KEY_LEN..1 + KEY_LEN + NONCE_LEN];
    let ciphertext = &envelope[1 + KEY_LEN + NONCE_LEN..];

    let mut dh1 = dh(my_private, &epk)?;
    let mut dh2 = match dh(my_private, their_public) {
        Ok(v) => v,
        Err(e) => {
            dh1.fill(0);
            return Err(e);
        }
    };
    let mut key = derive_message_key(&dh1, &dh2, &epk, their_public, my_public);
    dh1.fill(0);
    dh2.fill(0);

    let header = message_header(&epk, their_public, my_public);
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key));
    key.fill(0);
    cipher
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad: &header,
            },
        )
        .map_err(|_| Error::DecryptFailed)
}

fn argon2_derive_key(
    passphrase: &[u8],
    salt: &[u8; BACKUP_SALT_LEN],
    m_kib: u32,
    t: u32,
    p: u32,
) -> Result<[u8; KEY_LEN]> {
    let params = Params::new(m_kib, t, p, Some(KEY_LEN)).map_err(|_| Error::InvalidParams)?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; KEY_LEN];
    argon
        .hash_password_into(passphrase, salt, &mut key)
        .map_err(|_| Error::InvalidParams)?;
    Ok(key)
}

fn check_passphrase(passphrase: &[u8]) -> Result<()> {
    if passphrase.is_empty() || passphrase.len() > MAX_PASSPHRASE {
        return Err(Error::InvalidLength);
    }
    Ok(())
}

/// Encrypt arbitrary bytes under a passphrase (Argon2id + ChaCha20-Poly1305)
/// with the default parameters. Envelope:
/// `"VCBK1" || m,t,p (u32 LE each) || salt 16 || nonce 12 || ct || tag`.
pub fn encrypt_backup(passphrase: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    encrypt_backup_with_params(passphrase, plaintext, ARGON_M_KIB, ARGON_T, ARGON_P)
}

/// Same as [`encrypt_backup`] with explicit Argon2id parameters. Used by
/// tests (cheaper parameters) and available if defaults are ever raised.
pub fn encrypt_backup_with_params(
    passphrase: &[u8],
    plaintext: &[u8],
    m_kib: u32,
    t: u32,
    p: u32,
) -> Result<Vec<u8>> {
    check_passphrase(passphrase)?;
    if plaintext.len() > MAX_PLAINTEXT {
        return Err(Error::InvalidLength);
    }
    let mut salt = [0u8; BACKUP_SALT_LEN];
    fill_random(&mut salt)?;
    let mut nonce = [0u8; NONCE_LEN];
    fill_random(&mut nonce)?;

    let mut header = Vec::with_capacity(5 + 12 + BACKUP_SALT_LEN + NONCE_LEN);
    header.extend_from_slice(BACKUP_MAGIC);
    header.extend_from_slice(&m_kib.to_le_bytes());
    header.extend_from_slice(&t.to_le_bytes());
    header.extend_from_slice(&p.to_le_bytes());
    header.extend_from_slice(&salt);
    header.extend_from_slice(&nonce);

    let mut key = argon2_derive_key(passphrase, &salt, m_kib, t, p)?;
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key));
    key.fill(0);
    let ciphertext = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad: &header,
            },
        )
        .map_err(|_| Error::DecryptFailed)?;

    let mut envelope = header;
    envelope.extend_from_slice(&ciphertext);
    Ok(envelope)
}

/// Decrypt a backup envelope. Parameters are read from the header (and
/// bounds-checked before use); a wrong passphrase or any tampering with
/// header or ciphertext fails AEAD authentication.
pub fn decrypt_backup(passphrase: &[u8], envelope: &[u8]) -> Result<Vec<u8>> {
    check_passphrase(passphrase)?;
    if envelope.len() < BACKUP_OVERHEAD || envelope.len() > BACKUP_OVERHEAD + MAX_PLAINTEXT {
        return Err(Error::InvalidLength);
    }
    if &envelope[..5] != BACKUP_MAGIC {
        return Err(Error::InvalidMagic);
    }
    let m_kib = u32::from_le_bytes(envelope[5..9].try_into().unwrap());
    let t = u32::from_le_bytes(envelope[9..13].try_into().unwrap());
    let p = u32::from_le_bytes(envelope[13..17].try_into().unwrap());
    if !(ARGON_M_MIN_KIB..=ARGON_M_MAX_KIB).contains(&m_kib)
        || t == 0
        || t > ARGON_T_MAX
        || p == 0
        || p > ARGON_P_MAX
    {
        return Err(Error::InvalidParams);
    }
    let mut salt = [0u8; BACKUP_SALT_LEN];
    salt.copy_from_slice(&envelope[17..17 + BACKUP_SALT_LEN]);
    let header_len = 5 + 12 + BACKUP_SALT_LEN + NONCE_LEN;
    let header = &envelope[..header_len];
    let nonce = &envelope[17 + BACKUP_SALT_LEN..header_len];
    let ciphertext = &envelope[header_len..];

    let mut key = argon2_derive_key(passphrase, &salt, m_kib, t, p)?;
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&key));
    key.fill(0);
    cipher
        .decrypt(
            Nonce::from_slice(nonce),
            Payload {
                msg: ciphertext,
                aad: header,
            },
        )
        .map_err(|_| Error::DecryptFailed)
}

/// Wrap (encrypt) a private key at rest under the account passphrase.
/// Identical mechanism to [`encrypt_backup`]; named separately so call
/// sites read clearly.
pub fn wrap_private_key(passphrase: &[u8], private_key: &[u8; KEY_LEN]) -> Result<Vec<u8>> {
    encrypt_backup(passphrase, private_key)
}

/// Unwrap a private key produced by [`wrap_private_key`].
pub fn unwrap_private_key(passphrase: &[u8], envelope: &[u8]) -> Result<[u8; KEY_LEN]> {
    let plain = decrypt_backup(passphrase, envelope)?;
    if plain.len() != KEY_LEN {
        return Err(Error::InvalidLength);
    }
    let mut key = [0u8; KEY_LEN];
    key.copy_from_slice(&plain);
    Ok(key)
}

// ---------------------------------------------------------------------------
// getrandom "custom" backend for wasm32 (selected in .cargo/config.toml).
//
// The host (src/lib/crypto.ts in the browser, crypto/test-wasm.mjs in Node)
// must provide the import `env.vc_host_random(ptr, len) -> i32`, returning 0
// on success, backed by crypto.getRandomValues. This keeps the WASM module
// free of wasm-bindgen placeholder imports, so it can be instantiated with
// a plain WebAssembly.instantiate() and a one-function import object.
// ---------------------------------------------------------------------------
#[cfg(target_arch = "wasm32")]
mod wasm_rng {
    #[link(wasm_import_module = "env")]
    extern "C" {
        fn vc_host_random(ptr: *mut u8, len: usize) -> i32;
    }

    #[no_mangle]
    unsafe extern "Rust" fn __getrandom_v03_custom(
        dest: *mut u8,
        len: usize,
    ) -> core::result::Result<(), getrandom::Error> {
        if len == 0 {
            return Ok(());
        }
        if dest.is_null() {
            return Err(getrandom::Error::UNSUPPORTED);
        }
        let rc = unsafe { vc_host_random(dest, len) };
        if rc == 0 {
            Ok(())
        } else {
            Err(getrandom::Error::UNSUPPORTED)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Cheap Argon2 parameters for most backup tests; the defaults get one
    // dedicated round-trip test below.
    const TEST_M: u32 = 16 * 1024;
    const TEST_T: u32 = 1;
    const TEST_P: u32 = 1;

    fn pair() -> (Identity, Identity) {
        (generate_identity().unwrap(), generate_identity().unwrap())
    }

    #[test]
    fn keygen_produces_consistent_distinct_keypairs() {
        let (a, b) = pair();
        assert_ne!(a.private_key, b.private_key);
        assert_ne!(a.public_key, b.public_key);
        assert_eq!(public_from_private(&a.private_key), a.public_key);
        assert_eq!(public_from_private(&b.private_key), b.public_key);
    }

    #[test]
    fn encrypt_decrypt_both_directions() {
        let (a, b) = pair();
        let env_ab = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"halo B").unwrap();
        assert_eq!(env_ab[0], VERSION);
        assert_eq!(env_ab.len(), MSG_OVERHEAD + 6);
        let pt = decrypt_message(&b.private_key, &b.public_key, &a.public_key, &env_ab).unwrap();
        assert_eq!(pt, b"halo B");

        let env_ba = encrypt_message(&b.private_key, &b.public_key, &a.public_key, b"halo A, ini balasan").unwrap();
        let pt = decrypt_message(&a.private_key, &a.public_key, &b.public_key, &env_ba).unwrap();
        assert_eq!(pt, b"halo A, ini balasan");

        // Same plaintext encrypts differently every time (fresh ephemeral+nonce).
        let env2 = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"halo B").unwrap();
        assert_ne!(env_ab, env2);
    }

    #[test]
    fn empty_and_large_plaintext_roundtrip() {
        let (a, b) = pair();
        let env = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"").unwrap();
        assert_eq!(env.len(), MSG_OVERHEAD);
        assert_eq!(
            decrypt_message(&b.private_key, &b.public_key, &a.public_key, &env).unwrap(),
            b""
        );
        let big = vec![0xABu8; 100_000];
        let env = encrypt_message(&a.private_key, &a.public_key, &b.public_key, &big).unwrap();
        assert_eq!(
            decrypt_message(&b.private_key, &b.public_key, &a.public_key, &env).unwrap(),
            big
        );
    }

    #[test]
    fn wrong_recipient_key_fails() {
        let (a, b) = pair();
        let c = generate_identity().unwrap();
        let env = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"rahasia").unwrap();
        assert_eq!(
            decrypt_message(&c.private_key, &c.public_key, &a.public_key, &env),
            Err(Error::DecryptFailed)
        );
    }

    #[test]
    fn wrong_sender_public_key_fails() {
        let (a, b) = pair();
        let c = generate_identity().unwrap();
        let env = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"rahasia").unwrap();
        // B is told the sender is C instead of A: key derivation + AAD bind
        // the sender key, so authentication must fail.
        assert_eq!(
            decrypt_message(&b.private_key, &b.public_key, &c.public_key, &env),
            Err(Error::DecryptFailed)
        );
    }

    #[test]
    fn tampered_envelope_fails() {
        let (a, b) = pair();
        let env = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"jangan diubah").unwrap();
        // Flip one bit in: epk, nonce, first ciphertext byte, last tag byte.
        for pos in [1, 20, 33, 45, env.len() - 1] {
            let mut bad = env.clone();
            bad[pos] ^= 0x01;
            assert!(
                decrypt_message(&b.private_key, &b.public_key, &a.public_key, &bad).is_err(),
                "tampering at byte {pos} must be rejected"
            );
        }
    }

    #[test]
    fn malformed_envelope_rejected() {
        let (a, b) = pair();
        assert_eq!(
            decrypt_message(&b.private_key, &b.public_key, &a.public_key, b""),
            Err(Error::InvalidLength)
        );
        assert_eq!(
            decrypt_message(&b.private_key, &b.public_key, &a.public_key, &[0x01u8; 60]),
            Err(Error::InvalidLength)
        );
        let mut bad_version = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"x").unwrap();
        bad_version[0] = 0x02;
        assert_eq!(
            decrypt_message(&b.private_key, &b.public_key, &a.public_key, &bad_version),
            Err(Error::InvalidVersion)
        );
    }

    #[test]
    fn small_order_public_key_rejected() {
        let (a, b) = pair();
        let zero = [0u8; KEY_LEN];
        // Encrypting to a small-order recipient key must be refused.
        assert_eq!(
            encrypt_message(&a.private_key, &a.public_key, &zero, b"x"),
            Err(Error::WeakPublicKey)
        );
        // A forged envelope with a small-order ephemeral key must be refused.
        let mut env = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"x").unwrap();
        env[1..1 + KEY_LEN].copy_from_slice(&zero);
        assert_eq!(
            decrypt_message(&b.private_key, &b.public_key, &a.public_key, &env),
            Err(Error::WeakPublicKey)
        );
        // Small-order sender key on decrypt must be refused too.
        let env = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"x").unwrap();
        assert_eq!(
            decrypt_message(&b.private_key, &b.public_key, &zero, &env),
            Err(Error::WeakPublicKey)
        );
    }

    #[test]
    fn mismatched_own_keypair_rejected() {
        let (a, b) = pair();
        assert_eq!(
            encrypt_message(&a.private_key, &b.public_key, &b.public_key, b"x"),
            Err(Error::KeyMismatch)
        );
        let env = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"x").unwrap();
        assert_eq!(
            decrypt_message(&b.private_key, &a.public_key, &a.public_key, &env),
            Err(Error::KeyMismatch)
        );
    }

    #[test]
    fn backup_roundtrip_and_wrong_passphrase() {
        let secret = b"isi backup rahasia";
        let env = encrypt_backup_with_params(b"passphrase-benar", secret, TEST_M, TEST_T, TEST_P).unwrap();
        assert_eq!(&env[..5], BACKUP_MAGIC);
        assert_eq!(env.len(), BACKUP_OVERHEAD + secret.len());
        assert_eq!(decrypt_backup(b"passphrase-benar", &env).unwrap(), secret);
        assert_eq!(
            decrypt_backup(b"passphrase-salah", &env),
            Err(Error::DecryptFailed)
        );
        // Empty passphrase is refused on both sides.
        assert_eq!(
            encrypt_backup_with_params(b"", secret, TEST_M, TEST_T, TEST_P),
            Err(Error::InvalidLength)
        );
        assert_eq!(decrypt_backup(b"", &env), Err(Error::InvalidLength));
    }

    #[test]
    fn backup_tamper_and_malformed_rejected() {
        let env = encrypt_backup_with_params(b"pw", b"data", TEST_M, TEST_T, TEST_P).unwrap();
        // Flip a bit in params, salt, nonce, ciphertext, tag.
        for pos in [6, 20, 40, 45, env.len() - 1] {
            let mut bad = env.clone();
            bad[pos] ^= 0x01;
            assert!(
                decrypt_backup(b"pw", &bad).is_err(),
                "tampering at byte {pos} must be rejected"
            );
        }
        let mut bad_magic = env.clone();
        bad_magic[0] = b'X';
        assert_eq!(decrypt_backup(b"pw", &bad_magic), Err(Error::InvalidMagic));
        assert_eq!(decrypt_backup(b"pw", &env[..40]), Err(Error::InvalidLength));
        assert_eq!(decrypt_backup(b"pw", b""), Err(Error::InvalidLength));
        // Absurd Argon2 params in the header are rejected before any work.
        let mut bad_params = env.clone();
        bad_params[5..9].copy_from_slice(&u32::MAX.to_le_bytes());
        assert_eq!(decrypt_backup(b"pw", &bad_params), Err(Error::InvalidParams));
        let mut bad_t = env.clone();
        bad_t[9..13].copy_from_slice(&0u32.to_le_bytes());
        assert_eq!(decrypt_backup(b"pw", &bad_t), Err(Error::InvalidParams));
    }

    #[test]
    fn backup_default_params_roundtrip() {
        // Exercises the real defaults (64 MiB, t=3, p=1) exactly as shipped.
        let env = encrypt_backup(b"passphrase default", b"kunci-privat-disini").unwrap();
        assert_eq!(u32::from_le_bytes(env[5..9].try_into().unwrap()), ARGON_M_KIB);
        assert_eq!(u32::from_le_bytes(env[9..13].try_into().unwrap()), ARGON_T);
        assert_eq!(u32::from_le_bytes(env[13..17].try_into().unwrap()), ARGON_P);
        assert_eq!(
            decrypt_backup(b"passphrase default", &env).unwrap(),
            b"kunci-privat-disini"
        );
        assert_eq!(
            decrypt_backup(b"bukan passphrase", &env),
            Err(Error::DecryptFailed)
        );
    }

    #[test]
    fn wrap_unwrap_private_key_end_to_end() {
        let (a, b) = pair();
        // Cheaper params via encrypt_backup_with_params on the raw key bytes
        // (wrap_private_key itself always uses the defaults; it is exercised
        // once below). The unwrapped key must be able to decrypt for real.
        let env_msg = encrypt_message(&a.private_key, &a.public_key, &b.public_key, b"untuk B").unwrap();
        let wrapped =
            encrypt_backup_with_params(b"pw-akun", &b.private_key, TEST_M, TEST_T, TEST_P).unwrap();
        let restored = unwrap_private_key(b"pw-akun", &wrapped).unwrap();
        assert_eq!(restored, b.private_key);
        assert_eq!(
            decrypt_message(&restored, &b.public_key, &a.public_key, &env_msg).unwrap(),
            b"untuk B"
        );
        assert_eq!(
            unwrap_private_key(b"pw-salah", &wrapped),
            Err(Error::DecryptFailed)
        );

        let wrapped_default = wrap_private_key(b"pw-akun", &b.private_key).unwrap();
        assert_eq!(unwrap_private_key(b"pw-akun", &wrapped_default).unwrap(), b.private_key);
    }

    #[test]
    fn fingerprint_is_deterministic_and_distinct() {
        let (a, b) = pair();
        let fa = fingerprint_bytes(&a.public_key);
        assert_eq!(fa, fingerprint_bytes(&a.public_key));
        assert_ne!(fa, fingerprint_bytes(&b.public_key));
        assert_eq!(fa.len(), 16);
    }
}
