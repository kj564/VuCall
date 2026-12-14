'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import {
  Check,
  ChevronRight,
  Copy,
  MessageCircle,
  Mic,
  Phone,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  SquarePen,
  Star,
  Trash2,
  Video,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { AccountPanel } from './account-panel'

type RoomEntry = {
  id: string
  lastUsed: number
  favorite?: boolean
}

type LobbyView = 'chats' | 'calls' | 'favorites' | 'settings'

const RECENT_ROOMS_KEY = 'vucall:recent-rooms:v1'

function genRoomId(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('')
}

function normalizeRoom(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30)
}

function loadRecentRooms(): RoomEntry[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_ROOMS_KEY) || '[]') as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter(
        (item): item is RoomEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as RoomEntry).id === 'string' &&
          typeof (item as RoomEntry).lastUsed === 'number',
      )
      .slice(0, 20)
  } catch {
    return []
  }
}

function saveRecentRooms(rooms: RoomEntry[]) {
  try {
    localStorage.setItem(RECENT_ROOMS_KEY, JSON.stringify(rooms.slice(0, 20)))
  } catch {
    // Private browsing / storage quota: recent rooms are only a convenience.
  }
}

function roomInitials(id: string): string {
  const parts = id.split('-').filter(Boolean)
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
  return id.slice(0, 2).toUpperCase() || 'VC'
}

function roomGradient(id: string): string {
  const gradients = [
    'from-[#0084ff] to-[#7b2ff7]',
    'from-[#00a2ff] to-[#00d084]',
    'from-[#f02849] to-[#f5533d]',
    'from-[#7b2ff7] to-[#f107a3]',
    'from-[#0f9d58] to-[#0084ff]',
  ]
  let hash = 0
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return gradients[hash % gradients.length]
}

function formatLastUsed(timestamp: number): string {
  const date = new Date(timestamp)
  const today = new Date()
  const sameDay = date.toDateString() === today.toDateString()
  return new Intl.DateTimeFormat('id-ID', {
    ...(sameDay
      ? { hour: '2-digit' as const, minute: '2-digit' as const }
      : { day: 'numeric' as const, month: 'short' as const }),
  }).format(date)
}

