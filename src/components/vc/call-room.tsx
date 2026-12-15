'use client'

import '@/app/lazy.css'

import React, { useEffect, useRef, useState } from 'react'
import { navigate, useSearchParamsState } from '@/lib/router'
import { ArrowLeft, Eye, EyeOff, PhoneOff, Share2 } from 'lucide-react'
import { api } from '@/lib/api'
import { apiExtras } from '@/lib/api-extras'
import { ensureCrypto, useAuthStore } from '@/lib/auth'
import { decryptMessage, encryptMessage, fromB64, toB64 } from '@/lib/crypto'
import { ChatPanel } from './chat-panel'
import { Signaling, type IncomingSignal } from '@/lib/signaling'
import { CallManager, acquireLocalMedia, type AcquiredMedia, type CallStatus } from '@/lib/webrtc'
import { useVCStore } from '@/lib/vc-store'
import { useToast } from '@/hooks/use-toast'
import { cn } from '@/lib/utils'
import { VideoTile } from './video-tile'
import { CallControls } from './call-controls'
import { ReconnectingOverlay } from './reconnecting-overlay'
import { CallTimer } from './call-timer'
import { QualityBars } from './quality-bars'
import { PreJoin } from './pre-join'
import { ReactionsOverlay, ReactionPicker } from './reactions-overlay'
import { useRingtone } from '@/lib/ringtone'

// iOS Safari exposes Picture-in-Picture via webkit-prefixed methods that
// aren't in the standard lib typings.
type IOSVideo = HTMLVideoElement & {
  webkitRequestPictureInPicture?: () => Promise<unknown> | void
  webkitSetPresentationMode?: (mode: 'picture-in-picture' | 'inline') => void
  webkitPresentationMode?: string
  webkitSupportsPictureInPicture?: boolean
}

/** Enter native Picture-in-Picture on a video, trying the standard API first
 *  then the iOS webkit variants. Returns true on success. */
async function enterPiP(v: HTMLVideoElement): Promise<boolean> {
  const el = v as IOSVideo
  // Standard API (Chrome/Firefox/desktop Safari).
  if (
    typeof document !== 'undefined' &&
    document.pictureInPictureEnabled &&
    typeof el.requestPictureInPicture === 'function'
  ) {
    try {
      await el.requestPictureInPicture()
      return true
    } catch {
      /* fall through to webkit */
    }
  }
  // iOS Safari webkit API.
  if (
    el.webkitSupportsPictureInPicture &&
    typeof el.webkitRequestPictureInPicture === 'function'
  ) {
    try {
      await (el.webkitRequestPictureInPicture as () => Promise<unknown>)()
      return true
    } catch {
      /* fall through */
    }
  }
  if (typeof el.webkitSetPresentationMode === 'function') {
    try {
      el.webkitSetPresentationMode('picture-in-picture')
      return true
    } catch {
      /* ignore */
    }
  }
  return false
}

