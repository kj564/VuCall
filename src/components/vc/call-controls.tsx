'use client'

import * as React from 'react'
import {
  FlipHorizontal,
  Gauge,
  Maximize2,
  MessageCircle,
  Mic,
  MicOff,
  Minimize2,
  MoreHorizontal,
  PhoneOff,
  ScreenShare,
  ScreenShareOff,
  Sparkles,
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
  /** false menyembunyikan berbagi layar (mis. Safari iOS tanpa getDisplayMedia). */
  canShareScreen?: boolean
  disabled?: boolean
  // Aksi sekunder opsional; dirender di menu "Lainnya" agar toolbar primer
  // muat di iPhone sempit tanpa menggeser tombol akhiri panggilan keluar layar.
  effectsOpen?: boolean
  onToggleEffects?: () => void
  pipActive?: boolean
  onTogglePiP?: () => void
  chatOpen?: boolean
  unreadCount?: number
  onToggleChat?: () => void
}

/**
 * Toolbar panggilan pola Messenger: aksi primer (mic, kamera, ganti kamera,
 * lainnya, akhiri) selalu terlihat dengan target sentuh 44px; aksi sekunder
 * berlabel teks di menu Lainnya — lebih mudah ditemukan daripada ikon saja.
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
  canShareScreen = true,
  disabled = false,
  effectsOpen = false,
  onToggleEffects,
  pipActive = false,
  onTogglePiP,
  chatOpen = false,
  unreadCount = 0,
  onToggleChat,
}: CallControlsProps) {
  const [menuOpen, setMenuOpen] = React.useState(false)
  const menuRef = React.useRef<HTMLDivElement>(null)

  React.useEffect(() => {
    if (!menuOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    const onPointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPointer)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPointer)
    }
  }, [menuOpen])

  const item =
    'vox-press flex size-11 shrink-0 items-center justify-center rounded-full bg-white/15 text-white backdrop-blur-xl transition hover:bg-white/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:cursor-not-allowed disabled:opacity-35 sm:size-12'
  const active = 'bg-white text-black hover:bg-white/90'
  const icon = 'size-[22px]'

  const secondary: Array<{
    label: string
    icon: React.ReactNode
    pressed?: boolean
    disabled?: boolean
    badge?: number
    onClick: () => void
  }> = [
    ...(onToggleChat
      ? [{
          label: 'Chat terenkripsi',
          icon: <MessageCircle className={icon} aria-hidden="true" />,
          pressed: chatOpen,
          badge: unreadCount,
          onClick: onToggleChat,
        }]
      : []),
    ...(onToggleEffects
      ? [{
          label: 'Efek & reaksi',
          icon: <Sparkles className={icon} aria-hidden="true" />,
          pressed: effectsOpen,
          onClick: onToggleEffects,
        }]
      : []),
    ...(onTogglePiP
      ? [{
          label: 'Picture-in-Picture',
          icon: <Minimize2 className={icon} aria-hidden="true" />,
          pressed: pipActive,
          onClick: onTogglePiP,
        }]
      : []),
    {
      label: mirror ? 'Mirror aktif' : 'Mirror kamera',
      icon: <FlipHorizontal className={icon} aria-hidden="true" />,
      pressed: mirror,
      disabled: sharing,
      onClick: onToggleMirror,
    },
    ...(canShareScreen
      ? [{
          label: sharing ? 'Hentikan berbagi layar' : 'Bagikan layar',
          icon: sharing
            ? <ScreenShareOff className={icon} aria-hidden="true" />
            : <ScreenShare className={icon} aria-hidden="true" />,
          pressed: sharing,
          onClick: onToggleScreenShare,
        }]
      : []),
    {
      label: fullscreen ? 'Keluar layar penuh' : 'Layar penuh',
      icon: fullscreen
        ? <Minimize2 className={icon} aria-hidden="true" />
        : <Maximize2 className={icon} aria-hidden="true" />,
      pressed: fullscreen,
      onClick: onToggleFullscreen,
    },
    {
      label: dataSaver ? 'Hemat data aktif' : 'Mode hemat data',
      icon: <Gauge className={icon} aria-hidden="true" />,
      pressed: dataSaver,
      onClick: onToggleDataSaver,
    },
  ]

  return (
    <div ref={menuRef} className="relative">
      {menuOpen ? (
        <div
          role="menu"
          aria-label="Kontrol panggilan lainnya"
          className="vox-pop-in absolute bottom-[calc(100%+0.75rem)] left-1/2 grid w-[min(20rem,calc(100vw-1.5rem))] -translate-x-1/2 grid-cols-4 gap-1 rounded-[28px] bg-[#242526]/95 p-3 shadow-2xl shadow-black/50 ring-1 ring-white/10 backdrop-blur-2xl"
        >
          {secondary.map((action) => (
            <button
              key={action.label}
              type="button"
              role={action.pressed === undefined ? "menuitem" : "menuitemcheckbox"}
              disabled={disabled || action.disabled}
              aria-checked={action.pressed}
              onClick={() => {
                action.onClick()
                setMenuOpen(false)
              }}
              className="vox-press relative flex min-h-[4.5rem] flex-col items-center justify-center gap-1.5 rounded-3xl px-1 py-2 text-center text-[11px] font-medium leading-tight text-white/85 transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:cursor-not-allowed disabled:opacity-35"
            >
              <span
                className={cn(
                  'relative flex size-11 items-center justify-center rounded-full bg-white/15',
                  action.pressed && 'bg-white text-black',
                )}
              >
                {action.icon}
                {action.badge ? (
                  <span className="absolute -right-1 -top-1 flex size-5 items-center justify-center rounded-full bg-[#f02849] text-[10px] font-bold text-white">
                    {action.badge > 9 ? '9+' : action.badge}
                  </span>
                ) : null}
              </span>
              {action.label}
            </button>
          ))}
        </div>
      ) : null}

      <div
        role="toolbar"
        aria-label="Kontrol panggilan"
        className="flex max-w-full items-center gap-1.5 rounded-full bg-black/55 p-1.5 shadow-2xl shadow-black/40 ring-1 ring-white/10 backdrop-blur-2xl sm:gap-2 sm:p-2"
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
          {micOn ? <Mic className={icon} aria-hidden="true" /> : <MicOff className={icon} aria-hidden="true" />}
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
          {camOn ? <Video className={icon} aria-hidden="true" /> : <VideoOff className={icon} aria-hidden="true" />}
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
            <SwitchCamera className={icon} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={() => setMenuOpen((open) => !open)}
          disabled={disabled}
          aria-label="Kontrol lainnya"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title="Lainnya"
          className={cn(item, 'relative', menuOpen && active)}
        >
          <MoreHorizontal className={icon} aria-hidden="true" />
          {unreadCount > 0 && !chatOpen ? (
            <span className="absolute -right-0.5 -top-0.5 flex size-5 items-center justify-center rounded-full bg-[#f02849] text-[10px] font-bold text-white">
              {unreadCount > 9 ? '9+' : unreadCount}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          onClick={onEnd}
          aria-label="Akhiri panggilan"
          title="Akhiri panggilan"
          className="vox-press flex h-11 shrink-0 items-center justify-center rounded-full bg-[#f02849] px-5 text-white shadow-lg shadow-[#f02849]/25 transition hover:bg-[#d81f3f] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#f02849] sm:h-12 sm:px-6"
        >
          <PhoneOff className={icon} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
