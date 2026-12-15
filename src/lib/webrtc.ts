'use client'

import type { Signaling } from './signaling'
import {
  rustBitratePlan,
  rustCodecPreferenceScore,
  rustNegotiationAction,
  rustNetworkQuality,
  rustReconnectDelayMs,
} from './rust-core'

// STUN can help establish direct paths. For restrictive networks, VuCall
// fetches short-lived TURN credentials from a trusted HTTPS endpoint (Cloudflare
// Worker). Never put a permanent TURN API token in NEXT_PUBLIC_* variables.
const ICE_CONFIG_URL = process.env.NEXT_PUBLIC_ICE_CONFIG_URL || ''

const STUN_FALLBACK_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
]

// Retained as a compatibility export for any code importing ICE_SERVERS.
// CallManager uses getIceServers() so it can await the Worker response.
export const ICE_SERVERS: RTCIceServer[] = STUN_FALLBACK_SERVERS

type IceConfigResponse = {
  iceServers?: RTCIceServer[]
}

async function getIceServers(): Promise<RTCIceServer[]> {
  if (!ICE_CONFIG_URL) {
    console.warn('[vc] NEXT_PUBLIC_ICE_CONFIG_URL is not set; using STUN-only fallback. TURN may be required on restrictive networks.')
    return STUN_FALLBACK_SERVERS
  }

  const response = await fetch(ICE_CONFIG_URL, {
    method: 'GET',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
    // Jangan menggantung panggilan bila endpoint TURN lambat/mati:
    // start() jatuh ke STUN-only setelah batas ini.
    signal: AbortSignal.timeout(6000),
  })

  if (!response.ok) {
    throw new Error(`ICE configuration endpoint returned HTTP ${response.status}`)
  }

  const config = (await response.json()) as IceConfigResponse
  if (!Array.isArray(config.iceServers) || config.iceServers.length === 0) {
    throw new Error('ICE configuration endpoint returned no iceServers')
  }

  const hasUsableServer = config.iceServers.some((server) =>
    Array.isArray(server.urls) ? server.urls.length > 0 : Boolean(server.urls),
  )
  if (!hasUsableServer) {
    throw new Error('ICE configuration endpoint returned invalid server URLs')
  }

  console.info('[vc] loaded ICE server configuration', {
    serverCount: config.iceServers.length,
    hasTurn: config.iceServers.some((server) => {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls]
      return urls.some((url) => typeof url === 'string' && url.startsWith('turn'))
    }),
  })

  return config.iceServers
}

export type CallStatus =
  | 'idle'
  | 'requesting-media'
  | 'waiting'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'ended'
  | 'failed'

export type NetworkQuality = 0 | 1 | 2 | 3 | 4 // 0 = none, 4 = excellent

export type CallManagerHandlers = {
  onRemoteStream?: (stream: MediaStream | null) => void
  onStatus?: (status: CallStatus, detail?: string) => void
  onReconnectAttempt?: (attempt: number) => void
  onError?: (message: string) => void
  onQuality?: (quality: NetworkQuality) => void
}

/**
 * CallManager drives a single RTCPeerConnection between two browsers.
 *
 * Resilience design (this is what beats Instagram's "connection lost"):
 *  - Perfect-negotiation pattern so either side can (re)negotiate safely.
 *  - ICE restart + renegotiation on `failed`/`disconnected` ICE states.
 *  - Network online/offline listeners trigger recovery instead of tearing down.
 *  - A bounded retry loop with backoff — the call is only ended by the user,
 *    never auto-dropped by a transient network blip.
 */
export type CallManagerOptions = {
  dataSaver?: boolean
  audioOnly?: boolean
}

export class CallManager {
  private pc: RTCPeerConnection | null = null
  private signaling: Signaling
  private polite: boolean
  private handlers: CallManagerHandlers
  private dataSaver: boolean
  private audioOnly: boolean
  private currentQuality: NetworkQuality = 3
  private lastPlanKey = ''

  private localStream: MediaStream | null = null
  private senders: RTCRtpSender[] = []
  private peerPresent = false
  private status: CallStatus = 'idle'

  // Perfect-negotiation state
  private makingOffer = false
  private ignoreOffer = false

  // Buffered initial offer / candidates (until the peer is present)
  private pendingOffer: RTCSessionDescriptionInit | null = null
  private pendingCandidates: RTCIceCandidateInit[] = []
  // ICE can arrive before the remote SDP is installed; buffer it until then.
  private pendingRemoteCandidates: RTCIceCandidateInit[] = []

  // Reconnection bookkeeping
  private reconnectAttempts = 0
  private maxReconnectAttempts = 8
  private reconnecting = false
  private restartInProgress = false
  private disconnectedTimer: ReturnType<typeof setTimeout> | null = null
  private qualityTimer: ReturnType<typeof setInterval> | null = null
  private previousInboundPackets = new Map<string, { received: number; lost: number }>()
  // Signals that arrived before the RTCPeerConnection was built — replayed
  // once buildPeerConnection() finishes so nothing gets dropped during the
  // getUserMedia/setup window.
  private pendingSignals: Array<{ type: string; data: unknown }> = []
  private mediaFacing = 'user' as 'user' | 'environment'
  private micEnabled = true
  private camEnabled = true
  private usingSynthetic = false
  private syntheticCleanup: (() => void) | null = null
  // Screen-share state — the original camera video track is swapped out for a
  // display-media track on the video sender while sharing.
  private originalVideoTrack: MediaStreamTrack | null = null
  private sharing = false
  private screenStream: MediaStream | null = null
  private closed = false
  // Semua sinyal masuk diproses berurutan: offer/answer/ICE yang datang
  // bersamaan tidak boleh saling menyalip di RTCPeerConnection.
  private signalChain: Promise<void> = Promise.resolve()
  private reconnectWatchdog: ReturnType<typeof setTimeout> | null = null

