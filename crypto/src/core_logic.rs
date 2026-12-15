//! Logika inti VuCall non-kripto, di Rust agar shell JS tetap ramping.
//!
//! Modul ini sengaja tanpa dependency tambahan: motion vox-engine,
//! keputusan protokol signaling/perfect-negotiation, antrean pesan,
//! klasifikasi kualitas + tangga bitrate adaptif, dan skor pencarian
//! lokal. Semua fungsi murni dan teruji native; ABI C di `abi.rs`
//! mengeksposnya ke shell. Menambah logika di sini menaikkan WASM lazy
//! beberapa KB, tetapi tidak menaikkan initial load (modul kripto/inti
//! baru dimuat setelah login/unlock, bukan saat Chats pertama tampil).

// ---------------------------------------------------------------------------
// Motion vox-engine (spring analitik + interpolate + stateful velocity)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SpringConfig {
    pub damping: f64,
    pub stiffness: f64,
    pub mass: f64,
}

pub const SPRING_BOUNCY: SpringConfig = SpringConfig { damping: 8.0, stiffness: 180.0, mass: 1.0 };
pub const SPRING_SNAPPY: SpringConfig = SpringConfig { damping: 18.0, stiffness: 260.0, mass: 1.0 };
pub const SPRING_SMOOTH: SpringConfig = SpringConfig { damping: 26.0, stiffness: 120.0, mass: 1.0 };
pub const SPRING_BUBBLE: SpringConfig = SpringConfig { damping: 26.6, stiffness: 340.0, mass: 1.0 };
pub const SPRING_BANNER: SpringConfig = SpringConfig { damping: 23.7, stiffness: 220.0, mass: 1.0 };
pub const SPRING_PANEL: SpringConfig = SpringConfig { damping: 27.4, stiffness: 260.0, mass: 1.0 };

pub fn spring_preset(id: u32) -> Option<SpringConfig> {
    match id {
        0 => Some(SPRING_BOUNCY),
        1 => Some(SPRING_SNAPPY),
        2 => Some(SPRING_SMOOTH),
        3 => Some(SPRING_BUBBLE),
        4 => Some(SPRING_BANNER),
        5 => Some(SPRING_PANEL),
        _ => None,
    }
}

/// Spring analitik vox-engine: osilator teredam 0 -> 1, kecepatan awal 0.
pub fn spring_at(t_seconds: f64, config: SpringConfig) -> f64 {
    if t_seconds <= 0.0 {
        return 0.0;
    }
    let omega = (config.stiffness / config.mass).sqrt();
    let zeta = config.damping / (2.0 * (config.stiffness * config.mass).sqrt());
    if zeta < 1.0 {
        let omega_d = omega * (1.0 - zeta * zeta).sqrt();
        1.0 - (-zeta * omega * t_seconds).exp()
            * ((omega_d * t_seconds).cos()
                + (zeta * omega / omega_d) * (omega_d * t_seconds).sin())
    } else {
        let root = (zeta * zeta - 1.0).max(0.0).sqrt();
        let r1 = -omega * (zeta - root);
        let r2 = -omega * (zeta + root);
        if (r2 - r1).abs() < 1e-9 {
            1.0 - (-omega * t_seconds).exp() * (1.0 + omega * t_seconds)
        } else {
            1.0 - (r2 * (r1 * t_seconds).exp() - r1 * (r2 * t_seconds).exp()) / (r2 - r1)
        }
    }
}


