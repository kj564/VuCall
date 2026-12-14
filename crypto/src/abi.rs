//! Raw C ABI exported from the WASM module (no wasm-bindgen).
//!
//! Conventions (full documentation in `crypto/README.md`):
//!
//! * All buffers are allocated by the caller with [`vc_alloc`] and freed
//!   with [`vc_dealloc`] using the exact same length.
//! * Functions that produce variable-length output write into a
//!   caller-provided `out` buffer of `out_cap` bytes and return the number
//!   of bytes written (>= 0), or a negative error code (see
//!   [`crate::Error::code`]). Required capacities:
//!   `vc_encrypt`: `pt_len + vc_msg_overhead()`,
//!   `vc_decrypt`: `env_len - vc_msg_overhead()`,
//!   `vc_backup_encrypt`: `pt_len + vc_backup_overhead()`,
//!   `vc_backup_decrypt`: `env_len - vc_backup_overhead()`.
//! * Fixed-size outputs (keys, fingerprint) return 0 on success or a
//!   negative error code.
//! * The most recent error code is available via [`vc_last_error_code`],
//!   its message length via [`vc_last_error_len`], and any code's message
//!   via [`vc_error_message`].
//! * The module imports exactly one host function:
//!   `env.vc_host_random(ptr, len) -> i32` (0 = success), which must fill
//!   `len` bytes at `ptr` from a CSPRNG (WebCrypto in the browser).
//!
//! Every entry point validates pointers and lengths before touching memory
//! and is written to be panic-free; invalid input yields an error code,
//! never a trap (barring host bugs such as a bad `vc_host_random`).

use crate::{Error, Result, BACKUP_OVERHEAD, KEY_LEN, MSG_OVERHEAD};
use core::sync::atomic::{AtomicI32, Ordering};

static LAST_ERROR: AtomicI32 = AtomicI32::new(0);

fn record<T>(result: Result<T>) -> Result<T> {
    match &result {
        Ok(_) => LAST_ERROR.store(0, Ordering::Relaxed),
        Err(e) => LAST_ERROR.store(e.code(), Ordering::Relaxed),
    }
    result
}

fn fail(e: Error) -> i32 {
    LAST_ERROR.store(e.code(), Ordering::Relaxed);
    e.code()
}

/// ABI version. Bump on any breaking change to signatures or envelopes.
#[no_mangle]
pub extern "C" fn vc_version() -> u32 {
    1
}

/// Bytes of overhead a message envelope adds to the plaintext (61).
#[no_mangle]
pub extern "C" fn vc_msg_overhead() -> u32 {
    MSG_OVERHEAD as u32
}

/// Bytes of overhead a backup envelope adds to the plaintext (61).
#[no_mangle]
pub extern "C" fn vc_backup_overhead() -> u32 {
    BACKUP_OVERHEAD as u32
}

/// Allocate `len` bytes. Returns null for `len == 0` or on OOM.
/// Free with [`vc_dealloc`] passing the same `len`.
#[no_mangle]
pub extern "C" fn vc_alloc(len: u32) -> *mut u8 {
    if len == 0 {
        return core::ptr::null_mut();
    }
    let layout = match std::alloc::Layout::from_size_align(len as usize, 1) {
        Ok(l) => l,
        Err(_) => return core::ptr::null_mut(),
    };
    // SAFETY: layout has non-zero size.
    unsafe { std::alloc::alloc(layout) }
}

/// Free a buffer from [`vc_alloc`]. Null pointer / zero length is a no-op.
/// `len` must be the exact length passed to `vc_alloc`.
#[no_mangle]
pub extern "C" fn vc_dealloc(ptr: *mut u8, len: u32) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = std::alloc::Layout::from_size_align(len as usize, 1) {
        // SAFETY: caller guarantees ptr/len came from vc_alloc.
        unsafe { std::alloc::dealloc(ptr, layout) }
    }
}

/// Error code of the most recent ABI call (0 = last call succeeded).
#[no_mangle]
pub extern "C" fn vc_last_error_code() -> i32 {
    LAST_ERROR.load(Ordering::Relaxed)
}

/// Length in bytes of the message for the most recent error (0 if none).
#[no_mangle]
pub extern "C" fn vc_last_error_len() -> u32 {
    match Error::from_code(LAST_ERROR.load(Ordering::Relaxed)) {
        Some(e) => e.message().len() as u32,
        None => 0,
    }
}

