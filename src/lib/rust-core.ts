'use client'

import { getCoreExports, getCoreMemory } from './crypto'

/**
 * Wrapper tipis ke logika inti Rust/WASM (crypto/src/core_logic.rs):
 * motion vox-engine, keputusan signaling, antrean pesan, kualitas +
 * bitrate adaptif, skor codec, dan pencarian lokal.
 *
 * Modul ini hanya diimpor chunk lazy (thread/call/pencarian) agar tidak
 * menambah initial load. Bila WASM belum dimuat (mis. sebelum unlock),
 * fungsi mengembalikan fallback TS yang setara untuk keputusan sederhana;
 * setelah login/unlock inti Rust yang memutuskan.
 */

type CoreExports = {
  vc_alloc(len: number): number
  vc_dealloc(ptr: number, len: number): void
  vc_motion_spring(preset: number, tMs: number): number
  vc_motion_interpolate(
    value: number,
    inMin: number,
    inMax: number,
    outMin: number,
    outMax: number,
  ): number
  vc_negotiation_action(polite: number, state: number, event: number): number
  vc_reconnect_delay_ms(attempt: number): number
  vc_message_retry_delay_ms(attempt: number): number
  vc_network_quality(rttMs: number, jitterMs: number, lossPermille: number): number
  vc_bitrate_video_bps(quality: number, dataSaver: number, audioOnly: number): number
  vc_bitrate_audio_bps(quality: number, dataSaver: number, audioOnly: number): number
  vc_bitrate_max_framerate(quality: number, dataSaver: number, audioOnly: number): number
  vc_bitrate_scale_down_by(quality: number, dataSaver: number, audioOnly: number): number
  vc_codec_preference_score(ptr: number, len: number): number
  vc_search_score(
    textPtr: number,
    textLen: number,
    queryPtr: number,
    queryLen: number,
    ageDays: number,
  ): number
  vc_queue_decision(attempts: number, alreadySent: number, online: number): number
}

function core(): CoreExports | null {
  const exports = getCoreExports()
  if (!exports || typeof exports.vc_motion_spring !== 'function') return null
  return exports as unknown as CoreExports
}

export function rustCoreReady(): boolean {
  return core() !== null
}

/** Preset spring vox: 0 bouncy, 1 snappy, 2 smooth, 3 bubble, 4 banner, 5 panel. */
export function rustMotionSpring(preset: number, tMs: number): number | null {
  const value = core()?.vc_motion_spring(preset, Math.max(0, Math.round(tMs)))
  return typeof value === 'number' && value >= 0 ? value : null
}

export type NegotiationAction = 'offer' | 'answer' | 'ignore' | 'rollback-answer' | 'wait'

export function rustNegotiationAction(
  polite: boolean,
  signalingState: RTCSignalingState,
  event: 'negotiation-needed' | 'remote-offer' | 'remote-answer',
): NegotiationAction {
  const state =
    signalingState === 'stable'
      ? 0
      : signalingState === 'have-local-offer'
        ? 1
        : signalingState === 'have-remote-offer'
          ? 2
          : 3
  const eventCode = event === 'negotiation-needed' ? 0 : event === 'remote-offer' ? 1 : 2
  const code = core()?.vc_negotiation_action(polite ? 1 : 0, state, eventCode)
  if (code !== undefined) {
    return (['offer', 'answer', 'ignore', 'rollback-answer', 'wait'] as const)[code] ?? 'wait'
  }
  // Fallback setara core_logic.rs.
  if (event === 'negotiation-needed') return !polite && state === 0 ? 'offer' : 'wait'
  if (event === 'remote-offer') {
    if (state === 0) return 'answer'
    if (state === 1) return polite ? 'rollback-answer' : 'ignore'
  }
  return 'wait'
}

export function rustReconnectDelayMs(attempt: number): number {
  return core()?.vc_reconnect_delay_ms(attempt) ?? Math.min(15_000, 1000 * 2 ** Math.max(0, attempt - 1))
}

export function rustMessageRetryDelayMs(attempt: number): number {
  return core()?.vc_message_retry_delay_ms(attempt) ?? Math.min(30_000, 500 * 2 ** attempt)
}

export function rustNetworkQuality(
  rttSeconds: number | undefined,
  jitterSeconds: number,
  lossRatio: number,
): 0 | 1 | 2 | 3 | 4 {
  const value = core()?.vc_network_quality(
    Math.round((rttSeconds ?? 0) * 1000),
    Math.round(jitterSeconds * 1000),
    Math.round(lossRatio * 1000),
  )
  if (value !== undefined) return Math.min(4, Math.max(0, value)) as 0 | 1 | 2 | 3 | 4
  let quality = 4
  if (rttSeconds !== undefined) {
    if (rttSeconds > 0.8) quality = Math.min(quality, 1)
    else if (rttSeconds > 0.45) quality = Math.min(quality, 2)
    else if (rttSeconds > 0.25) quality = Math.min(quality, 3)
  }
  if (jitterSeconds > 0.08) quality = Math.min(quality, 1)
  else if (jitterSeconds > 0.04) quality = Math.min(quality, 2)
  if (lossRatio > 0.12) quality = Math.min(quality, 1)
  else if (lossRatio > 0.05) quality = Math.min(quality, 2)
  else if (lossRatio > 0.02) quality = Math.min(quality, 3)
  return quality as 0 | 1 | 2 | 3 | 4
}