/// Tabel sampel spring vox untuk WASM: 6 preset x 65 titik f32 (~1,5 KB
/// data) menggantikan libm exp/cos/sin yang menambah puluhan KB kode.
/// Nilai dihasilkan dari rumus analitik `spring_at` di atas; interpolasi
/// linear antar titik galatnya <0,001 pada durasi preset.
const SPRING_DURATIONS: [f64; 6] = [1.0, 0.7, 1.0, 0.5, 0.6, 0.6];
const SPRING_SAMPLES: [[f32; 65]; 6] = [
    [0.00000,0.02101,0.07984,0.16964,0.28305,0.41266,0.55120,0.69194,0.82882,0.95666,1.07127,1.16947,1.24916,1.30923,1.34952,1.37068,1.37410,1.36173,1.33592,1.29931,1.25469,1.20483,1.15239,1.09985,1.04937,1.00279,0.96157,0.92677,0.89908,0.87879,0.86588,0.86000,0.86058,0.86683,0.87782,0.89255,0.90998,0.92906,0.94882,0.96836,0.98691,1.00382,1.01858,1.03085,1.04040,1.04717,1.05120,1.05265,1.05177,1.04885,1.04427,1.03841,1.03165,1.02438,1.01697,1.00973,1.00293,0.99682,0.99155,0.98726,0.98399,0.98176,0.98055,0.98028,0.98085],
    [0.00000,0.01454,0.05424,0.11347,0.18708,0.27043,0.35943,0.45056,0.54088,0.62799,0.71001,0.78553,0.85360,0.91363,0.96536,1.00882,1.04427,1.07213,1.09299,1.10750,1.11639,1.12041,1.12032,1.11686,1.11073,1.10258,1.09299,1.08250,1.07156,1.06056,1.04982,1.03960,1.03009,1.02143,1.01371,1.00699,1.00127,0.99654,0.99275,0.98984,0.98774,0.98636,0.98561,0.98540,0.98564,0.98624,0.98712,0.98820,0.98943,0.99073,0.99206,0.99338,0.99465,0.99584,0.99693,0.99792,0.99879,0.99954,1.00016,1.00068,1.00108,1.00137,1.00158,1.00171,1.00176],
    [0.00000,0.01282,0.04507,0.08949,0.14095,0.19586,0.25175,0.30695,0.36037,0.41132,0.45939,0.50440,0.54629,0.58509,0.62090,0.65386,0.68413,0.71188,0.73729,0.76052,0.78175,0.80113,0.81882,0.83495,0.84967,0.86308,0.87530,0.88644,0.89658,0.90583,0.91424,0.92191,0.92890,0.93525,0.94105,0.94632,0.95112,0.95550,0.95948,0.96310,0.96640,0.96941,0.97215,0.97464,0.97691,0.97898,0.98086,0.98257,0.98413,0.98555,0.98684,0.98802,0.98909,0.99007,0.99096,0.99177,0.99250,0.99317,0.99379,0.99434,0.99485,0.99531,0.99573,0.99611,0.99646],
    [0.00000,0.00968,0.03606,0.07553,0.12488,0.18134,0.24252,0.30639,0.37125,0.43570,0.49861,0.55909,0.61648,0.67027,0.72013,0.76587,0.80741,0.84476,0.87800,0.90729,0.93282,0.95481,0.97352,0.98922,1.00217,1.01265,1.02093,1.02726,1.03190,1.03506,1.03698,1.03785,1.03785,1.03713,1.03586,1.03416,1.03213,1.02989,1.02751,1.02506,1.02260,1.02018,1.01783,1.01560,1.01349,1.01152,1.00971,1.00805,1.00656,1.00522,1.00404,1.00300,1.00210,1.00134,1.00069,1.00014,0.99970,0.99935,0.99907,0.99887,0.99872,0.99863,0.99858,0.99856,0.99857],
    [0.00000,0.00898,0.03332,0.06954,0.11466,0.16611,0.22175,0.27977,0.33871,0.39734,0.45473,0.51012,0.56296,0.61283,0.65947,0.70272,0.74249,0.77880,0.81170,0.84131,0.86776,0.89123,0.91191,0.93000,0.94569,0.95920,0.97072,0.98045,0.98858,0.99529,1.00075,1.00510,1.00850,1.01108,1.01295,1.01422,1.01499,1.01535,1.01538,1.01513,1.01467,1.01404,1.01330,1.01248,1.01160,1.01070,1.00979,1.00889,1.00802,1.00719,1.00639,1.00564,1.00495,1.00431,1.00372,1.00318,1.00270,1.00226,1.00187,1.00153,1.00123,1.00097,1.00074,1.00055,1.00038],
    [0.00000,0.01049,0.03850,0.07951,0.12974,0.18610,0.24606,0.30761,0.36914,0.42942,0.48752,0.54276,0.59469,0.64301,0.68756,0.72831,0.76529,0.79861,0.82843,0.85495,0.87838,0.89895,0.91689,0.93244,0.94583,0.95727,0.96698,0.97515,0.98198,0.98762,0.99223,0.99595,0.99891,1.00122,1.00299,1.00429,1.00521,1.00582,1.00617,1.00632,1.00631,1.00618,1.00595,1.00565,1.00531,1.00493,1.00455,1.00416,1.00377,1.00340,1.00304,1.00270,1.00238,1.00209,1.00182,1.00158,1.00136,1.00116,1.00099,1.00083,1.00069,1.00057,1.00047,1.00038,1.00030],
];

