//! Tiny native binary exercising the crypto core. Exists so the logic can
//! be run (and reverse-engineered / inspected) outside the browser:
//! `cargo run --release --example native_demo`.

use vucall_crypto::{decrypt_message, encrypt_message, fingerprint_bytes, generate_identity};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn main() {
    let alice = generate_identity().expect("keygen alice");
    let bob = generate_identity().expect("keygen bob");
    println!("alice pub: {}", hex(&alice.public_key));
    println!("alice fp : {}", hex(&fingerprint_bytes(&alice.public_key)));
    println!("bob   pub: {}", hex(&bob.public_key));
    println!("bob   fp : {}", hex(&fingerprint_bytes(&bob.public_key)));

    let envelope = encrypt_message(
        &alice.private_key,
        &alice.public_key,
        &bob.public_key,
        b"halo dari native_demo",
    )
    .expect("encrypt");
    println!("envelope ({} bytes): {}", envelope.len(), hex(&envelope));

    let plaintext = decrypt_message(
        &bob.private_key,
        &bob.public_key,
        &alice.public_key,
        &envelope,
    )
    .expect("decrypt");
    println!("decrypted: {}", String::from_utf8_lossy(&plaintext));
}