  // Bound listeners for clean-up
  private onlineListener: (() => void) | null = null
  private offlineListener: (() => void) | null = null

  constructor(
    signaling: Signaling,
    polite: boolean,
    handlers: CallManagerHandlers,
    options: CallManagerOptions = {},
  ) {
    this.signaling = signaling
    this.polite = polite
    this.handlers = handlers
    this.dataSaver = Boolean(options.dataSaver)
    this.audioOnly = Boolean(options.audioOnly)
    signaling.setReconnectDelayProvider(rustReconnectDelayMs)
  }

  setDataSaver(enabled: boolean) {
    this.dataSaver = enabled
    this.lastPlanKey = ''
    void this.applyAdaptivePlan(this.currentQuality)
    // Hemat data nyata: turunkan juga resolusi/fps yang ditangkap kamera
    // (bukan hanya bitrate kirim), kecuali saat berbagi layar.
    const track = this.sharing ? null : this.localStream?.getVideoTracks()[0]
    if (track && track.readyState === 'live') {
      void track
        .applyConstraints({
          width: { ideal: enabled ? 480 : 640 },
          height: { ideal: enabled ? 270 : 360 },
          frameRate: { ideal: enabled ? 15 : 24, max: enabled ? 20 : 30 },
        })
        .catch(() => {})
    }
  }

  getDataSaver() {
    return this.dataSaver
  }

  get currentStatus() {
    return this.status
  }