export function Lobby() {
  const router = useRouter()
  const [roomName, setRoomName] = React.useState('')
  const [copiedId, setCopiedId] = React.useState<string | null>(null)
  const [recentRooms, setRecentRooms] = React.useState<RoomEntry[]>([])
  const [view, setView] = React.useState<LobbyView>('chats')

  const trimmedName = normalizeRoom(roomName)

  React.useEffect(() => {
    setRecentRooms(loadRecentRooms())
  }, [])

  const rememberRoom = React.useCallback((id: string) => {
    setRecentRooms((previous) => {
      const existing = previous.find((room) => room.id === id)
      const next = [
        { id, lastUsed: Date.now(), favorite: existing?.favorite },
        ...previous.filter((room) => room.id !== id),
      ].slice(0, 20)
      saveRecentRooms(next)
      return next
    })
  }, [])

  const openRoom = React.useCallback(
    (id: string) => {
      const normalized = normalizeRoom(id)
      if (!normalized) return
      rememberRoom(normalized)
      router.push(`/?room=${encodeURIComponent(normalized)}`)
    },
    [rememberRoom, router],
  )

  const createRoom = React.useCallback(() => {
    openRoom(trimmedName || genRoomId())
  }, [openRoom, trimmedName])

  const submitSearch = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (trimmedName) openRoom(trimmedName)
    else createRoom()
  }

  const copyInvite = async (id?: string) => {
    const roomId = normalizeRoom(id || trimmedName || genRoomId())
    const url = new URL(window.location.href)
    url.searchParams.set('room', roomId)
    rememberRoom(roomId)
    setRoomName(roomId)
    try {
      await navigator.clipboard.writeText(url.toString())
      setCopiedId(roomId)
      window.setTimeout(() => setCopiedId(null), 1800)
    } catch {
      setCopiedId(null)
    }
  }

  const toggleFavorite = (id: string) => {
    setRecentRooms((previous) => {
      const next = previous.map((room) =>
        room.id === id ? { ...room, favorite: !room.favorite } : room,
      )
      saveRecentRooms(next)
      return next
    })
  }

  const removeRoom = (id: string) => {
    setRecentRooms((previous) => {
      const next = previous.filter((room) => room.id !== id)
      saveRecentRooms(next)
      return next
    })
  }

  const visibleRooms = recentRooms.filter((room) => {
    if (view === 'favorites' && !room.favorite) return false
    if (!trimmedName) return true
    return room.id.includes(trimmedName)
  })

  const chips: Array<{ view: LobbyView; label: string }> = [
    { view: 'chats', label: 'Semua' },
    { view: 'calls', label: 'Panggilan' },
    { view: 'favorites', label: 'Favorit' },
  ]

  return (
    <main className="min-h-[100dvh] bg-black text-[#e4e6eb]">
      <div className="mx-auto flex min-h-[100dvh] w-full max-w-[1440px]">
        <section
          aria-label="Daftar ruang VuCall"
          className="flex min-h-[100dvh] w-full flex-col border-white/10 bg-black pb-20 md:w-[392px] md:shrink-0 md:border-r md:pb-0"
        >
          <header className="px-4 pb-2 pt-4 sm:px-5">
            <div className="flex items-center gap-3">
              <span className="relative flex size-10 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] via-[#7b2ff7] to-[#f107a3] text-sm font-bold text-white">
                V
                <span className="absolute bottom-0 right-0 size-3 rounded-full border-2 border-black bg-[#31a24c]" />
              </span>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-[28px] font-bold leading-8 tracking-[-0.02em] text-white">
                  Chat
                </h1>
                <p className="-mt-0.5 text-xs text-white/50">VuCall · video call 1:1</p>
              </div>
              <button
                type="button"
                onClick={createRoom}
                aria-label="Buat ruang baru"
                title="Buat ruang baru"
                className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c] text-white transition hover:bg-[#4e4f50] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
              >
                <SquarePen className="size-5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={createRoom}
                aria-label="Mulai video call baru"
                title="Mulai video call baru"
                className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c] text-white transition hover:bg-[#4e4f50] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
              >
                <Video className="size-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={submitSearch} className="mt-4">
              <label className="flex h-10 items-center gap-2 rounded-full bg-[#3a3b3c] px-3.5 text-white/60 transition focus-within:bg-[#444546] focus-within:ring-2 focus-within:ring-[#0084ff]/70">
                <Search className="size-[18px] shrink-0" aria-hidden="true" />
                <span className="sr-only">Cari atau masukkan kode ruang</span>
                <input
                  type="text"
                  inputMode="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  value={roomName}
                  onChange={(event) => setRoomName(event.target.value)}
                  placeholder="Cari atau masukkan kode ruang"
                  maxLength={30}
                  className="min-w-0 flex-1 bg-transparent text-[15px] text-white outline-none placeholder:text-white/55"
                />
                {trimmedName ? (
                  <button
                    type="submit"
                    className="shrink-0 rounded-full bg-[#0084ff] px-3 py-1 text-xs font-semibold text-white transition hover:bg-[#0073e6]"
                  >
                    Gabung
                  </button>
                ) : null}
              </label>
            </form>

            <div className="scrollbar-thin mt-3 flex gap-2 overflow-x-auto pb-1" aria-label="Filter ruang">
              {chips.map((chip) => (
                <button
                  key={chip.view}
                  type="button"
                  aria-pressed={view === chip.view}
                  onClick={() => setView(chip.view)}
                  className={cn(
                    'shrink-0 rounded-full px-3.5 py-1.5 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]',
                    view === chip.view
                      ? 'bg-[#263951] text-[#2d88ff]'
                      : 'bg-[#3a3b3c] text-white/85 hover:bg-[#4e4f50]',
                  )}
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </header>

          <div className="scrollbar-thin flex-1 overflow-y-auto px-2 py-2">
            {view !== 'settings' ? <AccountPanel /> : null}
            {view === 'settings' ? (
              <div className="space-y-1 px-2 py-2">
                <div className="flex gap-3 rounded-2xl px-3 py-3 hover:bg-white/[0.06]">
                  <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-[#263951] text-[#2d88ff]">
                    <ShieldCheck className="size-5" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="font-medium text-white">Media peer-to-peer</p>
                    <p className="mt-0.5 text-sm leading-5 text-white/55">
                      Jalur langsung antar-browser diprioritaskan agar panggilan lancar dan biaya relay rendah.
                    </p>
                  </div>
                </div>
                <div className="flex gap-3 rounded-2xl px-3 py-3 hover:bg-white/[0.06]">
                  <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-[#3a3b3c] text-white/80">
                    <Mic className="size-5" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="font-medium text-white">Kamera & mikrofon</p>
                    <p className="mt-0.5 text-sm leading-5 text-white/55">
                      Izin perangkat diminta browser sebelum masuk panggilan dan bisa dimatikan kapan saja.
                    </p>
                  </div>
                </div>
                <div className="flex gap-3 rounded-2xl px-3 py-3 hover:bg-white/[0.06]">
                  <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-[#3a3b3c] text-white/80">
                    <Settings className="size-5" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="font-medium text-white">Hosting statis</p>
                    <p className="mt-0.5 text-sm leading-5 text-white/55">
                      Antarmuka VuCall berjalan penuh dari GitHub Pages tanpa server aplikasi.
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  onClick={createRoom}
                  className="group flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
                >
                  <span className="flex size-14 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] to-[#7b2ff7] text-white">
                    <Plus className="size-6" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-medium text-white">
                      Buat ruang baru
                    </span>
                    <span className="mt-0.5 block truncate text-sm text-white/55">
                      Mulai video call dan bagikan tautannya
                    </span>
                  </span>
                  <Video className="size-5 shrink-0 text-[#2d88ff]" aria-hidden="true" />
                </button>

                {visibleRooms.map((room) => (
                  <div
                    key={room.id}
                    className="group flex items-center gap-1 rounded-2xl pr-1 transition hover:bg-white/[0.06]"
                  >
                    <button
                      type="button"
                      onClick={() => openRoom(room.id)}
                      className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
                    >
                      <span
                        className={cn(
                          'relative flex size-14 shrink-0 items-center justify-center rounded-full bg-gradient-to-br text-base font-bold text-white',
                          roomGradient(room.id),
                        )}
                      >
                        {roomInitials(room.id)}
                        <span className="absolute bottom-0.5 right-0.5 size-3.5 rounded-full border-[3px] border-black bg-[#31a24c]" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline gap-2">
                          <span className="truncate text-[15px] font-medium text-white">
                            {room.id}
                          </span>
                          <span className="ml-auto shrink-0 text-xs text-white/45">
                            {formatLastUsed(room.lastUsed)}
                          </span>
                        </span>
                        <span className="mt-0.5 flex items-center gap-1 truncate text-sm text-white/55">
                          {view === 'calls' ? (
                            <Phone className="size-3.5 shrink-0" aria-hidden="true" />
                          ) : (
                            <Video className="size-3.5 shrink-0" aria-hidden="true" />
                          )}
                          <span className="truncate">Video call 1:1 · ketuk untuk masuk</span>
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleFavorite(room.id)}
                      aria-label={room.favorite ? `Hapus ${room.id} dari favorit` : `Tandai ${room.id} sebagai favorit`}
                      aria-pressed={Boolean(room.favorite)}
                      className="flex size-9 shrink-0 items-center justify-center rounded-full text-white/45 transition hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
                    >
                      <Star
                        className={cn('size-[18px]', room.favorite && 'fill-[#f5c33b] text-[#f5c33b]')}
                        aria-hidden="true"
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => void copyInvite(room.id)}
                      aria-label={`Salin tautan ruang ${room.id}`}
                      className="hidden size-9 shrink-0 items-center justify-center rounded-full text-white/45 transition hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] sm:flex"
                    >
                      {copiedId === room.id ? (
                        <Check className="size-[18px] text-[#31a24c]" aria-hidden="true" />
                      ) : (
                        <Copy className="size-[18px]" aria-hidden="true" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => removeRoom(room.id)}
                      aria-label={`Hapus ${room.id} dari daftar terbaru`}
                      className="hidden size-9 shrink-0 items-center justify-center rounded-full text-white/35 opacity-0 transition hover:bg-white/10 hover:text-white focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] group-hover:opacity-100 lg:flex"
                    >
                      <Trash2 className="size-[17px]" aria-hidden="true" />
                    </button>
                  </div>
                ))}

                {visibleRooms.length === 0 ? (
                  <div className="px-6 py-12 text-center">
                    <span className="mx-auto flex size-20 items-center justify-center rounded-full bg-[#242526] text-white/45">
                      <MessageCircle className="size-9" aria-hidden="true" />
                    </span>
                    <p className="mt-4 font-medium text-white">
                      {view === 'favorites' ? 'Belum ada ruang favorit' : 'Belum ada ruang terbaru'}
                    </p>
                    <p className="mx-auto mt-1 max-w-[260px] text-sm leading-5 text-white/50">
                      {trimmedName
                        ? `Tekan Gabung untuk masuk ke ruang “${trimmedName}”.`
                        : 'Buat ruang pertamamu, lalu kirim tautannya ke orang yang ingin kamu hubungi.'}
                    </p>
                  </div>
                ) : null}
              </>
            )}
          </div>

          <nav
            aria-label="Navigasi VuCall"
            className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-4 border-t border-white/10 bg-black/95 px-2 pb-[env(safe-area-inset-bottom)] pt-1 backdrop-blur md:hidden"
          >
            {[
              { view: 'chats' as const, label: 'Chat', icon: MessageCircle },
              { view: 'calls' as const, label: 'Panggilan', icon: Phone },
              { view: 'favorites' as const, label: 'Favorit', icon: Star },
              { view: 'settings' as const, label: 'Pengaturan', icon: Settings },
            ].map(({ view: itemView, label, icon: Icon }) => (
              <button
                key={itemView}
                type="button"
                aria-pressed={view === itemView}
                onClick={() => setView(itemView)}
                className={cn(
                  'flex flex-col items-center gap-0.5 rounded-xl py-1.5 text-[11px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]',
                  view === itemView ? 'text-[#2d88ff]' : 'text-white/55',
                )}
              >
                <Icon className="size-6" aria-hidden="true" />
                {label}
              </button>
            ))}
          </nav>
        </section>

        <section className="relative hidden min-w-0 flex-1 items-center justify-center overflow-hidden bg-[#18191a] px-10 md:flex">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_35%,rgba(0,132,255,0.16),transparent_34rem)]"
          />
          <div className="animate-vucall-pop-in relative w-full max-w-md text-center">
            <div className="relative mx-auto size-28">
              <span className="flex size-28 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] via-[#7b2ff7] to-[#f107a3] text-4xl font-bold text-white shadow-2xl shadow-[#0084ff]/20">
                V
              </span>
              <span className="absolute bottom-1 right-1 size-7 rounded-full border-4 border-[#18191a] bg-[#31a24c]" />
            </div>
            <h2 className="mt-6 text-[28px] font-bold tracking-[-0.02em] text-white">
              Mulai video call
            </h2>
            <p className="mx-auto mt-2 max-w-sm text-[15px] leading-6 text-white/55">
              Buat ruang privat untuk berdua atau masukkan kode dari pasanganmu. Media mengalir
              peer-to-peer antar-browser.
            </p>

            <form onSubmit={submitSearch} className="mt-7 space-y-3 text-left">
              <label htmlFor="desktop-room-name" className="block text-sm font-medium text-white/80">
                Nama atau kode ruang <span className="font-normal text-white/40">(opsional)</span>
              </label>
              <input
                id="desktop-room-name"
                type="text"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                value={roomName}
                onChange={(event) => setRoomName(event.target.value)}
                placeholder="contoh: kita-malam-ini"
                maxLength={30}
                className="h-12 w-full rounded-full bg-[#3a3b3c] px-5 text-[15px] text-white outline-none transition placeholder:text-white/45 focus:bg-[#444546] focus:ring-2 focus:ring-[#0084ff]/70"
              />
              <button
                type="submit"
                className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-[#0084ff] px-5 text-[15px] font-semibold text-white transition hover:bg-[#0073e6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] focus-visible:ring-offset-2 focus-visible:ring-offset-[#18191a]"
              >
                <Video className="size-5" aria-hidden="true" />
                {trimmedName ? `Gabung ke ${trimmedName}` : 'Buat ruang panggilan'}
                <ChevronRight className="size-5" aria-hidden="true" />
              </button>
            </form>

            <button
              type="button"
              onClick={() => void copyInvite()}
              className="mt-3 inline-flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-[#2d88ff] transition hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
            >
              {copiedId ? (
                <Check className="size-4 text-[#31a24c]" aria-hidden="true" />
              ) : (
                <Copy className="size-4" aria-hidden="true" />
              )}
              {copiedId ? 'Tautan undangan disalin' : 'Buat dan salin tautan undangan'}
            </button>

            <p className="mt-8 flex items-center justify-center gap-2 text-xs text-white/40">
              <ShieldCheck className="size-4" aria-hidden="true" />
              Kamera dan mikrofon hanya aktif setelah izin browser.
            </p>
          </div>
        </section>
      </div>
    </main>
  )
}