/// Nilai spring preset pada t detik dari tabel sampel (jalur WASM ringan).
pub fn spring_sampled(preset: u32, t_seconds: f64) -> Option<f64> {
    let samples = SPRING_SAMPLES.get(preset as usize)?;
    let duration = SPRING_DURATIONS[preset as usize];
    if t_seconds <= 0.0 {
        return Some(0.0);
    }
    if t_seconds >= duration {
        return Some(samples[64] as f64);
    }
    let position = t_seconds / duration * 64.0;
    let index = position.floor() as usize;
    let fraction = position - index as f64;
    let a = samples[index] as f64;
    let b = samples[index + 1] as f64;
    Some(a + (b - a) * fraction)
}

/// Interpolate multi-stop terjepit ala vox-engine.
pub fn interpolate(value: f64, input: &[f64], output: &[f64]) -> f64 {
    if input.is_empty() || input.len() != output.len() {
        return 0.0;
    }
    if value <= input[0] {
        return output[0];
    }
    let last = input.len() - 1;
    if value >= input[last] {
        return output[last];
    }
    for i in 1..input.len() {
        if value <= input[i] {
            let span = input[i] - input[i - 1];
            let local = if span == 0.0 { 0.0 } else { (value - input[i - 1]) / span };
            return output[i - 1] + (output[i] - output[i - 1]) * local;
        }
    }
    output[last]
}

/// Spring stateful: retarget mempertahankan posisi + kecepatan.
#[derive(Debug, Clone, Copy)]
pub struct VoxSpring {
    pub x: f64,
    pub v: f64,
    pub target: f64,
    pub config: SpringConfig,
}

impl VoxSpring {
    pub fn new(config: SpringConfig, from: f64, target: f64) -> Self {
        Self { x: from, v: 0.0, target, config }
    }

    pub fn set_target(&mut self, target: f64) {
        self.target = target;
    }

    pub fn settled(&self) -> bool {
        (self.x - self.target).abs() < 0.001 && self.v.abs() < 0.01
    }

    pub fn tick(&mut self, dt_seconds: f64) -> f64 {
        let dt = dt_seconds.clamp(0.0, 0.05);
        if dt == 0.0 {
            return self.x;
        }
        let omega = (self.config.stiffness / self.config.mass).sqrt();
        let zeta =
            self.config.damping / (2.0 * (self.config.stiffness * self.config.mass).sqrt());
        let y0 = self.x - self.target;
        let v0 = self.v;
        let (y, v) = if zeta < 1.0 {
            let a = zeta * omega;
            let omega_d = omega * (1.0 - zeta * zeta).sqrt();
            let decay = (-a * dt).exp();
            let cos = (omega_d * dt).cos();
            let sin = (omega_d * dt).sin();
            let b = (v0 + a * y0) / omega_d;
            (
                decay * (y0 * cos + b * sin),
                decay * (v0 * cos - ((a * v0 + omega * omega * y0) / omega_d) * sin),
            )
        } else {
            let root = (zeta * zeta - 1.0).max(1e-9).sqrt();
            let r1 = -omega * (zeta - root);
            let r2 = -omega * (zeta + root);
            let coeff_a = (v0 - r2 * y0) / (r1 - r2);
            let coeff_b = y0 - coeff_a;
            (
                coeff_a * (r1 * dt).exp() + coeff_b * (r2 * dt).exp(),
                coeff_a * r1 * (r1 * dt).exp() + coeff_b * r2 * (r2 * dt).exp(),
            )
        };
        self.x = self.target + y;
        self.v = v;
        if self.settled() {
            self.x = self.target;
            self.v = 0.0;
        }
        self.x
    }
}