  /** Acquire camera + mic (or use a pre-acquired stream), build the peer
   *  connection, and negotiate. Accepting a prebuilt stream lets the UI show
   *  the local camera immediately on mount, independent of signaling. */
  async start(prebuilt?: AcquiredMedia): Promise<MediaStream | null> {
    this.setStatus('requesting-media')
    let iceServers: RTCIceServer[]
    try {
      iceServers = await getIceServers()
    } catch (error) {
      // Endpoint TURN mati tidak boleh membatalkan panggilan yang mungkin
      // tetap berhasil direct/STUN; status jujur lewat log + kualitas.
      console.warn('[vc] ICE config gagal dimuat, memakai STUN-only:', error)
      iceServers = STUN_FALLBACK_SERVERS
    }
    if (this.closed) return null

    const acq = prebuilt ?? (await acquireLocalMedia(this.mediaFacing))
    this.usingSynthetic = acq.synthetic
    if (acq.synthetic && acq.cleanup) {
      this.syntheticCleanup = acq.cleanup
    }
    const stream = acq.stream
    this.localStream = stream
    // Sinkron dari track nyata: pilihan mute/kamera di pre-join (termasuk
    // mode audio) tidak boleh dibalik diam-diam saat manager dibuat.
    this.micEnabled = stream.getAudioTracks()[0]?.enabled ?? false
    this.camEnabled = stream.getVideoTracks()[0]?.enabled ?? false
    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (this.closed) return
        this.handlers.onError?.(
          track.kind === 'audio'
            ? 'Mikrofon terputus. Periksa perangkat audio kamu.'
            : 'Kamera terputus. Periksa perangkat video kamu.',
        )
      })
    }

    this.buildPeerConnection(stream, iceServers)
    this.attachNetworkListeners()
    this.startQualityMonitor()
    // Replay any signals that arrived while the peer connection was being set up.
    this.drainPendingSignals()

    // With serverless (MQTT) signaling, the manager is created when the peer
    // is already discovered → peerPresent = true. Both peers send offers
    // (symmetric glare), resolved by the polite/impolite roles.
    this.peerPresent = true
    this.setStatus('connecting')
    return stream
  }

  private buildPeerConnection(stream: MediaStream, iceServers: RTCIceServer[]) {
    const pc = new RTCPeerConnection({ iceServers })
    this.pc = pc

    for (const track of stream.getTracks()) {
      const sender = pc.addTrack(track, stream)
      this.senders.push(sender)
    }
    this.preferHardwareCodecs(pc)
    void this.applyAdaptivePlan(this.currentQuality)

    // Aggregate incoming audio/video tracks into one stable MediaStream.
    // Browsers may expose distinct stream objects (or streamless tracks) for
    // each kind; switching between those objects can leave remote media blank.
    const remoteMedia = new MediaStream()
    pc.ontrack = (e) => {
      if (!remoteMedia.getTracks().some((track) => track.id === e.track.id)) {
        remoteMedia.addTrack(e.track)
      }
      console.info('[vc] remote track received', {
        kind: e.track.kind,
        readyState: e.track.readyState,
        muted: e.track.muted,
        enabled: e.track.enabled,
        streamIds: e.streams.map((stream) => stream.id),
        remoteTracks: remoteMedia.getTracks().map((track) => ({
          kind: track.kind,
          readyState: track.readyState,
          muted: track.muted,
          enabled: track.enabled,
        })),
      })
      this.handlers.onRemoteStream?.(remoteMedia)
      e.track.onunmute = () => {
        console.info('[vc] remote track unmuted:', e.track.kind)
        this.handlers.onRemoteStream?.(remoteMedia)
      }
      e.track.onmute = () => console.warn('[vc] remote track muted:', e.track.kind)
      e.track.onended = () => {
        console.warn('[vc] remote track ended:', e.track.kind)
        this.handlers.onRemoteStream?.(remoteMedia)
      }
      if (this.status !== 'connected' && this.status !== 'reconnecting') {
        this.setStatus('connecting')
      }
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        if (this.peerPresent) {
          this.signaling.sendSignal('ice', e.candidate.toJSON())
        } else {
          this.pendingCandidates.push(e.candidate.toJSON())
        }
      }
    }

    // Perfect negotiation: drive outgoing offers from negotiationneeded.
    pc.onnegotiationneeded = async () => {
      if (this.restartInProgress) return
      // Only the impolite peer initiates the initial negotiation. If both
      // browsers create offers at once, a public signaling broker can deliver
      // a glare sequence that leaves both sides stuck in "connecting".
      // The polite peer waits for the offer and answers it in handleSignal().
      const renegotiation = pc.signalingState === 'stable' && Boolean(pc.remoteDescription)
      if (
        !renegotiation &&
        rustNegotiationAction(this.polite, pc.signalingState, 'negotiation-needed') !== 'offer'
      ) {
        return
      }
      try {
        this.makingOffer = true
        const offer = await pc.createOffer()
        // Re-check: a remote offer may have arrived during createOffer.
        // Read through a widened local so TS does not narrow away this state.
        if ((pc.signalingState as RTCSignalingState) === 'have-remote-offer') return
        await pc.setLocalDescription(offer)
        if (this.peerPresent) {
          this.signaling.sendSignal('offer', pc.localDescription)
        } else {
          this.pendingOffer = pc.localDescription
            ? (pc.localDescription.toJSON() as RTCSessionDescriptionInit)
            : null
        }
      } catch (error) {
        console.error('[vc] negotiation failed:', error)
      } finally {
        this.makingOffer = false
      }
    }

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState
      console.log('[vc] ice state:', state, '| connection:', pc.connectionState, '| signaling:', pc.signalingState, '| gathering:', pc.iceGatheringState)
      if (state === 'failed') {
        console.error('[vc] ICE failed. Check TURN configuration; STUN-only may fail across restrictive networks.')
      }
      if (state === 'failed' || state === 'closed') this.handlers.onQuality?.(0)
      if (state === 'connected' || state === 'completed') {
        this.clearReconnect()
        this.reconnectAttempts = 0
        this.setStatus('connected')
      } else if (state === 'disconnected') {
        // Brief grace period — many "disconnected" events self-recover.
        this.scheduleReconnectCheck()
      } else if (state === 'failed') {
        this.handleConnectionFailure('ice-failed')
      }
    }

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState
      if (state === 'failed') {
        this.handleConnectionFailure('connection-failed')
      } else if (state === 'disconnected') {
        this.scheduleReconnectCheck()
      }
    }
  }

  /**
   * Utamakan codec hardware: H.264/AVC untuk video dan Opus untuk audio,
   * skor urutan dari inti Rust. Codec pendukung (RED/ULPFEC/RTX) tetap di
   * belakang, tidak dibuang, agar negosiasi tidak gagal di browser lain.
   */
  private preferHardwareCodecs(pc: RTCPeerConnection) {
    for (const transceiver of pc.getTransceivers()) {
      const kind = transceiver.sender.track?.kind
      if (kind !== 'audio' && kind !== 'video') continue
      const capabilities = RTCRtpSender.getCapabilities?.(kind)
      if (!capabilities?.codecs?.length || !transceiver.setCodecPreferences) continue
      const sorted = [...capabilities.codecs].sort(
        (a, b) => rustCodecPreferenceScore(a.mimeType) - rustCodecPreferenceScore(b.mimeType),
      )
      try {
        transceiver.setCodecPreferences(sorted)
      } catch {
        // Browser menolak daftar codec; negosiasi bawaan tetap jalan.
      }
    }
  }

  /**
   * Tangga bitrate adaptif dari inti Rust. Audio selalu prioritas tinggi
   * agar suara tetap jernih saat video diturunkan di sinyal lemah.
   */
  private async applyAdaptivePlan(quality: NetworkQuality) {
    const plan = rustBitratePlan(quality, this.dataSaver, this.audioOnly)
    const key = `${quality}:${this.dataSaver}:${this.audioOnly}:${plan.videoBps}:${plan.audioBps}`
    if (key === this.lastPlanKey) return
    this.lastPlanKey = key
    await Promise.all(
      this.senders.map(async (sender) => {
        const kind = sender.track?.kind
        if (kind !== 'audio' && kind !== 'video') return
        try {
          const params = sender.getParameters()
          if (!params.encodings?.length) params.encodings = [{}]
          const encoding = params.encodings[0]
          if (kind === 'audio') {
            encoding.maxBitrate = plan.audioBps
            encoding.priority = 'high'
            encoding.networkPriority = 'high'
          } else {
            encoding.maxBitrate = Math.max(30_000, plan.videoBps)
            encoding.maxFramerate = Math.max(5, plan.maxFramerate || 15)
            encoding.scaleResolutionDownBy = Math.max(1, plan.scaleDownBy)
            encoding.priority = quality <= 1 ? 'low' : 'medium'
            encoding.networkPriority = quality <= 1 ? 'low' : 'medium'
            params.degradationPreference = quality <= 1 ? 'maintain-framerate' : 'balanced'
          }
          await sender.setParameters(params)
        } catch {
          // setParameters bisa menolak sebelum negosiasi; monitor kualitas
          // akan menerapkan lagi pada pengukuran berikutnya.
          this.lastPlanKey = ''
        }
      }),
    )
  }

  /** Called by the caller when the callee joins the room. */
  onPeerJoined() {
    this.peerPresent = true
    this.setStatus('connecting')
    if (this.pendingOffer && this.pc) {
      this.signaling.sendSignal('offer', this.pendingOffer)
      this.pendingOffer = null
    }
    for (const c of this.pendingCandidates) {
      this.signaling.sendSignal('ice', c)
    }
    this.pendingCandidates = []
  }

  private drainPendingSignals() {
    if (this.pendingSignals.length === 0) return
    console.log('[vc] draining', this.pendingSignals.length, 'pending signals')
    const queue = this.pendingSignals
    this.pendingSignals = []
    for (const m of queue) void this.handleSignal(m)
  }

  /** Called when the remote peer leaves (ends call / closes tab). */
  onPeerLeft() {
    this.peerPresent = false
    this.clearReconnect()
    this.handlers.onRemoteStream?.(null)
    this.setStatus('ended', 'peer-left')
  }

  /** Dispatch an incoming signaling message (offer / answer / ice / renegotiate).
   *  Serialized: concurrent offer+ICE+answer must never interleave inside
   *  setRemoteDescription/addIceCandidate. */
  handleSignal(msg: { type: string; data: unknown }): Promise<void> {
    this.signalChain = this.signalChain
      .then(() => this.handleSignalNow(msg))
      .catch(() => {})
    return this.signalChain
  }

  private async handleSignalNow(msg: { type: string; data: unknown }) {
    if (this.closed) return
    const pc = this.pc
    if (!pc) {
      // Peer connection not built yet (e.g. still acquiring media). Buffer and
      // replay after buildPeerConnection() — never drop the offer. Bounded so
      // a hostile/buggy peer cannot grow memory without limit.
      if (this.pendingSignals.length < 200) this.pendingSignals.push(msg)
      return
    }
    try {
      if (msg.type === 'offer' || msg.type === 'answer') {
        const desc = msg.data as RTCSessionDescriptionInit | null
        if (
          !desc ||
          desc.type !== msg.type ||
          typeof desc.sdp !== 'string' ||
          desc.sdp.length === 0 ||
          desc.sdp.length > 262_144
        ) {
          console.warn('[vc] deskripsi sesi tidak valid, diabaikan')
          return
        }
        if (msg.type === 'offer') {
          const action = rustNegotiationAction(this.polite, pc.signalingState, 'remote-offer')
          this.ignoreOffer = action === 'ignore' || (!this.polite && this.makingOffer)
          if (this.ignoreOffer) return
          if (action === 'rollback-answer' && pc.signalingState === 'have-local-offer') {
            await pc.setLocalDescription({ type: 'rollback' })
          }
        } else {
          // Answer duplikat/terlambat saat sudah stable bukan error fatal.
          if (pc.signalingState !== 'have-local-offer') return
          this.ignoreOffer = false
        }

        await pc.setRemoteDescription(desc)
        // Trickle ICE may arrive before the offer/answer over the socket.
        const queuedCandidates = this.pendingRemoteCandidates.splice(0)
        for (const candidate of queuedCandidates) {
          try {
            await pc.addIceCandidate(candidate)
          } catch (candidateError) {
            if (!this.ignoreOffer) console.warn('[webrtc] queued ICE candidate rejected:', candidateError)
          }
        }
        if (msg.type === 'offer') {
          const answer = await pc.createAnswer()
          await pc.setLocalDescription(answer)
          this.signaling.sendSignal('answer', pc.localDescription)
        }
      } else if (msg.type === 'ice') {
        const candidate = msg.data as RTCIceCandidateInit | null
        if (
          !candidate ||
          typeof candidate !== 'object' ||
          (candidate.candidate !== undefined && typeof candidate.candidate !== 'string') ||
          (typeof candidate.candidate === 'string' && candidate.candidate.length > 4096)
        ) {
          return
        }
        if (!pc.remoteDescription) {
          if (this.pendingRemoteCandidates.length < 200) {
            this.pendingRemoteCandidates.push(candidate)
          }
          return
        }
        try {
          await pc.addIceCandidate(candidate)
        } catch (e) {
          if (!this.ignoreOffer) console.warn('[webrtc] ICE candidate rejected:', e)
        }
      } else if (msg.type === 'renegotiate-request') {
        await this.restartConnection('remote-request')
      }
    } catch (error) {
      // Surface signaling/SDP errors so a stuck connection can be diagnosed.
      console.error('[vc] signal handling failed:', error)
    }
  }

  // -------------------------------------------------------------------------
  // Connection quality monitor — use WebRTC transport/media stats, not ICE
  // state alone, so users can see degradation before the call disconnects.
  // -------------------------------------------------------------------------

  private startQualityMonitor() {
    if (this.qualityTimer) clearInterval(this.qualityTimer)
    this.qualityTimer = setInterval(() => {
      void this.measureConnectionQuality()
    }, 3000)
    void this.measureConnectionQuality()
  }

  private async measureConnectionQuality() {
    const pc = this.pc
    if (!pc || pc.connectionState === 'closed') return

    try {
      const stats = await pc.getStats()
      let roundTripTime: number | undefined
      let maxJitter = 0
      let totalLost = 0
      let totalReceived = 0

      stats.forEach((report) => {
        if (
          report.type === 'candidate-pair' &&
          (report.state === 'succeeded' || report.nominated) &&
          typeof report.currentRoundTripTime === 'number'
        ) {
          roundTripTime = Math.max(roundTripTime ?? 0, report.currentRoundTripTime)
        }

        if (report.type === 'inbound-rtp' && !report.isRemote) {
          if (typeof report.jitter === 'number') maxJitter = Math.max(maxJitter, report.jitter)

          const received = typeof report.packetsReceived === 'number' ? report.packetsReceived : 0
          const lost = typeof report.packetsLost === 'number' ? Math.max(0, report.packetsLost) : 0
          const previous = this.previousInboundPackets.get(report.id)
          if (previous) {
            totalReceived += Math.max(0, received - previous.received)
            totalLost += Math.max(0, lost - previous.lost)
          }
          this.previousInboundPackets.set(report.id, { received, lost })
        }
      })

      const packetTotal = totalLost + totalReceived
      const lossRatio = packetTotal > 0 ? totalLost / packetTotal : 0
      let quality = rustNetworkQuality(roundTripTime, maxJitter, lossRatio)
      if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') {
        quality = 0
      } else if (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') {
        quality = Math.min(quality, 2) as NetworkQuality
      }
      this.currentQuality = quality
      void this.applyAdaptivePlan(quality)

      this.handlers.onQuality?.(quality)
    } catch {
      // Stats are best-effort and not supported consistently by every browser.
    }
  }

  private stopQualityMonitor() {
    if (this.qualityTimer) {
      clearInterval(this.qualityTimer)
      this.qualityTimer = null
    }
    this.previousInboundPackets.clear()
  }

  // -------------------------------------------------------------------------
  // Reconnection logic — the whole point of beating "connection lost".
  // -------------------------------------------------------------------------

  private scheduleReconnectCheck() {
    if (this.disconnectedTimer || this.closed) return
    if (this.status === 'connected') this.setStatus('reconnecting')
    this.disconnectedTimer = setTimeout(() => {
      this.disconnectedTimer = null
      const pc = this.pc
      if (!pc) return
      const ice = pc.iceConnectionState
      if (ice === 'disconnected' || ice === 'failed') {
        this.handleConnectionFailure('disconnected-timeout')
      }
    }, 4000)
  }

  private async handleConnectionFailure(reason: string) {
    if (this.reconnecting || this.closed) return
    // A temporary network outage should not permanently end an LDR call.
    // Keep retrying with a capped exponential backoff until the user ends the
    // call or the peer explicitly leaves. Cap the displayed attempt counter so
    // the UI remains readable during a long outage.
    this.reconnecting = true
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, this.maxReconnectAttempts)
    this.handlers.onReconnectAttempt?.(this.reconnectAttempts)
    this.setStatus('reconnecting', reason)
    const delay = rustReconnectDelayMs(this.reconnectAttempts)
    await new Promise((r) => setTimeout(r, delay))
    if (this.closed) {
      this.reconnecting = false
      return
    }
    try {
      await this.restartConnection(reason)
    } catch (err) {
      console.error('[webrtc] restart failed:', err)
    } finally {
      this.reconnecting = false
    }
    // Watchdog: restart offer yang tidak pernah dijawab (peer hilang tanpa
    // peer-left, socket sinyal putus) tidak boleh menggantung selamanya.
    if (this.reconnectWatchdog) clearTimeout(this.reconnectWatchdog)
    this.reconnectWatchdog = setTimeout(() => {
      this.reconnectWatchdog = null
      const pc = this.pc
      if (!pc || this.closed || !this.peerPresent) return
      if (pc.iceConnectionState !== 'connected' && pc.iceConnectionState !== 'completed') {
        void this.handleConnectionFailure('restart-watchdog')
      }
    }, 12_000)
  }

  private async restartConnection(_reason: string) {
    const pc = this.pc
    if (!pc) return
    // Suppress the auto onnegotiationneeded so we don't emit a second,
    // non-restart offer and cause glare.
    this.restartInProgress = true
    // Mark for ICE restart; the next created offer will carry fresh ICE creds.
    try {
      pc.restartIce()
    } catch {
      /* not all engines expose restartIce — ignore */
    }
    // Manually create a restart offer (onnegotiationneeded won't fire for restarts).
    this.makingOffer = true
    try {
      const offer = await pc.createOffer({ iceRestart: true })
      await pc.setLocalDescription(offer)
      if (this.peerPresent) {
        console.log('[vc] sending ICE-restart offer')
        this.signaling.sendSignal('offer', pc.localDescription)
      }
    } catch (err) {
      console.error('[webrtc] restart offer error:', err)
    } finally {
      this.makingOffer = false
      this.restartInProgress = false
    }
  }

  private clearReconnect() {
    if (this.disconnectedTimer) {
      clearTimeout(this.disconnectedTimer)
      this.disconnectedTimer = null
    }
    if (this.reconnectWatchdog) {
      clearTimeout(this.reconnectWatchdog)
      this.reconnectWatchdog = null
    }
  }

  private attachNetworkListeners() {
    this.onlineListener = () => {
      // Network is back. If the ICE agent actually dropped, restart it; if it
      // stayed up through the blip, just make sure the status reflects reality
      // (don't leave a stale "reconnecting" up forever).
      const pc = this.pc
      if (!pc) return
      if (this.status === 'reconnecting' || this.status === 'failed') {
        this.reconnectAttempts = 0
        void this.restartConnection('network-online')
      } else if (
        pc.iceConnectionState === 'connected' ||
        pc.iceConnectionState === 'completed'
      ) {
        this.setStatus('connected')
      }
    }
    this.offlineListener = () => {
      // Don't prematurely flip to 'reconnecting' — the ICE agent is the source
      // of truth and will report 'disconnected' if the outage actually
      // persists. We only nudge recovery when the network returns.
      console.log('[vc] network went offline')
    }
    window.addEventListener('online', this.onlineListener)
    window.addEventListener('offline', this.offlineListener)
  }

  // -------------------------------------------------------------------------
  // Media controls — implemented via track.enabled / replaceTrack so they do
  // NOT require renegotiation (keeps the media path stable).
  // -------------------------------------------------------------------------

  toggleMic(): boolean {
    if (!this.localStream) return false
    const track = this.localStream.getAudioTracks()[0]
    if (!track) return false
    this.micEnabled = !this.micEnabled
    track.enabled = this.micEnabled
    return this.micEnabled
  }

  toggleCam(): boolean {
    if (!this.localStream) return false
    const track = this.localStream.getVideoTracks()[0]
    if (!track) return false
    this.camEnabled = !this.camEnabled
    track.enabled = this.camEnabled
    return this.camEnabled
  }

  async switchCamera(): Promise<boolean> {
    if (!this.localStream) return false
    const oldTrack = this.localStream.getVideoTracks()[0]
    if (!oldTrack) return false

    // Keadaan kamera dari track nyata (UI men-toggle track langsung).
    this.camEnabled = oldTrack.enabled

    const newFacing = this.mediaFacing === 'user' ? 'environment' : 'user'
    this.mediaFacing = newFacing

    let candidateStream: MediaStream | null = null
    try {
      // Use `ideal` (soft constraint) — `exact` fails on iOS Safari + some devices.
      candidateStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: newFacing },
          width: { ideal: 640 },
          height: { ideal: 360 },
          frameRate: { ideal: 24, max: 30 },
        },
        audio: false,
      })
      const newTrack = candidateStream.getVideoTracks()[0]
      if (!newTrack) {
        candidateStream.getTracks().forEach((track) => track.stop())
        candidateStream = null
        return false
      }

      const sender = this.senders.find((s) => s.track?.kind === 'video')
      if (!sender) {
        newTrack.stop()
        return false
      }

      // Replace the sender's track (no renegotiation needed).
      await sender.replaceTrack(newTrack)

      // Swap in the local stream (for the local preview).
      this.localStream.removeTrack(oldTrack)
      oldTrack.stop()
      this.localStream.addTrack(newTrack)
      newTrack.enabled = this.camEnabled
      // Ownership of the active track now belongs to localStream. Clear the
      // temporary reference so the catch cleanup never stops a live camera.
      candidateStream = null
      return true
    } catch (e) {
      // getUserMedia may succeed before replaceTrack fails. Stop that temporary
      // stream on every failure so repeated camera switches cannot leak tracks.
      candidateStream?.getTracks().forEach((track) => track.stop())
      candidateStream = null
      console.error('[webrtc] switchCamera failed:', e)
      // Revert the facing on failure.
      this.mediaFacing = this.mediaFacing === 'user' ? 'environment' : 'user'
      return false
    }
  }

  getMicEnabled() {
    return this.micEnabled
  }
  /** Current camera facing ('user' = front, 'environment' = back). */
  getFacing() {
    return this.mediaFacing
  }
  /** The current local MediaStream. */
  getLocalStream() {
    return this.localStream
  }

  /**
   * Mirror hanya pratinjau lokal (CSS di VideoTile). Pipeline canvas untuk
   * stream terkirim dihapus: frame hitam di sebagian browser mobile,
   * boros baterai, dan peer tidak perlu melihat mirror.
   */
  async setMirrored(enabled: boolean) {
    if (enabled && this.mediaFacing !== 'user') return // back camera: never mirror
    if (enabled && this.sharing) return // while sharing, mirror has no effect

    // Keep the original camera track as the outgoing WebRTC track. Replacing
    // it with canvas.captureStream() caused black frames on some mobile
    // browsers and could alter the transmitted aspect ratio. The local
    // VideoTile applies a CSS mirror, which does not affect the sent track.
    // Intentionally do not start/stop the canvas mirror pipeline here.
    void enabled
  }

  /** Whether the user is currently sharing their screen instead of the camera. */
  isScreenSharing() {
    return this.sharing
  }

  /**
   * Toggle screen-share ("Share your screen", like Instagram VC). Swaps the
   * video sender's track to a getDisplayMedia track; restores the camera when
   * stopped. Uses replaceTrack so no renegotiation is needed.
   */
  async toggleScreenShare(): Promise<boolean> {
    if (this.sharing) {
      return this.stopScreenShare()
    }
    if (!this.localStream) return false
    const cameraTrack = this.localStream.getVideoTracks()[0]
    if (!cameraTrack) return false
    this.camEnabled = cameraTrack.enabled
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 15 } },
        audio: false,
      })
      const screenTrack = display.getVideoTracks()[0]
      if (!screenTrack) {
        display.getTracks().forEach((t) => t.stop())
        return false
      }
      const sender = this.senders.find((s) => s.track?.kind === 'video')
      if (sender) await sender.replaceTrack(screenTrack)
      this.originalVideoTrack = cameraTrack
      this.screenStream = display
      // Swap the local preview to the screen track too.
      this.localStream.removeTrack(cameraTrack)
      this.localStream.addTrack(screenTrack)
      this.sharing = true
      // If the user stops sharing from the browser's native "Stop sharing" bar,
      // restore the camera automatically.
      screenTrack.addEventListener('ended', () => {
        void this.stopScreenShare()
      })
      return true
    } catch (e) {
      console.error('[webrtc] screen share failed:', e)
      return false
    }
  }

  /** Restore the camera video track (also called on call end). */
  async stopScreenShare(): Promise<boolean> {
    if (!this.sharing || !this.localStream) {
      this.sharing = false
      return false
    }
    const screenTrack = this.localStream.getVideoTracks()[0]
    const sender = this.senders.find((s) => s.track?.kind === 'video')
    if (this.originalVideoTrack && sender) {
      try {
        await sender.replaceTrack(this.originalVideoTrack)
      } catch {
        /* ignore */
      }
    }
    if (screenTrack) {
      this.localStream.removeTrack(screenTrack)
      screenTrack.stop()
    }
    if (this.screenStream) {
      this.screenStream.getTracks().forEach((t) => t.stop())
      this.screenStream = null
    }
    if (this.originalVideoTrack) {
      this.localStream.addTrack(this.originalVideoTrack)
      this.originalVideoTrack.enabled = this.camEnabled
      this.originalVideoTrack = null
    }
    this.sharing = false
    return true
  }
  getCamEnabled() {
    return this.camEnabled
  }

  // -------------------------------------------------------------------------

  private setStatus(status: CallStatus, detail?: string) {
    this.status = status
    this.handlers.onStatus?.(status, detail)
  }

  /** End the call and release all resources. Synchronous and idempotent:
   *  every track (camera held aside during screen-share included) stops now,
   *  not after an await that a nulled localStream could short-circuit. */
  close() {
    if (this.closed) return
    this.closed = true
    this.clearReconnect()
    this.stopQualityMonitor()
    this.sharing = false
    if (this.screenStream) {
      this.screenStream.getTracks().forEach((t) => t.stop())
      this.screenStream = null
    }
    this.originalVideoTrack?.stop()
    this.originalVideoTrack = null
    if (this.syntheticCleanup) {
      this.syntheticCleanup()
      this.syntheticCleanup = null
    }
    if (this.onlineListener) window.removeEventListener('online', this.onlineListener)
    if (this.offlineListener) window.removeEventListener('offline', this.offlineListener)
    this.onlineListener = null
    this.offlineListener = null
    if (this.localStream) {
      for (const t of this.localStream.getTracks()) t.stop()
      this.localStream = null
    }
    if (this.pc) {
      this.pc.ontrack = null
      this.pc.onicecandidate = null
      this.pc.onnegotiationneeded = null
      this.pc.oniceconnectionstatechange = null
      this.pc.onconnectionstatechange = null
      try {
        this.pc.close()
      } catch {
        /* ignore */
      }
      this.pc = null
    }
    this.senders = []
    this.peerPresent = false
    this.pendingSignals = []
    this.pendingCandidates = []
    this.pendingRemoteCandidates = []
    this.setStatus('ended')
  }
}

