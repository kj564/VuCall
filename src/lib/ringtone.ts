'use client'

import * as React from 'react'

/**
 * Nada dering/ringback sangat ringan: osilator WebAudio, tanpa file audio.
 *
 * Kebijakan autoplay: AudioContext yang dibuat tanpa gestur pengguna mulai
 * dalam keadaan suspended. Kami mencoba resume; bila browser menolak,
 * nada mulai pada gestur pertama berikutnya (pointer/key) selama panggilan
 * masih berdering — tidak pernah memaksa bunyi di luar izin browser.
 * Getar hanya untuk panggilan masuk dan dilewati bila pengguna memilih
 * reduced-motion.
 */

export type RingKind = 'incoming' | 'ringback'

export function startRingtone(kind: RingKind): () => void {
  if (typeof window === 'undefined') return () => {}
  let stopped = false
  let ctx: AudioContext | null = null
  let timer: number | null = null
  let vibrateTimer: number | null = null

  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  if (kind === 'incoming' && !reducedMotion && 'vibrate' in navigator) {
    const buzz = () => {
      if (!stopped) navigator.vibrate([220, 120, 220])
    }
    buzz()
    vibrateTimer = window.setInterval(buzz, 2400)
  }

  const burst = () => {
    if (stopped || !ctx || ctx.state !== 'running') return
    const now = ctx.currentTime
    const gain = ctx.createGain()
    gain.gain.setValueAtTime(0, now)
    gain.gain.linearRampToValueAtTime(kind === 'incoming' ? 0.12 : 0.05, now + 0.03)
    gain.gain.setValueAtTime(kind === 'incoming' ? 0.12 : 0.05, now + 0.75)
    gain.gain.linearRampToValueAtTime(0, now + 0.9)
    gain.connect(ctx.destination)
    // Dua nada lembut ala Messenger, bukan bunyi alarm.
    for (const [freq, at] of [
      [659.25, 0],
      [880, 0.28],
    ] as const) {
      const osc = ctx.createOscillator()
      osc.type = 'sine'
      osc.frequency.value = freq
      osc.connect(gain)
      osc.start(now + at)
      osc.stop(now + 0.92)
    }
  }

  const unlock = () => {
    void ctx?.resume().then(burst).catch(() => {})
  }

  try {
    const AC =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (AC) {
      ctx = new AC()
      if (ctx.state === 'running') burst()
      else {
        void ctx.resume().then(burst).catch(() => {})
        document.addEventListener('pointerdown', unlock, { once: true, passive: true })
        document.addEventListener('keydown', unlock, { once: true })
      }
      timer = window.setInterval(burst, kind === 'incoming' ? 2400 : 4000)
    }
  } catch {
    /* WebAudio tidak tersedia: banner visual tetap tampil */
  }

  return () => {
    stopped = true
    if (timer) window.clearInterval(timer)
    if (vibrateTimer) window.clearInterval(vibrateTimer)
    document.removeEventListener('pointerdown', unlock)
    document.removeEventListener('keydown', unlock)
    if ('vibrate' in navigator) navigator.vibrate(0)
    void ctx?.close().catch(() => {})
    ctx = null
  }
}

/** Bunyikan nada selama `active` true; berhenti bersih saat false/unmount. */
export function useRingtone(active: boolean, kind: RingKind) {
  React.useEffect(() => {
    if (!active) return
    return startRingtone(kind)
  }, [active, kind])
}