// ---------------------------------------------------------------------------
// Signaling / perfect negotiation / reconnect
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NegotiationAction {
    /// Buat dan kirim offer.
    MakeOffer,
    /// Terima offer lawan, buat answer.
    Answer,
    /// Abaikan offer lawan (glare, pihak impolite menang).
    IgnoreOffer,
    /// Rollback offer sendiri lalu terima offer lawan (pihak polite).
    RollbackAndAnswer,
    /// Tidak melakukan apa-apa.
    Wait,
}

/// Keputusan perfect-negotiation murni. `signaling_state`: 0 stable,
/// 1 have-local-offer, 2 have-remote-offer, 3 closed. `event`: 0
/// negotiation-needed, 1 remote-offer, 2 remote-answer.
pub fn negotiation_action(polite: bool, signaling_state: u32, event: u32) -> NegotiationAction {
    match event {
        0 => {
            if signaling_state == 0 && !polite {
                NegotiationAction::MakeOffer
            } else {
                NegotiationAction::Wait
            }
        }
        1 => {
            if signaling_state == 0 {
                NegotiationAction::Answer
            } else if signaling_state == 1 {
                if polite {
                    NegotiationAction::RollbackAndAnswer
                } else {
                    NegotiationAction::IgnoreOffer
                }
            } else {
                NegotiationAction::Wait
            }
        }
        _ => NegotiationAction::Wait,
    }
}

/// Backoff reconnect eksponensial terjepit (ms), deterministik agar teruji.
/// Jitter ditambahkan shell dari RNG host bila diinginkan.
pub fn reconnect_delay_ms(attempt: u32) -> u32 {
    let shift = attempt.saturating_sub(1).min(4);
    (1000u32 << shift).min(15_000)
}

/// Backoff antrean pesan keluar (ms): lebih agresif dari reconnect call.
pub fn message_retry_delay_ms(attempt: u32) -> u32 {
    let shift = attempt.min(5);
    (500u32 << shift).min(30_000)
}

// ---------------------------------------------------------------------------
// Kualitas jaringan + bitrate adaptif (P4)
// ---------------------------------------------------------------------------

/// Klasifikasi kualitas 0..4 dari RTT (detik), jitter (detik), loss ratio.
pub fn network_quality(rtt_seconds: f64, jitter_seconds: f64, loss_ratio: f64) -> u32 {
    let mut quality = 4u32;
    if rtt_seconds > 0.8 {
        quality = quality.min(1);
    } else if rtt_seconds > 0.45 {
        quality = quality.min(2);
    } else if rtt_seconds > 0.25 {
        quality = quality.min(3);
    }
    if jitter_seconds > 0.08 {
        quality = quality.min(1);
    } else if jitter_seconds > 0.04 {
        quality = quality.min(2);
    }
    if loss_ratio > 0.12 {
        quality = quality.min(1);
    } else if loss_ratio > 0.05 {
        quality = quality.min(2);
    } else if loss_ratio > 0.02 {
        quality = quality.min(3);
    }
    quality
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BitratePlan {
    pub video_bps: u32,
    pub audio_bps: u32,
    pub max_framerate: u32,
    pub scale_down_by: u32,
}

/// Tangga bitrate adaptif. Audio selalu diprioritaskan: pada jaringan
/// buruk video turun drastis tetapi audio tetap jernih (Opus ~32 kbps).
pub fn bitrate_plan(quality: u32, data_saver: bool, audio_only: bool) -> BitratePlan {
    if audio_only {
        return BitratePlan { video_bps: 0, audio_bps: 32_000, max_framerate: 0, scale_down_by: 1 };
    }
    let plan = match quality {
        4 => BitratePlan { video_bps: 900_000, audio_bps: 40_000, max_framerate: 24, scale_down_by: 1 },
        3 => BitratePlan { video_bps: 550_000, audio_bps: 36_000, max_framerate: 24, scale_down_by: 1 },
        2 => BitratePlan { video_bps: 280_000, audio_bps: 32_000, max_framerate: 20, scale_down_by: 2 },
        1 => BitratePlan { video_bps: 120_000, audio_bps: 28_000, max_framerate: 15, scale_down_by: 3 },
        _ => BitratePlan { video_bps: 60_000, audio_bps: 24_000, max_framerate: 10, scale_down_by: 4 },
    };
    if data_saver {
        BitratePlan {
            video_bps: (plan.video_bps / 2).max(60_000),
            audio_bps: plan.audio_bps.min(28_000),
            max_framerate: plan.max_framerate.min(15),
            scale_down_by: plan.scale_down_by.max(2),
        }
    } else {
        plan
    }
}

/// Urutan preferensi codec video: hardware-friendly dulu.
/// Return skor: makin kecil makin disukai; 99 = tidak dikenal.
fn contains_ascii_ci(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle.len() > haystack.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|window| window.eq_ignore_ascii_case(needle))
}