/// Write the message for `code` into `out` (at most `out_cap` bytes, no NUL
/// terminator). Returns the full message length, which may exceed
/// `out_cap` if the buffer was too small; 0 for an unknown code.
#[no_mangle]
pub extern "C" fn vc_error_message(code: i32, out: *mut u8, out_cap: u32) -> i32 {
    let msg = match Error::from_code(code) {
        Some(e) => e.message().as_bytes(),
        None => return 0,
    };
    if !out.is_null() && out_cap > 0 {
        let n = core::cmp::min(msg.len(), out_cap as usize);
        // SAFETY: caller guarantees out has room for out_cap bytes.
        unsafe { core::ptr::copy_nonoverlapping(msg.as_ptr(), out, n) }
    }
    msg.len() as i32
}

// --- input helpers --------------------------------------------------------

unsafe fn in_slice<'a>(ptr: *const u8, len: u32) -> Result<&'a [u8]> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() {
        return Err(Error::NullPointer);
    }
    // SAFETY: caller guarantees ptr is valid for len bytes.
    Ok(unsafe { core::slice::from_raw_parts(ptr, len as usize) })
}

unsafe fn in_key(ptr: *const u8) -> Result<[u8; KEY_LEN]> {
    if ptr.is_null() {
        return Err(Error::NullPointer);
    }
    let mut key = [0u8; KEY_LEN];
    // SAFETY: caller guarantees ptr is valid for 32 bytes.
    key.copy_from_slice(unsafe { core::slice::from_raw_parts(ptr, KEY_LEN) });
    Ok(key)
}

unsafe fn write_out(bytes: &[u8], out: *mut u8, out_cap: u32) -> Result<i32> {
    if bytes.len() > out_cap as usize {
        return Err(Error::BufferTooSmall);
    }
    if bytes.is_empty() {
        return Ok(0);
    }
    if out.is_null() {
        return Err(Error::NullPointer);
    }
    // SAFETY: caller guarantees out has room for out_cap bytes.
    unsafe { core::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) }
    Ok(bytes.len() as i32)
}

unsafe fn write_fixed(bytes: &[u8], out: *mut u8) -> Result<i32> {
    if out.is_null() {
        return Err(Error::NullPointer);
    }
    // SAFETY: caller guarantees out has room for bytes.len() bytes.
    unsafe { core::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len()) }
    Ok(0)
}

fn finish(result: Result<i32>) -> i32 {
    match record(result) {
        Ok(n) => n,
        Err(e) => e.code(),
    }
}

// --- operations -----------------------------------------------------------

/// Generate an identity keypair into two 32-byte caller buffers.
#[no_mangle]
pub extern "C" fn vc_keygen(out_priv: *mut u8, out_pub: *mut u8) -> i32 {
    let result = (|| -> Result<i32> {
        let identity = crate::generate_identity()?;
        // SAFETY: caller buffers are 32 bytes each per the ABI contract.
        unsafe {
            write_fixed(&identity.private_key, out_priv)?;
            write_fixed(&identity.public_key, out_pub)
        }
    })();
    finish(result)
}

/// Derive the 32-byte public key for a 32-byte private key.
#[no_mangle]
pub extern "C" fn vc_public_from_private(priv_ptr: *const u8, out_pub: *mut u8) -> i32 {
    let result = (|| -> Result<i32> {
        // SAFETY: see in_key/write_fixed contracts.
        let private = unsafe { in_key(priv_ptr) }?;
        let public = crate::public_from_private(&private);
        unsafe { write_fixed(&public, out_pub) }
    })();
    finish(result)
}

/// Write the 16-byte fingerprint (SHA-256(pub)[..16]) for a public key.
#[no_mangle]
pub extern "C" fn vc_fingerprint(pub_ptr: *const u8, out: *mut u8) -> i32 {
    let result = (|| -> Result<i32> {
        // SAFETY: see in_key/write_fixed contracts.
        let public = unsafe { in_key(pub_ptr) }?;
        let fp = crate::fingerprint_bytes(&public);
        unsafe { write_fixed(&fp, out) }
    })();
    finish(result)
}

