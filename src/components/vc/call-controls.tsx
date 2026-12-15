'use client'

import {
  FlipHorizontal,
  Gauge,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  PhoneOff,
  ScreenShare,
  ScreenShareOff,
  SwitchCamera,
  Video,
  VideoOff,
} from 'lucide-react'
import { cn } from '@/lib/utils'

export type CallControlsProps = {
  micOn: boolean
  camOn: boolean
  sharing: boolean
  fullscreen: boolean
  mirror: boolean
  dataSaver: boolean
  onToggleDataSaver: () => void
  onToggleMic: () => void
  onToggleCam: () => void
  onToggleScreenShare: () => void
  onToggleFullscreen: () => void
  onToggleMirror: () => void
  onSwitchCamera: () => void
  onEnd: () => void
  canSwitchCamera?: boolean
  disabled?: boolean
}

/**
 * Messenger-style floating call toolbar: a rounded, translucent bottom bar
 * with large circular touch targets and a distinct red end-call action.
 */
export function CallControls({
  micOn,
  camOn,
  sharing,
  fullscreen,
  mirror,
  dataSaver,
  onToggleDataSaver,
  onToggleMic,
  onToggleCam,
  onToggleScreenShare,
  onToggleFullscreen,
  onToggleMirror,
  onSwitchCamera,
  onEnd,
  canSwitchCamera = false,
  disabled = false,
}: CallControlsProps) {
  const item =
    'vox-press flex size-11 shrink-0 items-center justify-center rounded-full bg-white/15 text-white backdrop-blur-xl transition hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:cursor-not-allowed disabled:opacity-35 sm:size-12'
  const active = 'bg-white text-black hover:bg-white/90'
  const icon = 'size-[22px]'

  return (
    <div
      role="toolbar"
      aria-label="Kontrol panggilan"
      className="flex max-w-full items-center gap-1.5 overflow-x-auto rounded-full bg-black/55 p-1.5 shadow-2xl shadow-black/40 ring-1 ring-white/10 backdrop-blur-2xl sm:gap-2 sm:p-2"
    >
      <button
        type="button"
        onClick={onToggleMic}
        disabled={disabled}
        aria-label={micOn ? 'Matikan mikrofon' : 'Nyalakan mikrofon'}
        aria-pressed={!micOn}
        title={micOn ? 'Matikan mikrofon' : 'Nyalakan mikrofon'}
        className={cn(item, !micOn && active)}
      >
        {micOn ? <Mic className={icon} /> : <MicOff className={icon} />}
      </button>
      <button
        type="button"
        onClick={onToggleCam}
        disabled={disabled}
        aria-label={camOn ? 'Matikan kamera' : 'Nyalakan kamera'}
        aria-pressed={!camOn}
        title={camOn ? 'Matikan kamera' : 'Nyalakan kamera'}
        className={cn(item, !camOn && active)}
      >
        {camOn ? <Video className={icon} /> : <VideoOff className={icon} />}
      </button>
      {canSwitchCamera && (
        <button
          type="button"
          onClick={onSwitchCamera}
          disabled={disabled}
          aria-label="Ganti kamera depan/belakang"
          title="Ganti kamera"
          className={item}
        >
          <SwitchCamera className={icon} />
        </button>
      )}
      <button
        type="button"
        onClick={onToggleMirror}
        disabled={disabled || sharing}
        aria-label={mirror ? 'Matikan mirror kamera' : 'Nyalakan mirror kamera'}
        aria-pressed={mirror}
        title="Mirror kamera depan"
        className={cn(item, mirror && active)}
      >
        <FlipHorizontal className={icon} />
      </button>
      <button
        type="button"
        onClick={onToggleScreenShare}
        disabled={disabled}
        aria-label={sharing ? 'Hentikan berbagi layar' : 'Bagikan layar'}
        aria-pressed={sharing}
        title={sharing ? 'Hentikan berbagi layar' : 'Bagikan layar'}
        className={cn(item, sharing && active)}
      >
        {sharing ? <ScreenShareOff className={icon} /> : <ScreenShare className={icon} />}
      </button>
      <button
        type="button"
        onClick={onToggleFullscreen}
        disabled={disabled}
        aria-label={fullscreen ? 'Keluar dari layar penuh' : 'Layar penuh'}
        aria-pressed={fullscreen}
        title={fullscreen ? 'Keluar dari layar penuh' : 'Layar penuh'}
        className={cn(item, fullscreen && active)}
      >
        {fullscreen ? <Minimize2 className={icon} /> : <Maximize2 className={icon} />}
      </button>
      <button
        type="button"
        onClick={onToggleDataSaver}
        disabled={disabled}
        aria-label={dataSaver ? 'Matikan mode hemat data' : 'Nyalakan mode hemat data'}
        aria-pressed={dataSaver}
        title="Mode hemat data"
        className={cn(item, dataSaver && active)}
      >
        <Gauge className={icon} />
      </button>
      <button
        type="button"
        onClick={onEnd}
        aria-label="Akhiri panggilan"
        title="Akhiri panggilan"
        className="vox-press flex h-11 shrink-0 items-center justify-center rounded-full bg-[#f02849] px-5 text-white shadow-lg shadow-[#f02849]/25 transition hover:bg-[#d81f3f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f02849] sm:h-12 sm:px-6"
      >
        <PhoneOff className={icon} />
      </button>
    </div>
  )
}