pub fn codec_preference_score(mime_type: &str) -> u32 {
    let mime = mime_type.as_bytes();
    if contains_ascii_ci(mime, b"h264") || contains_ascii_ci(mime, b"avc") {
        0 // hardware decode hampir universal, termasuk iPhone
    } else if contains_ascii_ci(mime, b"vp9") {
        1
    } else if contains_ascii_ci(mime, b"av1") {
        2 // efisien tetapi encode sering software/berat di ponsel
    } else if contains_ascii_ci(mime, b"vp8") {
        3
    } else if contains_ascii_ci(mime, b"opus") {
        0
    } else if contains_ascii_ci(mime, b"red")
        || contains_ascii_ci(mime, b"ulpfec")
        || contains_ascii_ci(mime, b"rtx")
    {
        50 // codec pendukung tetap di belakang codec utama
    } else {
        99
    }
}

// ---------------------------------------------------------------------------
// State chat: urutan, dedupe, pencarian lokal
// ---------------------------------------------------------------------------

/// Kunci urut pesan: timestamp lalu hash ID stabil (FNV-1a 64).
pub fn message_order_key(timestamp_ms: i64, id: &str) -> (i64, u64) {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in id.bytes() {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    (timestamp_ms, hash)
}

/// Skor pencarian lokal terdekripsi. 0 = tidak cocok. Kecocokan awal kata
/// dan frasa persis diberi bobot; pesan lebih baru sedikit diunggulkan
/// lewat `age_days` agar hasil terasa relevan tanpa mengubur kecocokan kuat.
pub fn search_score(text: &str, query: &str, age_days: f64) -> f64 {
    // Pencarian ASCII-case-insensitive berbasis byte: menghindari tabel
    // Unicode lowercase yang menambah ~11 KB data ke WASM. Karakter
    // non-ASCII tetap cocok persis byte-nya (cukup untuk Bahasa Indonesia).
    let query = query.trim().as_bytes();
    if query.is_empty() {
        return 0.0;
    }
    let haystack = text.as_bytes();
    let mut score = 0.0;
    if contains_ascii_ci(haystack, query) {
        score += 10.0;
        if haystack.len() >= query.len()
            && haystack[..query.len()].eq_ignore_ascii_case(query)
        {
            score += 4.0;
        }
        // Bonus awal kata: query muncul setelah pemisah non-alfanumerik.
        let word_start = haystack.windows(query.len()).enumerate().any(|(i, window)| {
            window.eq_ignore_ascii_case(query)
                && (i == 0 || !haystack[i - 1].is_ascii_alphanumeric() && haystack[i - 1] < 128)
        });
        if word_start {
            score += 3.0;
        }
    } else {
        // Semua token query harus muncul (AND), skor lebih kecil.
        let mut tokens = 0usize;
        for token in query.split(|byte| byte.is_ascii_whitespace()) {
            if token.is_empty() {
                continue;
            }
            tokens += 1;
            if !contains_ascii_ci(haystack, token) {
                return 0.0;
            }
        }
        if tokens == 0 {
            return 0.0;
        }
        score += 4.0 + tokens as f64;
    }
    let recency = 1.0 / (1.0 + age_days.max(0.0) / 30.0);
    score + recency
}

/// Keputusan antrean keluar: 0 kirim sekarang, 1 tunggu backoff,
/// 2 buang (percobaan habis), 3 duplikat (sudah terkirim).
pub fn queue_decision(attempts: u32, already_sent: bool, online: bool) -> u32 {
    if already_sent {
        3
    } else if attempts >= 8 {
        2
    } else if !online {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spring_matches_vox_shape() {
        assert_eq!(spring_at(0.0, SPRING_BOUNCY), 0.0);
        // Bouncy vox overshoot besar (~37%) di sekitar 245 ms.
        let peak = spring_at(0.245, SPRING_BOUNCY);
        assert!(peak > 1.3 && peak < 1.42, "peak={peak}");
        // Bubble UI overshoot kecil saja.
        let bubble_peak = (0..=100)
            .map(|i| spring_at(i as f64 * 0.01, SPRING_BUBBLE))
            .fold(0.0f64, f64::max);
        assert!(bubble_peak > 1.0 && bubble_peak < 1.06, "bubble={bubble_peak}");
        assert!((spring_at(2.0, SPRING_SNAPPY) - 1.0).abs() < 0.01);
    }

    #[test]
    fn stateful_spring_keeps_velocity_on_retarget() {
        let mut spring = VoxSpring::new(SPRING_SNAPPY, 0.0, 1.0);
        for _ in 0..6 {
            spring.tick(1.0 / 60.0);
        }
        let velocity_before = spring.v;
        assert!(velocity_before > 0.5);
        spring.set_target(0.0);
        assert_eq!(spring.v, velocity_before);
        for _ in 0..240 {
            spring.tick(1.0 / 60.0);
        }
        assert!(spring.settled());
        assert_eq!(spring.x, 0.0);
    }

    #[test]
    fn interpolate_clamps_like_vox() {
        assert_eq!(interpolate(-1.0, &[0.0, 1.0], &[10.0, 20.0]), 10.0);
        assert_eq!(interpolate(0.5, &[0.0, 1.0], &[10.0, 20.0]), 15.0);
        assert_eq!(interpolate(2.0, &[0.0, 1.0], &[10.0, 20.0]), 20.0);
    }

    #[test]
    fn negotiation_glare_rules() {
        assert_eq!(negotiation_action(false, 0, 0), NegotiationAction::MakeOffer);
        assert_eq!(negotiation_action(true, 0, 0), NegotiationAction::Wait);
        assert_eq!(negotiation_action(true, 1, 1), NegotiationAction::RollbackAndAnswer);
        assert_eq!(negotiation_action(false, 1, 1), NegotiationAction::IgnoreOffer);
        assert_eq!(negotiation_action(true, 0, 1), NegotiationAction::Answer);
    }

    #[test]
    fn quality_and_bitrate_prioritize_audio() {
        assert_eq!(network_quality(0.05, 0.005, 0.0), 4);
        assert_eq!(network_quality(0.9, 0.005, 0.0), 1);
        assert_eq!(network_quality(0.05, 0.005, 0.2), 1);
        let weak = bitrate_plan(1, false, false);
        assert!(weak.video_bps <= 120_000);
        assert!(weak.audio_bps >= 24_000);
        let saver = bitrate_plan(4, true, false);
        assert!(saver.video_bps < bitrate_plan(4, false, false).video_bps);
        assert_eq!(bitrate_plan(4, false, true).video_bps, 0);
    }

    #[test]
    fn codec_preference_hardware_first() {
        assert!(codec_preference_score("video/H264") < codec_preference_score("video/VP8"));
        assert!(codec_preference_score("video/VP9") < codec_preference_score("video/AV1"));
        assert_eq!(codec_preference_score("video/unknown"), 99);
    }

    #[test]
    fn search_and_queue_decisions() {
        assert!(search_score("Halo dunia", "halo", 0.0) > search_score("Halo dunia", "halo", 90.0));
        assert_eq!(search_score("Halo dunia", "tidakada", 0.0), 0.0);
        assert!(search_score("rapat besok pagi", "besok rapat", 0.0) > 0.0);
        assert_eq!(queue_decision(0, false, true), 0);
        assert_eq!(queue_decision(0, false, false), 1);
        assert_eq!(queue_decision(8, false, true), 2);
        assert_eq!(queue_decision(0, true, true), 3);
        assert_eq!(reconnect_delay_ms(1), 1000);
        assert_eq!(reconnect_delay_ms(99), 15_000);
    }
}