export type BitratePlan = {
  videoBps: number
  audioBps: number
  maxFramerate: number
  scaleDownBy: number
}

export function rustBitratePlan(
  quality: number,
  dataSaver: boolean,
  audioOnly: boolean,
): BitratePlan {
  const exports = core()
  if (exports) {
    return {
      videoBps: exports.vc_bitrate_video_bps(quality, dataSaver ? 1 : 0, audioOnly ? 1 : 0),
      audioBps: exports.vc_bitrate_audio_bps(quality, dataSaver ? 1 : 0, audioOnly ? 1 : 0),
      maxFramerate: exports.vc_bitrate_max_framerate(
        quality,
        dataSaver ? 1 : 0,
        audioOnly ? 1 : 0,
      ),
      scaleDownBy: exports.vc_bitrate_scale_down_by(
        quality,
        dataSaver ? 1 : 0,
        audioOnly ? 1 : 0,
      ),
    }
  }
  if (audioOnly) return { videoBps: 0, audioBps: 32_000, maxFramerate: 0, scaleDownBy: 1 }
  const base =
    quality >= 4
      ? { videoBps: 900_000, audioBps: 40_000, maxFramerate: 24, scaleDownBy: 1 }
      : quality === 3
        ? { videoBps: 550_000, audioBps: 36_000, maxFramerate: 24, scaleDownBy: 1 }
        : quality === 2
          ? { videoBps: 280_000, audioBps: 32_000, maxFramerate: 20, scaleDownBy: 2 }
          : quality === 1
            ? { videoBps: 120_000, audioBps: 28_000, maxFramerate: 15, scaleDownBy: 3 }
            : { videoBps: 60_000, audioBps: 24_000, maxFramerate: 10, scaleDownBy: 4 }
  return dataSaver
    ? {
        videoBps: Math.max(60_000, Math.floor(base.videoBps / 2)),
        audioBps: Math.min(base.audioBps, 28_000),
        maxFramerate: Math.min(base.maxFramerate, 15),
        scaleDownBy: Math.max(base.scaleDownBy, 2),
      }
    : base
}

function withUtf8<T>(values: string[], run: (ptrs: number[], lens: number[]) => T): T | null {
  const exports = core()
  const memory = getCoreMemory()
  if (!exports || !memory) return null
  const encoder = new TextEncoder()
  const encoded = values.map((value) => encoder.encode(value))
  const ptrs: number[] = []
  try {
    for (const bytes of encoded) {
      if (bytes.length === 0) {
        ptrs.push(0)
        continue
      }
      const ptr = exports.vc_alloc(bytes.length)
      if (!ptr) return null
      ptrs.push(ptr)
      new Uint8Array(memory.buffer, ptr, bytes.length).set(bytes)
    }
    return run(
      ptrs,
      encoded.map((bytes) => bytes.length),
    )
  } finally {
    encoded.forEach((bytes, index) => {
      if (ptrs[index]) exports.vc_dealloc(ptrs[index], bytes.length)
    })
  }
}

export function rustCodecPreferenceScore(mimeType: string): number {
  const value = withUtf8([mimeType], ([ptr], [len]) =>
    core()!.vc_codec_preference_score(ptr, len),
  )
  if (value !== null) return value
  const mime = mimeType.toLowerCase()
  if (mime.includes('h264') || mime.includes('avc') || mime.includes('opus')) return 0
  if (mime.includes('vp9')) return 1
  if (mime.includes('av1')) return 2
  if (mime.includes('vp8')) return 3
  if (mime.includes('red') || mime.includes('ulpfec') || mime.includes('rtx')) return 50
  return 99
}

export function rustSearchScore(text: string, query: string, ageDays: number): number {
  const value = withUtf8([text, query], ([textPtr, queryPtr], [textLen, queryLen]) =>
    core()!.vc_search_score(textPtr, textLen, queryPtr, queryLen, ageDays),
  )
  if (value !== null) return value
  const needle = query.trim().toLowerCase()
  if (!needle) return 0
  const haystack = text.toLowerCase()
  if (haystack.includes(needle)) return 10 + 1 / (1 + Math.max(0, ageDays) / 30)
  const tokens = needle.split(/\s+/).filter(Boolean)
  return tokens.length && tokens.every((token) => haystack.includes(token))
    ? 4 + tokens.length
    : 0
}

export function rustQueueDecision(
  attempts: number,
  alreadySent: boolean,
  online: boolean,
): 'send' | 'wait' | 'drop' | 'duplicate' {
  const code = core()?.vc_queue_decision(attempts, alreadySent ? 1 : 0, online ? 1 : 0)
  if (code !== undefined) return (['send', 'wait', 'drop', 'duplicate'] as const)[code] ?? 'wait'
  if (alreadySent) return 'duplicate'
  if (attempts >= 8) return 'drop'
  return online ? 'send' : 'wait'
}