// Standalone media acquisition (used by call-room to show the local camera
// immediately on mount, independent of the signaling connection).
export type AcquiredMedia = {
  stream: MediaStream
  synthetic: boolean
  camEnabled: boolean
  hasMic: boolean
  hasCam: boolean
  cleanup: () => void
}

export async function acquireLocalMedia(
  facingMode: 'user' | 'environment' = 'user',
  options: { dataSaver?: boolean; audioOnly?: boolean } = {},
): Promise<AcquiredMedia> {
  const audioConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 48000 },
  }
  const videoConstraints = {
    facingMode: { ideal: facingMode },
    width: { ideal: options.dataSaver ? 480 : 640 },
    height: { ideal: options.dataSaver ? 270 : 360 },
    frameRate: { ideal: options.dataSaver ? 15 : 24, max: options.dataSaver ? 20 : 30 },
  }

  const combined = new MediaStream()
  const cleanups: Array<() => void> = []
  const absorb = (stream: MediaStream) => {
    for (const track of stream.getTracks()) combined.addTrack(track)
    cleanups.push(() => stream.getTracks().forEach((t) => t.stop()))
  }

  if (options.audioOnly) {
    // Panggilan suara tidak boleh menyalakan/meminta kamera sama sekali.
    try {
      absorb(
        await navigator.mediaDevices.getUserMedia({ video: false, audio: audioConstraints }),
      )
    } catch {
      /* mic ditolak/tidak ada: jatuh ke synthetic senyap di bawah */
    }
  } else {
    // Satu prompt gabungan dulu (pengalaman izin paling bersih). Bila gagal
    // karena salah satu perangkat, coba terpisah agar kamera tetap jalan
    // tanpa mic (atau sebaliknya).
    try {
      absorb(
        await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: audioConstraints,
        }),
      )
    } catch {
      try {
        absorb(await navigator.mediaDevices.getUserMedia({ video: videoConstraints, audio: false }))
      } catch {
        /* kamera ditolak/tidak ada */
      }
      try {
        absorb(await navigator.mediaDevices.getUserMedia({ video: false, audio: audioConstraints }))
      } catch {
        /* mic ditolak/tidak ada */
      }
    }
  }

  const hasCam = combined.getVideoTracks().length > 0
  const hasMic = combined.getAudioTracks().length > 0
  if (hasCam || hasMic) {
    return {
      stream: combined,
      synthetic: false,
      camEnabled: hasCam,
      hasMic,
      hasCam,
      cleanup: () => cleanups.forEach((fn) => fn()),
    }
  }

  // Tidak ada perangkat sama sekali: stream synthetic agar negosiasi tetap
  // simetris. UI wajib menandainya (synthetic=true), bukan pura-pura kamera.
  const syn = createSyntheticStream(options.audioOnly)
  return {
    stream: syn.stream,
    synthetic: true,
    camEnabled: !options.audioOnly,
    hasMic: false,
    hasCam: false,
    cleanup: syn.cleanup,
  }
}

