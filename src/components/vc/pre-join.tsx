'use client'

import {
  ArrowLeft,
  Check,
  Copy,
  FlipHorizontal,
  Mic,
  MicOff,
  PhoneCall,
  Video,
  VideoOff,
  Volume2,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { VideoTile } from './video-tile'

export type PreJoinProps = {
  localStream: MediaStream | null
  micOn: boolean
  camOn: boolean
  mirror: boolean
  roomId: string
  displayName?: string
  mode?: 'audio' | 'video'
  onBack?: () => void
  onToggleMic: () => void
  onToggleCam: () => void
  onToggleMirror: () => void
  onTestSpeaker: () => void
  onJoin: () => void
  copied: boolean
  onCopyLink: () => void
}

export function PreJoin({
  localStream,
  micOn,
  camOn,
  mirror,
  roomId,
  displayName,
  mode = 'video',
  onBack,
  onToggleMic,
  onToggleCam,
  onToggleMirror,
  onTestSpeaker,
  onJoin,
  copied,
  onCopyLink,
}: PreJoinProps) {
  return (
    <main className="flex min-h-[100dvh] w-full flex-col bg-black text-white">
      <header className="mx-auto flex w-full max-w-6xl items-center gap-3 px-4 py-3 sm:px-6">
        <button
          type="button"
          onClick={onBack}
          aria-label="Kembali ke daftar chat"
          className="flex size-10 shrink-0 items-center justify-center rounded-full text-[#2d88ff] transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
        >
          <ArrowLeft className="size-6" aria-hidden="true" />
        </button>
        <span className="relative flex size-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] via-[#7b2ff7] to-[#f107a3] text-sm font-bold">
          {(displayName || roomId).slice(0, 2).toUpperCase() || 'VC'}
          <span className="absolute bottom-0 right-0 size-3 rounded-full border-2 border-black bg-[#31a24c]" />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[17px] font-semibold leading-5">{displayName || roomId}</h1>
          <p className="truncate text-[13px] text-white/50">{mode === 'audio' ? 'Siap untuk panggilan suara' : 'Siap untuk video call'}</p>
        </div>
        <button
          type="button"
          onClick={onCopyLink}
          className="inline-flex shrink-0 items-center gap-2 rounded-full bg-[#3a3b3c] px-3.5 py-2 text-sm font-medium transition hover:bg-[#4e4f50] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
        >
          {copied ? (
            <Check className="size-4 text-[#31a24c]" aria-hidden="true" />
          ) : (
            <Copy className="size-4" aria-hidden="true" />
          )}
          <span className="hidden sm:inline">{copied ? 'Tautan disalin' : 'Salin undangan'}</span>
        </button>
      </header>

      <section className="mx-auto grid w-full max-w-6xl flex-1 items-center gap-5 px-4 pb-6 pt-2 sm:px-6 lg:grid-cols-[minmax(0,1.55fr)_minmax(300px,0.75fr)] lg:pb-10">
        <div className="min-w-0">
          <div className="relative aspect-[4/5] w-full overflow-hidden rounded-[28px] bg-[#242526] shadow-2xl shadow-black/50 sm:aspect-video">
            <VideoTile
              stream={localStream}
              objectCover
              muted
              mirror={mirror}
              aria-label="Pratinjau video kamu"
              className="h-full w-full"
              placeholder={
                <div className="flex h-full w-full flex-col items-center justify-center gap-3 bg-[#242526] px-6 text-center">
                  <span className="flex size-20 items-center justify-center rounded-full bg-[#3a3b3c] text-white/45">
                    <Video className="size-9" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="font-medium">Menyiapkan kamera…</p>
                    <p className="mt-1 text-sm text-white/50">
                      Izinkan akses kamera jika diminta browser.
                    </p>
                  </div>
                </div>
              }
            />
            <div className="absolute bottom-4 left-4 flex items-center gap-2 rounded-full bg-black/55 px-3 py-1.5 text-xs font-medium text-white backdrop-blur">
              <span
                className={cn('size-2 rounded-full', camOn ? 'bg-[#31a24c]' : 'bg-white/40')}
              />
              {camOn ? 'Kamera aktif' : 'Kamera mati'}
            </div>
            <div className="absolute bottom-4 right-4 flex items-center gap-2">
              <button
                type="button"
                onClick={onToggleMic}
                aria-label={micOn ? 'Matikan mikrofon' : 'Nyalakan mikrofon'}
                aria-pressed={!micOn}
                className={cn(
                  'flex size-12 items-center justify-center rounded-full text-white shadow-lg backdrop-blur transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white',
                  micOn ? 'bg-black/55 hover:bg-black/70' : 'bg-white text-black hover:bg-white/90',
                )}
              >
                {micOn ? <Mic className="size-5" /> : <MicOff className="size-5" />}
              </button>
              <button
                type="button"
                onClick={onToggleCam}
                aria-label={camOn ? 'Matikan kamera' : 'Nyalakan kamera'}
                aria-pressed={!camOn}
                className={cn(
                  'flex size-12 items-center justify-center rounded-full text-white shadow-lg backdrop-blur transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white',
                  camOn ? 'bg-black/55 hover:bg-black/70' : 'bg-white text-black hover:bg-white/90',
                )}
              >
                {camOn ? <Video className="size-5" /> : <VideoOff className="size-5" />}
              </button>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onTestSpeaker}
              className="inline-flex items-center gap-2 rounded-full bg-[#242526] px-3.5 py-2 text-sm text-white/75 transition hover:bg-[#3a3b3c] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
            >
              <Volume2 className="size-4" aria-hidden="true" /> Uji speaker
            </button>
            <button
              type="button"
              onClick={onToggleMirror}
              disabled={!camOn}
              aria-pressed={mirror}
              className="inline-flex items-center gap-2 rounded-full bg-[#242526] px-3.5 py-2 text-sm text-white/75 transition hover:bg-[#3a3b3c] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] disabled:cursor-not-allowed disabled:opacity-35"
            >
              <FlipHorizontal className="size-4" aria-hidden="true" />
              {mirror ? 'Mirror aktif' : 'Aktifkan mirror'}
            </button>
          </div>
        </div>

        <aside className="rounded-[28px] bg-[#242526] p-5 shadow-2xl shadow-black/40 sm:p-6">
          <div className="text-center lg:text-left">
            <span className="mx-auto flex size-16 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] to-[#7b2ff7] text-lg font-bold lg:mx-0">
              {(displayName || roomId).slice(0, 2).toUpperCase() || 'VC'}
            </span>
            <h2 className="mt-4 text-xl font-bold tracking-[-0.01em]">Sebelum terhubung</h2>
            <p className="mt-1 text-sm leading-5 text-white/55">
              Periksa kamera dan mikrofonmu, lalu bergabung saat sudah siap.
            </p>
          </div>

          <div className="mt-6 space-y-1 rounded-3xl bg-black/25 p-2">
            <div className="flex items-center justify-between rounded-2xl px-3 py-3">
              <span className="flex items-center gap-3">
                <span className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c]">
                  {micOn ? <Mic className="size-5" /> : <MicOff className="size-5 text-white/50" />}
                </span>
                <span>
                  <span className="block text-[15px] font-medium">Mikrofon</span>
                  <span className="block text-xs text-white/45">{micOn ? 'Aktif' : 'Mati'}</span>
                </span>
              </span>
              <NativeSwitch
                checked={micOn}
                onToggle={onToggleMic}
                label={micOn ? 'Matikan mikrofon' : 'Nyalakan mikrofon'}
              />
            </div>
            <div className="flex items-center justify-between rounded-2xl px-3 py-3">
              <span className="flex items-center gap-3">
                <span className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c]">
                  {camOn ? <Video className="size-5" /> : <VideoOff className="size-5 text-white/50" />}
                </span>
                <span>
                  <span className="block text-[15px] font-medium">Kamera</span>
                  <span className="block text-xs text-white/45">{camOn ? 'Aktif' : 'Mati'}</span>
                </span>
              </span>
              <NativeSwitch
                checked={camOn}
                onToggle={onToggleCam}
                label={camOn ? 'Matikan kamera' : 'Nyalakan kamera'}
              />
            </div>
          </div>

          <div className="mt-5 rounded-2xl bg-black/25 px-4 py-3">
            <p className="text-xs font-medium uppercase tracking-wide text-white/40">Kode ruang</p>
            <div className="mt-1 flex items-center gap-2">
              <p className="min-w-0 flex-1 truncate font-mono text-[15px] font-medium">{roomId}</p>
              <button
                type="button"
                onClick={onCopyLink}
                aria-label="Salin tautan undangan"
                className="flex size-9 shrink-0 items-center justify-center rounded-full text-[#2d88ff] transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
              >
                {copied ? <Check className="size-4 text-[#31a24c]" /> : <Copy className="size-4" />}
              </button>
            </div>
          </div>

          <button
            type="button"
            onClick={onJoin}
            className="mt-6 flex h-12 w-full items-center justify-center gap-2 rounded-full bg-[#0084ff] px-5 text-[15px] font-semibold text-white transition hover:bg-[#0073e6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] focus-visible:ring-offset-2 focus-visible:ring-offset-[#242526]"
          >
            <PhoneCall className="size-5" aria-hidden="true" />
            {mode === 'audio' ? 'Mulai panggilan suara' : 'Bergabung ke panggilan'}
          </button>
          <p className="mt-3 text-center text-xs leading-5 text-white/40">
            Bagikan tautan undangan agar orang yang kamu hubungi masuk ke ruang yang sama.
          </p>
        </aside>
      </section>
    </main>
  )
}

function NativeSwitch({
  checked,
  onToggle,
  label,
}: {
  checked: boolean
  onToggle: () => void
  label: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
      className={cn(
        'relative inline-flex h-8 w-[52px] shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] focus-visible:ring-offset-2 focus-visible:ring-offset-[#242526]',
        checked ? 'bg-[#0084ff]' : 'bg-white/20',
      )}
    >
      <span
        className={cn(
          'block size-7 rounded-full bg-white shadow transition-transform',
          checked ? 'translate-x-[1.375rem]' : 'translate-x-0.5',
        )}
      />
    </button>
  )
}
