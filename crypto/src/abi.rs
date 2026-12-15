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

// --- inti logika (motion/signaling/kualitas/pencarian) --------------------
// Fungsi-fungsi ini murni dan murah; shell JS memanggilnya agar keputusan
// protokol tidak diduplikasi di TypeScript. Semua memakai tipe skalar agar
// ABI tetap sederhana tanpa wasm-bindgen.

/// Nilai spring vox pada t_ms untuk preset 0..5; -1 bila preset tak dikenal.
#[no_mangle]
pub extern "C" fn vc_motion_spring(preset: u32, t_ms: u32) -> f64 {
    crate::core_logic::spring_sampled(preset, t_ms as f64 / 1000.0).unwrap_or(-1.0)
}

/// Interpolate terjepit satu segmen (bentuk paling sering dipakai UI).
#[no_mangle]
pub extern "C" fn vc_motion_interpolate(
    value: f64,
    in_min: f64,
    in_max: f64,
    out_min: f64,
    out_max: f64,
) -> f64 {
    crate::core_logic::interpolate(value, &[in_min, in_max], &[out_min, out_max])
}

/// Keputusan perfect-negotiation: 0 offer, 1 answer, 2 ignore,
/// 3 rollback+answer, 4 wait. Lihat core_logic::negotiation_action.
#[no_mangle]
pub extern "C" fn vc_negotiation_action(polite: u32, signaling_state: u32, event: u32) -> u32 {
    use crate::core_logic::NegotiationAction::*;
    match crate::core_logic::negotiation_action(polite != 0, signaling_state, event) {
        MakeOffer => 0,
        Answer => 1,
        IgnoreOffer => 2,
        RollbackAndAnswer => 3,
        Wait => 4,
    }
}

#[no_mangle]
pub extern "C" fn vc_reconnect_delay_ms(attempt: u32) -> u32 {
    crate::core_logic::reconnect_delay_ms(attempt)
}

#[no_mangle]
pub extern "C" fn vc_message_retry_delay_ms(attempt: u32) -> u32 {
    crate::core_logic::message_retry_delay_ms(attempt)
}

/// Kualitas jaringan 0..4 dari RTT/jitter (ms) dan loss permille.
#[no_mangle]
pub extern "C" fn vc_network_quality(rtt_ms: u32, jitter_ms: u32, loss_permille: u32) -> u32 {
    crate::core_logic::network_quality(
        rtt_ms as f64 / 1000.0,
        jitter_ms as f64 / 1000.0,
        loss_permille as f64 / 1000.0,
    )
}

/// Rencana bitrate adaptif dikemas: video_bps | audio_bps<<32 tidak muat
/// u32, jadi empat getter terpisah dengan argumen sama.
#[no_mangle]
pub extern "C" fn vc_bitrate_video_bps(quality: u32, data_saver: u32, audio_only: u32) -> u32 {
    crate::core_logic::bitrate_plan(quality, data_saver != 0, audio_only != 0).video_bps
}

#[no_mangle]
pub extern "C" fn vc_bitrate_audio_bps(quality: u32, data_saver: u32, audio_only: u32) -> u32 {
    crate::core_logic::bitrate_plan(quality, data_saver != 0, audio_only != 0).audio_bps
}

#[no_mangle]
pub extern "C" fn vc_bitrate_max_framerate(quality: u32, data_saver: u32, audio_only: u32) -> u32 {
    crate::core_logic::bitrate_plan(quality, data_saver != 0, audio_only != 0).max_framerate
}

#[no_mangle]
pub extern "C" fn vc_bitrate_scale_down_by(quality: u32, data_saver: u32, audio_only: u32) -> u32 {
    crate::core_logic::bitrate_plan(quality, data_saver != 0, audio_only != 0).scale_down_by
}

/// Skor preferensi codec dari string MIME UTF-8 (kecil = disukai).
#[no_mangle]
pub extern "C" fn vc_codec_preference_score(ptr: *const u8, len: u32) -> u32 {
    // SAFETY: caller guarantees ptr/len valid; invalid UTF-8 -> 99.
    let bytes = match unsafe { in_slice(ptr, len) } {
        Ok(bytes) => bytes,
        Err(_) => return 99,
    };
    match core::str::from_utf8(bytes) {
        Ok(mime) => crate::core_logic::codec_preference_score(mime),
        Err(_) => 99,
    }
}

/// Skor pencarian lokal; text/query UTF-8, age_days untuk recency.
#[no_mangle]
pub extern "C" fn vc_search_score(
    text_ptr: *const u8,
    text_len: u32,
    query_ptr: *const u8,
    query_len: u32,
    age_days: f64,
) -> f64 {
    // SAFETY: caller guarantees buffers valid; invalid UTF-8 -> 0.
    let text = match unsafe { in_slice(text_ptr, text_len) } {
        Ok(bytes) => match core::str::from_utf8(bytes) {
            Ok(text) => text,
            Err(_) => return 0.0,
        },
        Err(_) => return 0.0,
    };
    let query = match unsafe { in_slice(query_ptr, query_len) } {
        Ok(bytes) => match core::str::from_utf8(bytes) {
            Ok(query) => query,
            Err(_) => return 0.0,
        },
        Err(_) => return 0.0,
    };
    crate::core_logic::search_score(text, query, age_days)
}

/// Keputusan antrean pesan: 0 kirim, 1 tunggu, 2 buang, 3 duplikat.
#[no_mangle]
pub extern "C" fn vc_queue_decision(attempts: u32, already_sent: u32, online: u32) -> u32 {
    crate::core_logic::queue_decision(attempts, already_sent != 0, online != 0)
}