/**
 * Build a synthetic MediaStream (animated canvas video + a SILENT audio track)
 * used as a last-resort fallback when real camera/mic are unavailable. The
 * canvas is ATTACHED to the DOM (off-screen) so captureStream reliably produces
 * frames.
 *
 * The silent audio track is IMPORTANT: it keeps the synthetic peer's
 * RTCPeerConnection transceiver layout SYMMETRIC with a real peer (audio +
 * video, in the same order). Without it, a video-only synthetic peer has 1
 * transceiver while a real peer has 2 → "m-lines order mismatch" errors on
 * renegotiation. The AudioContext close is made idempotent + its promise is
 * caught so the "Cannot close a closed AudioContext" error can't happen.
 */
export function createSyntheticStream(audioOnly = false): {
  stream: MediaStream
  cleanup: () => void
} {
  const stream = new MediaStream()
  const canvas = document.createElement('canvas')
  canvas.width = 320
  canvas.height = 180
  canvas.style.cssText =
    'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none'
  document.body.appendChild(canvas)
  const ctx = canvas.getContext('2d')!
  let raf = 0
  let t = 0
  let lastDrawAt = 0
  const draw = (now = 0) => {
    // This is only a fallback preview, so 12 fps is sufficient and avoids
    // spending a full display-refresh loop on a synthetic animation.
    if (now - lastDrawAt >= 1000 / 12) {
      t += 0.02
      const g = ctx.createLinearGradient(0, 0, canvas.width, canvas.height)
      g.addColorStop(0, `hsl(${(t * 30) % 360}, 70%, 45%)`)
      g.addColorStop(1, `hsl(${(t * 30 + 80) % 360}, 70%, 25%)`)
      ctx.fillStyle = g
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = 'rgba(255,255,255,0.9)'
      ctx.font = 'bold 20px system-ui, sans-serif'
      ctx.textAlign = 'center'
      ctx.fillText('VuCall', canvas.width / 2, canvas.height / 2 - 6)
      ctx.font = '11px system-ui, sans-serif'
      ctx.fillStyle = 'rgba(255,255,255,0.7)'
      ctx.fillText('No camera — synthetic preview', canvas.width / 2, canvas.height / 2 + 24)
      lastDrawAt = now
    }
    raf = requestAnimationFrame(draw)
  }
  draw()
  if (!audioOnly) {
    const cs = (
      canvas as HTMLCanvasElement & {
        captureStream?: (fps?: number) => MediaStream
      }
    ).captureStream?.(12)
    if (cs) {
      for (const tr of cs.getVideoTracks()) stream.addTrack(tr)
    }
  } else {
    cancelAnimationFrame(raf)
  }
  // Silent audio track (so the synthetic stream has audio + video, symmetric
  // with a real camera stream — avoids m-line order mismatches).
  let audioCleanup = () => {}
  try {
    const AC =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext
    const ac = new AC()
    const dest = ac.createMediaStreamDestination()
    const osc = ac.createOscillator()
    const gain = ac.createGain()
    gain.gain.value = 0
    osc.connect(gain)
    gain.connect(dest)
    osc.start()
    for (const tr of dest.stream.getAudioTracks()) stream.addTrack(tr)
    audioCleanup = () => {
      try {
        osc.stop()
      } catch {
        /* ignore */
      }
      // ac.close() returns a promise that REJECTS if already closed — swallow
      // it to avoid an unhandled "Cannot close a closed AudioContext".
      ac.close().catch(() => {})
    }
  } catch {
    /* audio optional */
  }
  // Idempotent cleanup — safe to call more than once (manager.close + call-room
  // both call it).
  let done = false
  const cleanup = () => {
    if (done) return
    done = true
    cancelAnimationFrame(raf)
    audioCleanup()
    try {
      canvas.remove()
    } catch {
      /* ignore */
    }
  }
  return { stream, cleanup }
}