/// Encrypt a message. Keys are 32 bytes each. Returns envelope length
/// (`pt_len + 61`) or a negative error code.
#[no_mangle]
pub extern "C" fn vc_encrypt(
    my_priv: *const u8,
    my_pub: *const u8,
    their_pub: *const u8,
    pt: *const u8,
    pt_len: u32,
    out: *mut u8,
    out_cap: u32,
) -> i32 {
    let result = (|| -> Result<i32> {
        if (out_cap as usize) < pt_len as usize + MSG_OVERHEAD {
            return Err(Error::BufferTooSmall);
        }
        // SAFETY: caller guarantees buffer sizes per the ABI contract.
        let (my_priv, my_pub, their_pub, pt) = unsafe {
            (
                in_key(my_priv)?,
                in_key(my_pub)?,
                in_key(their_pub)?,
                in_slice(pt, pt_len)?,
            )
        };
        let envelope = crate::encrypt_message(&my_priv, &my_pub, &their_pub, pt)?;
        unsafe { write_out(&envelope, out, out_cap) }
    })();
    finish(result)
}

/// Decrypt a message envelope. Returns plaintext length
/// (`env_len - 61`) or a negative error code.
#[no_mangle]
pub extern "C" fn vc_decrypt(
    my_priv: *const u8,
    my_pub: *const u8,
    their_pub: *const u8,
    envelope: *const u8,
    env_len: u32,
    out: *mut u8,
    out_cap: u32,
) -> i32 {
    let result = (|| -> Result<i32> {
        if (env_len as usize) >= MSG_OVERHEAD
            && (out_cap as usize) < env_len as usize - MSG_OVERHEAD
        {
            return Err(Error::BufferTooSmall);
        }
        // SAFETY: caller guarantees buffer sizes per the ABI contract.
        let (my_priv, my_pub, their_pub, envelope) = unsafe {
            (
                in_key(my_priv)?,
                in_key(my_pub)?,
                in_key(their_pub)?,
                in_slice(envelope, env_len)?,
            )
        };
        let plaintext = crate::decrypt_message(&my_priv, &my_pub, &their_pub, envelope)?;
        unsafe { write_out(&plaintext, out, out_cap) }
    })();
    finish(result)
}

/// Encrypt a backup (or wrapped private key) under a passphrase.
/// Returns envelope length (`pt_len + 61`) or a negative error code.
/// Runs Argon2id (64 MiB, t=3): expect this to take noticeable time.
#[no_mangle]
pub extern "C" fn vc_backup_encrypt(
    passphrase: *const u8,
    pass_len: u32,
    pt: *const u8,
    pt_len: u32,
    out: *mut u8,
    out_cap: u32,
) -> i32 {
    let result = (|| -> Result<i32> {
        if (out_cap as usize) < pt_len as usize + BACKUP_OVERHEAD {
            return Err(Error::BufferTooSmall);
        }
        // SAFETY: caller guarantees buffer sizes per the ABI contract.
        let (passphrase, pt) = unsafe { (in_slice(passphrase, pass_len)?, in_slice(pt, pt_len)?) };
        let envelope = crate::encrypt_backup(passphrase, pt)?;
        unsafe { write_out(&envelope, out, out_cap) }
    })();
    finish(result)
}

/// Decrypt a backup envelope. Returns plaintext length
/// (`env_len - 61`) or a negative error code.
#[no_mangle]
pub extern "C" fn vc_backup_decrypt(
    passphrase: *const u8,
    pass_len: u32,
    envelope: *const u8,
    env_len: u32,
    out: *mut u8,
    out_cap: u32,
) -> i32 {
    let result = (|| -> Result<i32> {
        if (env_len as usize) >= BACKUP_OVERHEAD
            && (out_cap as usize) < env_len as usize - BACKUP_OVERHEAD
        {
            return Err(Error::BufferTooSmall);
        }
        // SAFETY: caller guarantees buffer sizes per the ABI contract.
        let (passphrase, envelope) =
            unsafe { (in_slice(passphrase, pass_len)?, in_slice(envelope, env_len)?) };
        let plaintext = crate::decrypt_backup(passphrase, envelope)?;
        unsafe { write_out(&plaintext, out, out_cap) }
    })();
    finish(result)
}

// Keep `fail` referenced even though `finish` covers current call sites;
// it documents the intended pattern for future early-return exports.
#[allow(dead_code)]
fn _unused(e: Error) -> i32 {
    fail(e)
}