export function CallRoom() {
  const searchParams = useSearchParamsState()
  const roomId = searchParams.get('room') || ''
  const peerParamId = searchParams.get('peer') || ''
  const peerName = searchParams.get('name') || roomId
  const callMode = searchParams.get('mode') === 'audio' ? 'audio' : 'video'
  const callDirection = searchParams.get('direction') === 'incoming' ? 'incoming' : 'outgoing'
  const callId = searchParams.get('callId') || ''
  const { toast } = useToast()
  const authReady = useAuthStore((state) => state.ready)
  const authUser = useAuthStore((state) => state.user)
  const authPrivateKey = useAuthStore((state) => state.privateKey)
  const unlock = useAuthStore((state) => state.unlock)
  const initAuth = useAuthStore((state) => state.init)
  const [unlockPassword, setUnlockPassword] = useState('')
  const [unlockError, setUnlockError] = useState('')
  const [unlocking, setUnlocking] = useState(false)

  useEffect(() => {
    void initAuth()
  }, [initAuth])


  const {
    status,
    statusDetail,
    localStream,
    remoteStream,
    micOn,
    camOn,
    reconnectAttempt,
    error,
    callStartedAt,
    networkQuality,
    pipActive,
    selfHidden,
    sharing,
    fullscreen,
    mirror,
    facing,
    setRoom,
    setStatus,
    setLocalStream,
    setRemoteStream,
    setMic,
    setCam,
    setReconnectAttempt,
    setError,
    startCallTimer,
    setNetworkQuality,
    setPipActive,
    setSelfHidden,
    setSharing,
    setFullscreen,
    setMirror,
    setFacing,
    chatOpen,
    chatMessages,
    unreadCount,
    setChatOpen,
    pushChat,
    reactions,
    pushReaction,
    dropReaction,
    reset: resetCallStore,
  } = useVCStore()
  const peerPubKeyRef = useRef<Uint8Array | null>(null)
  const peerIdRef = useRef<string | null>(null)

  // State panggilan sebelumnya tidak boleh bocor ke panggilan berikutnya
  // (stream mati, timer lama, status ended).
  useEffect(() => {
    resetCallStore()
    return () => resetCallStore()
  }, [resetCallStore])

  // Derived status flags (declared up-front so the effects below can reference
  // them without hitting the temporal dead zone).
  const connected = status === 'connected'
  const showWaiting = status === 'waiting'
  const showReconnecting = status === 'reconnecting'
  const showFailed = status === 'failed'
  const showEnded = status === 'ended' && !remoteStream
  const requestingMedia = status === 'requesting-media'

  const managerRef = useRef<CallManager | null>(null)
  const signalingRef = useRef<Signaling | null>(null)
  const pendingSignals = useRef<IncomingSignal[]>([])
  const wrapperRef = useRef<HTMLDivElement>(null)
  const mediaRef = useRef<AcquiredMedia | null>(null)
  const mediaCleanupRef = useRef<(() => void) | null>(null)
  const localStreamRef = useRef<MediaStream | null>(null)
  const [copied, setCopied] = useState(false)
  const [joined, setJoined] = useState(false)
  const [canSwitchCamera, setCanSwitchCamera] = useState(false)
  const [canShareScreen] = useState(
    () => typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function',
  )
  const [deviceState, setDeviceState] = useState({ hasMic: true, hasCam: true, synthetic: false })
  const [showEffects, setShowEffects] = useState(false)
  const [dataSaver, setDataSaver] = useState(
    () => typeof window !== 'undefined' && localStorage.getItem('vucall:data-saver') === '1',
  )
  const toggleDataSaver = () => {
    setDataSaver((previous) => {
      const next = !previous
      try {
        localStorage.setItem('vucall:data-saver', next ? '1' : '0')
      } catch {}
      managerRef.current?.setDataSaver(next)
      toast({
        title: next ? 'Mode hemat data aktif' : 'Mode hemat data mati',
        description: next
          ? 'Video diturunkan, audio tetap diprioritaskan.'
          : 'Kualitas video mengikuti jaringan.',
      })
      return next
    })
  }

  // Detect whether the current device exposes more than one camera.
  useEffect(() => {
    let alive = true
    const refreshCameraSupport = async () => {
      try {
        const devices = await navigator.mediaDevices.enumerateDevices()
        if (alive) setCanSwitchCamera(devices.filter((device) => device.kind === 'videoinput').length > 1)
      } catch {
        if (alive) setCanSwitchCamera(false)
      }
    }
    void refreshCameraSupport()
    navigator.mediaDevices?.addEventListener?.('devicechange', refreshCameraSupport)
    return () => {
      alive = false
      navigator.mediaDevices?.removeEventListener?.('devicechange', refreshCameraSupport)
    }
  }, [localStream])

  // Keep a ref in sync with the store's localStream so toggle handlers (which
  // run during pre-join, before the manager exists) can flip track.enabled.
  useEffect(() => {
    localStreamRef.current = localStream
  }, [localStream])

  // Acquire local media on mount (for the pre-join preview + reuse when joined).
  // Done BEFORE signaling so the user sees their camera instantly, independent
  // of the signaling socket (which may be slow/blocked in an iframe).
  useEffect(() => {
    if (!roomId) return
    let disposed = false
    void acquireLocalMedia('user', {
      dataSaver: localStorage.getItem('vucall:data-saver') === '1',
      audioOnly: callMode === 'audio',
    }).then((acq) => {
      if (disposed) {
        acq.cleanup()
        return
      }
      mediaRef.current = acq
      mediaCleanupRef.current = acq.cleanup
      setDeviceState({ hasMic: acq.hasMic, hasCam: acq.hasCam, synthetic: acq.synthetic })
      setLocalStream(acq.stream)
      setMic(acq.hasMic)
      setCam(callMode === 'audio' ? false : acq.camEnabled)
    })
    return () => {
      disposed = true
      mediaCleanupRef.current?.()
      mediaCleanupRef.current = null
      mediaRef.current = null
    }
  }, [roomId, callMode])

  // Connect Worker signaling after "Join call". The CallManager is created when
  // a peer is DISCOVERED (onPeerJoined) — serverless, symmetric glare.
  useEffect(() => {
    if (!roomId || !joined) return
    let disposed = false

    const createManager = (polite: boolean) => {
      if (managerRef.current || disposed) return
      const manager = new CallManager(signaling, polite, {
        onRemoteStream: (s) => {
          if (!disposed) setRemoteStream(s)
        },
        onStatus: (st: CallStatus, detail?: string) => {
          if (disposed) return
          setStatus(st, detail)
          if (st === 'connected') {
            startCallTimer()
            const { token } = useAuthStore.getState()
            if (token && callId && callDirection === 'incoming') {
              void apiExtras.updateCall(token, callId, 'answered').catch(() => {})
            }
          }
        },
        onReconnectAttempt: (n: number) => {
          if (!disposed) setReconnectAttempt(n)
        },
        onError: (m: string) => {
          if (disposed) return
          setError(m)
          toast({ title: m })
        },
        onQuality: (q) => {
          if (!disposed) setNetworkQuality(q)
        },
      }, { dataSaver: localStorage.getItem('vucall:data-saver') === '1', audioOnly: callMode === 'audio' })
      managerRef.current = manager
      // Drain any signals that arrived before the manager was ready.
      for (const m of pendingSignals.current) {
        void manager.handleSignal(m)
      }
      pendingSignals.current = []
      // Reuse the media acquired during pre-join.
      void manager.start(mediaRef.current ?? undefined).then(() => {
        if (disposed) {
          manager.close()
          return
        }
        if (mirror && manager.getFacing() === 'user') {
          void manager.setMirrored(true)
        }
        const ls = manager.getLocalStream()
        if (ls) setLocalStream(ls)
      })
    }

    const signaling = new Signaling({
      onConnect: () => {
        if (disposed) return
        setStatus('waiting', 'menunggu teman bergabung')
      },
      onError: (message: string) => {
        if (disposed) return
        setError(message)
        setStatus('failed', 'signaling-error')
        toast({ title: 'Gagal menghubungkan', description: message })
      },
      onPeerJoined: (info: { from: string; polite: boolean }) => {
        if (disposed) return
        setRoom(roomId, info.polite ? 'callee' : 'caller')
        peerIdRef.current = info.from
        // Resolve the peer's identity public key for in-call E2EE chat.
        const { token } = useAuthStore.getState()
        if (token) {
          void apiExtras
            .getUser(token, info.from)
            .then(({ user: peer }) => {
              if (peer.identityPublicKey) {
                peerPubKeyRef.current = fromB64(peer.identityPublicKey)
              }
            })
            .catch(() => {})
        }
        createManager(info.polite)
      },
      onChat: (envelopeB64: string) => {
        // Ciphertext only on the wire; decrypt locally with our identity key.
        void (async () => {
          const { privateKey, publicKey } = useAuthStore.getState()
          if (!privateKey || !publicKey || !peerPubKeyRef.current) return
          try {
            await ensureCrypto()
            const text = await decryptMessage(
              privateKey,
              publicKey,
              peerPubKeyRef.current,
              fromB64(envelopeB64),
            )
            pushChat({ id: crypto.randomUUID(), from: 'peer', text, ts: Date.now() })
          } catch {
            pushChat({
              id: crypto.randomUUID(),
              from: 'system',
              text: 'Pesan terenkripsi tidak dapat dibuka (kunci tidak cocok).',
              ts: Date.now(),
            })
          }
        })()
      },
      onPeerLeft: () => {
        managerRef.current?.onPeerLeft()
      },
      onSignal: (msg: IncomingSignal) => {
        if (msg.type === 'reaction') {
          const data = msg.data as { emoji?: unknown }
          if (typeof data.emoji === 'string') {
            pushReaction({ id: crypto.randomUUID(), emoji: data.emoji, from: 'peer', ts: Date.now() })
          }
          return
        }
        if (managerRef.current) {
          void managerRef.current.handleSignal(msg)
        } else {
          pendingSignals.current.push(msg)
        }
      },
    })
    signalingRef.current = signaling
    signaling.connect()
    void signaling.joinRoom(roomId)

    return () => {
      disposed = true
      if (typeof document !== 'undefined' && document.pictureInPictureElement) {
        document.exitPictureInPicture().catch(() => {})
      }
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {})
      }
      managerRef.current?.close()
      managerRef.current = null
      signaling.leaveRoom()
      signaling.disconnect()
      signalingRef.current = null
      pendingSignals.current = []
    }
     
  }, [roomId, joined, callId, callDirection])

  // Attach native Picture-in-Picture listeners to the remote <video> so the
  // toolbar reflects real OS PiP state (e.g. when the user closes the floating
  // window from the OS). Re-attach when the remote stream changes.
  // Fix: use STABLE named handlers (not inline arrows) so removeEventListener
  // actually matches the ones added (audit finding: memory leak from mismatched
  // arrow functions).
  const onEnterPiP = React.useRef(() => {})
  const onLeavePiP = React.useRef(() => {})
  useEffect(() => {
    onEnterPiP.current = () => setPipActive(true)
    onLeavePiP.current = () => setPipActive(false)
  }, [])
  useEffect(() => {
    if (typeof document === 'undefined') return
    let v: HTMLVideoElement | null
    const attach = () => {
      v = document.querySelector<HTMLVideoElement>('[data-vc="remote"] video')
      if (!v) return
      v.addEventListener('enterpictureinpicture', onEnterPiP.current)
      v.addEventListener('leavepictureinpicture', onLeavePiP.current)
    }
    const id = window.setTimeout(attach, 120)
    return () => {
      window.clearTimeout(id)
      if (v) {
        v.removeEventListener('enterpictureinpicture', onEnterPiP.current)
        v.removeEventListener('leavepictureinpicture', onLeavePiP.current)
      }
    }
     
  }, [remoteStream])

  // Track native full-screen state so the button reflects reality (e.g. when
  // the user exits via Esc).
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onFsChange = () =>
      setFullscreen(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [])

  // Ringback lembut saat menunggu lawan menjawab (setelah gestur Join,
  // jadi patuh kebijakan autoplay). Berhenti saat terhubung/berakhir.
  useRingtone(
    joined && callDirection === 'outgoing' && (status === 'waiting' || status === 'connecting'),
    'ringback',
  )

  // PiP is user-initiated only; switching tabs/apps won't force PiP or
  // silently disable the camera track.

  function handleEnd() {
    if (typeof document !== 'undefined') {
      if (document.pictureInPictureElement) {
        document.exitPictureInPicture().catch(() => {})
      }
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {})
      }
    }
    managerRef.current?.close()
    signalingRef.current?.leaveRoom()
    const { token } = useAuthStore.getState()
    if (token && callId) {
      const nextStatus = callDirection === 'incoming' && !connected ? 'declined' : 'ended'
      void apiExtras.updateCall(token, callId, nextStatus).catch(() => {})
    }
    navigate(peerParamId ? `/?chat=${encodeURIComponent(peerParamId)}` : '/')
  }

  function handleReaction(emoji: string) {
    pushReaction({ id: crypto.randomUUID(), emoji, from: 'me', ts: Date.now() })
    signalingRef.current?.sendSignal('reaction', { emoji })
  }

  /** Mic/camera toggles work in BOTH pre-join (no manager yet) and in-call:
   *  flip the localStream track's `enabled` (the source of truth for what's
   *  sent) + sync the store. */
  function handleToggleMic() {
    const t = localStreamRef.current?.getAudioTracks()[0]
    if (!t || !deviceState.hasMic) {
      toast({ title: 'Mikrofon tidak tersedia', description: 'Izinkan mikrofon di pengaturan browser.' })
      return
    }
    t.enabled = !t.enabled
    setMic(t.enabled)
  }
  function handleToggleCam() {
    const t = localStreamRef.current?.getVideoTracks()[0]
    if (!t || !deviceState.hasCam) {
      toast({ title: 'Kamera tidak tersedia', description: 'Izinkan kamera di pengaturan browser.' })
      return
    }
    t.enabled = !t.enabled
    setCam(t.enabled)
  }
  async function handleSwitchCamera() {
    const ok = await managerRef.current?.switchCamera()
    if (!ok) {
      toast({ title: 'Tidak dapat mengganti kamera', description: 'Kamera lain mungkin sedang dipakai aplikasi lain.' })
      return
    }
    setFacing(managerRef.current?.getFacing() ?? 'user')
    // After switching, re-apply the mirror canvas if the front cam + setting on.
    const m = managerRef.current
    if (m) {
      await m.setMirrored(mirror && m.getFacing() === 'user' && !sharing)
      const ls = m.getLocalStream()
      if (ls) setLocalStream(ls)
    }
  }

  /** Toggle the front-camera mirror — applies a canvas pipeline so the SENT
   *  stream (not just the local preview) is mirrored. Back camera is never
   *  mirrored. */
  async function handleToggleMirror() {
    const next = !mirror
    setMirror(next)
    const m = managerRef.current
    if (m && facing === 'user' && !sharing) {
      await m.setMirrored(next)
      const ls = m.getLocalStream()
      if (ls) setLocalStream(ls)
    }
  }

  /** Instagram "Join call" — proceed from the pre-join screen into the call. */
  function handleJoin() {
    setJoined(true)
  }

  /** "Test speaker" — play a short audible tone so the user can verify their
   *  output device before joining. */
  function handleTestSpeaker() {
    try {
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext
      const ac = new AC()
      const osc = ac.createOscillator()
      const gain = ac.createGain()
      gain.gain.value = 0.18
      osc.frequency.value = 440
      osc.connect(gain)
      gain.connect(ac.destination)
      osc.start()
      window.setTimeout(() => {
        try {
          osc.stop()
        } catch {
          /* ignore */
        }
        // ac.close() returns a promise that rejects if already closed —
        // swallow it to avoid an unhandled "Cannot close a closed
        // AudioContext" rejection.
        ac.close().catch(() => {})
      }, 1200)
    } catch {
      /* AudioContext unavailable */
    }
  }

  /** "Share your screen" — swap the video sender's track for a display-media
   *  track. When sharing STOPS, re-apply the mirror canvas if the setting is on
   *  (front cam) so the sent stream stays mirrored. */
  async function handleToggleScreenShare() {
    const wasSharing = managerRef.current?.isScreenSharing() ?? false
    const ok = await managerRef.current?.toggleScreenShare()
    const nowSharing = managerRef.current?.isScreenSharing() ?? false
    setSharing(nowSharing)
    if (!ok && !wasSharing) {
      toast({ title: 'Tidak dapat berbagi layar.', description: 'Izinkan akses layar.' })
    }
    // If we just STOPPED sharing, restore the mirror canvas if applicable.
    const m = managerRef.current
    if (m && wasSharing && !nowSharing && mirror && m.getFacing() === 'user') {
      await m.setMirrored(true)
      const ls = m.getLocalStream()
      if (ls) setLocalStream(ls)
    } else if (m) {
      const ls = m.getLocalStream()
      if (ls) setLocalStream(ls)
    }
  }

  /** "Enter full screen" on the video wrapper (native Fullscreen API). */
  async function handleToggleFullscreen() {
    const el = wrapperRef.current
    if (!el) return
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen()
      } else {
        await el.requestFullscreen()
      }
    } catch {
      /* fullscreen may be blocked — ignore */
    }
  }

  /** Real, native Picture-in-Picture on the remote video (OS-level floating
   *  window that persists across tabs/apps — like FaceTime/WhatsApp on iOS).
   *  Tries the standard API then the iOS webkit variants. */
  async function togglePiP() {
    if (typeof document === 'undefined') return
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture()
        return
      }
      const v = document.querySelector<HTMLVideoElement>('[data-vc="remote"] video') as IOSVideo | null
      if (v && v.webkitPresentationMode === 'picture-in-picture' && typeof v.webkitSetPresentationMode === 'function') {
        v.webkitSetPresentationMode('inline')
        return
      }
      if (!v) {
        toast({ title: 'Belum ada video untuk PiP.' })
        return
      }
      const ok = await enterPiP(v)
      if (!ok) toast({ title: 'PiP tidak didukung di browser ini.' })
    } catch {
      toast({ title: 'PiP tidak didukung di browser ini.' })
    }
  }

  /** In-call chat is E2EE: encrypt with the Rust/WASM core, relay the
   *  ciphertext envelope over signaling, and store the same ciphertext via
   *  the API so it appears in conversation history. Never plaintext. */
  async function handleSendChat(text: string) {
    const { token, privateKey, publicKey } = useAuthStore.getState()
    if (!privateKey || !publicKey || !peerPubKeyRef.current || !peerIdRef.current) {
      toast({ title: 'Chat terenkripsi belum siap (kunci peer belum diketahui).' })
      return
    }
    try {
      await ensureCrypto()
      const envelope = await encryptMessage(privateKey, publicKey, peerPubKeyRef.current, text)
      const envelopeB64 = toB64(envelope)
      signalingRef.current?.sendSignal('chat', { envelope: envelopeB64 })
      pushChat({ id: crypto.randomUUID(), from: 'me', text, ts: Date.now() })
      if (token) {
        void api
          .sendMessage(token, peerIdRef.current, envelopeB64, `call-${crypto.randomUUID()}`)
          .catch(() => {})
      }
    } catch {
      toast({ title: 'Gagal mengenkripsi pesan.' })
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      toast({ title: 'Gagal menyalin tautan', description: 'Salin alamat halaman secara manual.' })
    }
  }

  // Deep-link / reload: session persists but the E2EE private key stays
  // wrapped. Unlock inline instead of failing after tapping Join.
  if (!joined && authReady && (!authUser || !authPrivateKey)) {
    return (
      <div className="flex h-[100dvh] w-full items-center justify-center bg-black p-5 text-white">
        <form
          className="w-full max-w-sm rounded-[28px] bg-[#242526] p-6 ring-1 ring-white/10"
          onSubmit={(event) => {
            event.preventDefault()
            if (!authUser) {
              navigate('/')
              return
            }
            setUnlocking(true)
            setUnlockError('')
            void unlock(unlockPassword)
              .then(() => setUnlockPassword(''))
              .catch(() => setUnlockError('Kata sandi salah atau kunci tidak dapat dibuka.'))
              .finally(() => setUnlocking(false))
          }}
        >
          <h1 className="text-xl font-bold">
            {authUser ? 'Buka kunci enkripsi' : 'Masuk untuk menelepon'}
          </h1>
          <p className="mt-2 text-sm leading-6 text-white/55">
            {authUser
              ? `Masukkan kata sandi ${authUser.email} untuk membuka kunci chat dan panggilan terenkripsi di perangkat ini.`
              : 'Panggilan VuCall memakai akun agar chat dan media terenkripsi end-to-end.'}
          </p>
          {authUser ? (
            <input
              type="password"
              value={unlockPassword}
              onChange={(event) => setUnlockPassword(event.target.value)}
              placeholder="Kata sandi"
              autoComplete="current-password"
              className="mt-4 h-12 w-full rounded-2xl bg-[#3a3b3c] px-4 text-white outline-none placeholder:text-white/40 focus:ring-2 focus:ring-[#0084ff]"
            />
          ) : null}
          {unlockError ? <p className="mt-3 text-sm text-[#ff6b81]">{unlockError}</p> : null}
          <button
            type="submit"
            disabled={unlocking || (Boolean(authUser) && !unlockPassword)}
            className="mt-4 h-12 w-full rounded-full bg-[#0084ff] font-semibold text-white disabled:opacity-50"
          >
            {unlocking ? 'Membuka…' : authUser ? 'Buka kunci' : 'Masuk'}
          </button>
          <button
            type="button"
            onClick={() => navigate(peerParamId ? `/?chat=${encodeURIComponent(peerParamId)}` : '/')}
            className="mt-2 h-11 w-full rounded-full font-medium text-[#2d88ff] hover:bg-white/5"
          >
            Kembali ke Chats
          </button>
        </form>
      </div>
    )
  }

  // ---- Pre-join screen (Messenger-style device setup before joining) ----
  if (!joined && !showFailed && !showEnded) {
    return (
      <PreJoin
        localStream={localStream}
        micOn={micOn}
        camOn={camOn}
        mirror={mirror}
        roomId={roomId}
        displayName={peerName}
        mode={callMode}
        hasMic={deviceState.hasMic}
        hasCam={deviceState.hasCam}
        synthetic={deviceState.synthetic}
        dataSaver={dataSaver}
        onToggleDataSaver={toggleDataSaver}
        onBack={() => navigate(peerParamId ? `/?chat=${encodeURIComponent(peerParamId)}` : '/')}
        onToggleMic={handleToggleMic}
        onToggleCam={handleToggleCam}
        onToggleMirror={handleToggleMirror}
        onTestSpeaker={handleTestSpeaker}
        onJoin={handleJoin}
        copied={copied}
        onCopyLink={copyLink}
      />
    )
  }

  // ---- Failed / Ended screens ----
  if (showFailed || showEnded) {
    const isEnded = status === 'ended'
    return (
      <div className="flex h-[100dvh] w-full flex-col items-center justify-center gap-4 bg-black p-6 text-center text-white">
        <div className="flex size-20 items-center justify-center rounded-full bg-[#242526] ring-1 ring-white/10">
          <PhoneOff className="size-8 text-[#f02849]" />
        </div>
        <h1 className="text-xl font-bold">
          {isEnded ? 'Panggilan berakhir' : 'Tidak dapat memulai panggilan'}
        </h1>
        <p className="max-w-sm text-sm leading-6 text-white/55">
          {isEnded
            ? 'Teman Anda telah meninggalkan panggilan.'
            : error || 'Terjadi masalah saat menghubungkan. Silakan coba lagi.'}
        </p>
        <button
          type="button"
          onClick={() => navigate('/')}
          className="mt-2 inline-flex items-center gap-2 rounded-full bg-[#0084ff] px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-[#0073e6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
        >
          <ArrowLeft className="size-4" aria-hidden="true" />
          Kembali ke lobby
        </button>
      </div>
    )
  }

  // ---- Active call: Messenger-style full-bleed remote video, floating PiP, bottom toolbar. ----
  return (
    <div ref={wrapperRef} className="relative flex h-[100dvh] w-full overflow-hidden bg-black text-white">
      <div className="relative min-w-0 flex-1 overflow-hidden bg-black">
        <div data-vc="remote" className="absolute inset-0">
          <VideoTile
            stream={remoteStream}
            objectCover={false}
            muted={false}
            aria-label="Video lawan bicara"
            className="h-full w-full"
            placeholder={
              <div className="flex h-full w-full flex-col items-center justify-center gap-4 bg-[radial-gradient(circle_at_50%_38%,rgba(0,132,255,0.22),transparent_24rem)] px-6 text-center">
                <div className="vox-idle relative flex size-24 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] via-[#7b2ff7] to-[#f107a3] text-2xl font-bold shadow-2xl shadow-[#0084ff]/20">
                  {peerName.slice(0, 2).toUpperCase() || 'VC'}
                  <span className="absolute bottom-1 right-1 size-6 rounded-full border-4 border-black bg-[#31a24c]" />
                </div>
                <div>
                  <p className="text-lg font-semibold">{peerName}</p>
                  <p className="mt-1 text-sm text-white/60">
                  {showWaiting
                    ? callMode === 'audio' ? 'Memanggil…' : 'Menunggu teman bergabung…'
                    : requestingMedia
                      ? 'Menyiapkan kamera dan mikrofon…'
                      : 'Menghubungkan…'}
                  </p>
                </div>
                {showWaiting && (
                  <button type="button" onClick={copyLink} className="mt-1 inline-flex min-h-11 items-center gap-2 rounded-full bg-[#0084ff] px-4 py-2 text-sm font-semibold text-white transition hover:bg-[#0073e6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">
                    <Share2 className="size-4" aria-hidden="true" /> {copied ? 'Tautan disalin' : 'Salin tautan undangan'}
                  </button>
                )}
              </div>
            }
          />
        </div>

        {!selfHidden ? (
          <div data-vc="local" className="absolute right-3 top-[calc(5rem+env(safe-area-inset-top))] z-20 aspect-[3/4] w-24 overflow-hidden rounded-[20px] bg-[#242526] shadow-2xl shadow-black/50 ring-1 ring-white/20 sm:right-5 sm:w-36 landscape:max-lg:w-24">
            <VideoTile
              stream={localStream}
              mirror={mirror && facing === 'user' && !sharing}
              muted
              objectCover
              aria-label={sharing ? 'Pratinjau berbagi layar' : 'Pratinjau kamera lokal'}
              className="h-full w-full"
              placeholder={
                <div className="flex h-full w-full items-center justify-center bg-zinc-900">
                  <span className="text-xs text-white/60">{camOn ? 'Kamera…' : 'Kamera mati'}</span>
                </div>
              }
            />
            <button type="button" aria-label="Sembunyikan pratinjau lokal" onClick={() => setSelfHidden(true)} className="absolute right-1 top-1 flex size-11 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur transition hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white">
              <EyeOff className="size-3.5" />
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => setSelfHidden(false)} className="absolute right-3 top-[calc(5rem+env(safe-area-inset-top))] z-20 flex min-h-11 items-center gap-1.5 rounded-full bg-black/55 px-3.5 py-2 text-xs font-medium text-white ring-1 ring-white/10 backdrop-blur transition hover:bg-black/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white sm:right-5">
            <Eye className="size-4" /> Tampilkan kamera
          </button>
        )}

        <div className="pointer-events-none absolute inset-x-0 top-0 z-20 bg-gradient-to-b from-black/70 via-black/35 to-transparent px-4 pb-10 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-5">
          <div className="flex items-center gap-3">
            <span className="relative flex size-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] via-[#7b2ff7] to-[#f107a3] text-sm font-bold">
              {peerName.slice(0, 2).toUpperCase() || 'VC'}
              <span className={cn('absolute bottom-0 right-0 size-3 rounded-full border-2 border-black', connected ? 'bg-[#31a24c]' : showReconnecting ? 'bg-amber-400' : 'bg-white/40')} />
            </span>
            <div className="min-w-0">
              <p className="truncate text-[15px] font-semibold leading-5">{peerName}</p>
              <div className="flex items-center gap-1.5 text-xs text-white/70">
                <span role="status" aria-live="polite">{connected ? 'Terhubung' : showReconnecting ? 'Menyambungkan kembali' : showWaiting ? callMode === 'audio' ? 'Memanggil' : 'Menunggu teman bergabung' : 'Menghubungkan'}</span>
                {connected && (
                  <>
                    <span className="text-white/35">·</span>
                    <CallTimer startedAt={callStartedAt} running={connected} />
                    <span className="text-white/35">·</span>
                    <QualityBars quality={networkQuality} />
                    <span>
                      {networkQuality >= 4
                        ? 'Sangat baik'
                        : networkQuality === 3
                          ? 'Baik'
                          : networkQuality === 2
                            ? 'Cukup'
                            : networkQuality === 1
                              ? 'Lemah'
                              : 'Terputus'}
                    </span>
                    {dataSaver ? <span className="rounded-full bg-white/15 px-2 py-0.5">Hemat data</span> : null}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>

        <ReconnectingOverlay
          visible={showReconnecting}
          attempt={reconnectAttempt || undefined}
          reason={showReconnecting ? statusDetail : undefined}
        />

        <ReactionsOverlay reactions={reactions} onDone={dropReaction} />

        {showEffects ? (
          <div className="absolute bottom-24 left-1/2 z-30 -translate-x-1/2">
            <ReactionPicker onSend={handleReaction} disabled={!connected} />
          </div>
        ) : null}

        <ChatPanel
          peerName={peerName}
          open={chatOpen}
          messages={chatMessages}
          onClose={() => setChatOpen(false)}
          onSend={(text) => void handleSendChat(text)}
        />
      </div>

      <div className="absolute bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-30 max-w-[calc(100vw-0.75rem)] -translate-x-1/2">
        <CallControls
          micOn={micOn}
          camOn={camOn}
          sharing={sharing}
          fullscreen={fullscreen}
          mirror={mirror && facing === 'user'}
          dataSaver={dataSaver}
          onToggleDataSaver={toggleDataSaver}
          onToggleMic={handleToggleMic}
          onToggleCam={handleToggleCam}
          onToggleScreenShare={handleToggleScreenShare}
          onToggleFullscreen={handleToggleFullscreen}
          onToggleMirror={handleToggleMirror}
          onSwitchCamera={handleSwitchCamera}
          onEnd={handleEnd}
          canSwitchCamera={canSwitchCamera}
          canShareScreen={canShareScreen}
          disabled={!joined || showFailed || showEnded}
          effectsOpen={showEffects}
          onToggleEffects={() => setShowEffects(!showEffects)}
          pipActive={pipActive}
          onTogglePiP={() => void togglePiP()}
          chatOpen={chatOpen}
          unreadCount={unreadCount}
          onToggleChat={() => setChatOpen(!chatOpen)}
        />
      </div>
    </div>
  )
}
