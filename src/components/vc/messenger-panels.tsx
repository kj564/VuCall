'use client'

import '@/app/lazy.css'

import * as React from 'react'
import {
  ArrowLeft,
  Check,
  Copy,
  Hash,
  Lock,
  MessageCircle,
  Phone,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Plus,
  Search,
  ShieldCheck,
  SquarePen,
  UserPlus,
  Users,
  Video,
  X,
} from 'lucide-react'
import type { ApiUser, CallMode, CallRecord } from '@/lib/api'
import { apiExtras } from '@/lib/api-extras'
import { formatConversationTime, isOnline, presenceLabel, type LocalMessage } from '@/lib/chat'
import { cn } from '@/lib/utils'
import { Avatar, IconButton } from './messenger-ui'
import { useRingtone } from '@/lib/ringtone'

/** Panel sekunder Messenger sebagai chunk lazy agar Chats initial ringan. */

const RECENT_ROOMS_KEY = 'vucall:recent-rooms:v1'

function loadRecentRooms(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(RECENT_ROOMS_KEY) || '[]') as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .map((item) =>
        typeof item === 'string'
          ? item
          : item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
            ? String((item as { id: string }).id)
            : '',
      )
      .filter(Boolean)
      .slice(0, 8)
  } catch {
    return []
  }
}

function rememberRoom(room: string) {
  try {
    const rooms = [room, ...loadRecentRooms().filter((item) => item !== room)].slice(0, 8)
    localStorage.setItem(
      RECENT_ROOMS_KEY,
      JSON.stringify(rooms.map((id) => ({ id, lastUsed: Date.now() }))),
    )
  } catch {
    // Convenience only.
  }
}

function genRoomId() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('')
}

function normalizeRoom(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30)
}


export function EmptyState({
  icon,
  title,
  body,
  actionLabel,
  onAction,
}: {
  icon: React.ReactNode
  title: string
  body: string
  actionLabel?: string
  onAction?: () => void
}) {
  return (
    <div className="vox-pop-in px-6 py-12 text-center">
      <span className="vox-idle mx-auto flex size-20 items-center justify-center rounded-full bg-[#242526] text-white/45">
        {icon}
      </span>
      <p className="mt-4 font-medium text-white">{title}</p>
      <p className="mx-auto mt-1 max-w-[280px] text-sm leading-5 text-white/50">{body}</p>
      {actionLabel && onAction ? (
        <button
          type="button"
          onClick={onAction}
          className="vox-press mt-5 min-h-11 rounded-full bg-[#0084ff] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#0073e6]"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  )
}


export function AuthScreen({
  configured,
  onLogin,
  onRegister,
  onRoomCode,
}: {
  configured: boolean
  onLogin: (email: string, password: string) => Promise<void>
  onRegister: (email: string, password: string, displayName: string) => Promise<void>
  onRoomCode: () => void
}) {
  const [mode, setMode] = React.useState<'login' | 'register'>('login')
  const [name, setName] = React.useState('')
  const [email, setEmail] = React.useState('')
  const [password, setPassword] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const input =
    'h-12 w-full rounded-2xl bg-[#242526] px-4 text-[15px] text-white outline-none ring-1 ring-white/10 placeholder:text-white/45 focus:ring-2 focus:ring-[#0084ff]'

  return (
    <main className="relative flex min-h-[100dvh] items-center justify-center overflow-hidden bg-black px-4 py-8 text-white">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_20%,rgba(0,132,255,0.24),transparent_30rem)]" />
      <section className="vox-panel-in relative w-full max-w-[420px]">
        <div className="text-center">
          <span className="mx-auto flex size-20 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] via-[#7b2ff7] to-[#f107a3] text-3xl font-bold shadow-2xl shadow-[#0084ff]/25">
            V
          </span>
          <h1 className="mt-5 text-3xl font-bold tracking-[-0.02em]">VuCall</h1>
          <p className="mx-auto mt-2 max-w-sm text-[15px] leading-6 text-white/55">
            Chat terenkripsi dan video call 1:1 super lancar, langsung dari browser.
          </p>
        </div>

        <form
          className="mt-8 space-y-3 rounded-[28px] bg-[#18191a] p-5 ring-1 ring-white/10"
          onSubmit={(event) => {
            event.preventDefault()
            if (!configured) return
            setBusy(true)
            setError(null)
            const action =
              mode === 'register'
                ? onRegister(email.trim(), password, name.trim())
                : onLogin(email.trim(), password)
            void action
              .catch((err) => setError(err instanceof Error ? err.message : 'Gagal masuk.'))
              .finally(() => setBusy(false))
          }}
        >
          <h2 className="text-lg font-semibold">
            {mode === 'login' ? 'Masuk ke VuCall' : 'Buat akun VuCall'}
          </h2>
          {mode === 'register' ? (
            <input
              className={input}
              aria-label="Nama tampilan"
              placeholder="Nama tampilan"
              autoComplete="name"
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          ) : null}
          <input
            className={input}
            aria-label="Email"
            placeholder="Email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <input
            className={input}
            aria-label="Kata sandi"
            placeholder="Kata sandi (min. 8 karakter)"
            type="password"
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
            required
            minLength={8}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          {error ? <p role="alert" className="text-sm text-[#ff8fa3]">{error}</p> : null}
          {!configured ? (
            <p className="text-sm text-[#ff8fa3]">Backend VuCall belum dikonfigurasi pada build ini.</p>
          ) : null}
          <button
            type="submit"
            disabled={busy || !configured}
            className="flex h-12 w-full items-center justify-center rounded-full bg-[#0084ff] text-[15px] font-semibold text-white transition hover:bg-[#0073e6] disabled:opacity-40"
          >
            {busy ? 'Memproses…' : mode === 'login' ? 'Masuk' : 'Daftar'}
          </button>
          <button
            type="button"
            onClick={() => setMode(mode === 'login' ? 'register' : 'login')}
            className="w-full py-1 text-sm font-medium text-[#2d88ff]"
          >
            {mode === 'login' ? 'Belum punya akun? Daftar' : 'Sudah punya akun? Masuk'}
          </button>
        </form>

        <p className="mt-5 flex items-start justify-center gap-2 text-center text-xs leading-5 text-white/45">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-[#31a24c]" aria-hidden="true" />
          Chat dan media terenkripsi end-to-end. Kunci privat tidak meninggalkan perangkatmu.
        </p>
        <button
          type="button"
          onClick={onRoomCode}
          className="mx-auto mt-4 flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium text-white/60 hover:bg-white/[0.06] hover:text-white"
        >
          <Hash className="size-4" aria-hidden="true" /> Gabung dengan kode ruang
        </button>
      </section>
    </main>
  )
}

export function CallsPanel({
  calls,
  displayNameFor,
  onOpenChat,
  onCall,
  onRoomCode,
}: {
  calls: CallRecord[]
  displayNameFor: (contact: ApiUser) => string
  onOpenChat: (contact: ApiUser) => void
  onCall: (contact: ApiUser, mode: CallMode) => void
  onRoomCode: () => void
}) {
  return (
    <>
      <header className="shrink-0 px-4 pb-2 pt-4">
        <div className="flex items-center gap-3">
          <h1 className="flex-1 text-[28px] font-bold leading-8 text-white">Calls</h1>
          <button
            type="button"
            aria-label="Panggilan kode ruang"
            title="Panggilan kode ruang"
            onClick={onRoomCode}
            className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c] text-white hover:bg-[#4e4f50]"
          >
            <Hash className="size-5" aria-hidden="true" />
          </button>
        </div>
        <p className="mt-1 text-sm text-white/50">Riwayat panggilan suara dan video 1:1.</p>
      </header>
      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 pb-24 pt-2 md:pb-3">
        {calls.map((call) => {
          const missed = call.status === 'missed' || call.status === 'declined'
          const Icon =
            call.status === 'missed'
              ? PhoneMissed
              : call.direction === 'incoming'
                ? PhoneIncoming
                : PhoneOutgoing
          const durationSeconds =
            call.answeredAt && call.endedAt
              ? Math.max(0, Math.round((call.endedAt - call.answeredAt) / 1000))
              : null
          const duration =
            durationSeconds === null
              ? ''
              : durationSeconds < 60
                ? ` · ${durationSeconds} dtk`
                : ` · ${Math.floor(durationSeconds / 60)}m ${String(durationSeconds % 60).padStart(2, '0')}d`
          const statusLabel =
            call.status === 'missed'
              ? 'Tak terjawab'
              : call.status === 'declined'
                ? 'Ditolak'
                : call.direction === 'incoming'
                  ? 'Masuk'
                  : 'Keluar'
          return (
            <div key={call.id} className="group mx-1 flex items-center gap-1 rounded-2xl pr-1 hover:bg-white/[0.06]">
              <button
                type="button"
                onClick={() => onOpenChat(call.peer)}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl px-2.5 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
              >
                <Avatar user={call.peer} />
                <span className="min-w-0 flex-1">
                  <span className={cn('block truncate text-[15px] font-medium', missed ? 'text-[#f02849]' : 'text-white')}>
                    {displayNameFor(call.peer)}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 truncate text-sm text-white/55">
                    <Icon className={cn('size-4 shrink-0', missed && 'text-[#f02849]')} aria-hidden="true" />
                    <span className="truncate">
                      {statusLabel} ·{' '}
                      {call.mode === 'video' ? 'Video' : 'Suara'} · {formatConversationTime(call.createdAt)}
                      {duration}
                    </span>
                  </span>
                </span>
              </button>
              <IconButton label={`Panggilan suara ${displayNameFor(call.peer)}`} onClick={() => onCall(call.peer, 'audio')}>
                <Phone className="size-[22px] fill-current" aria-hidden="true" />
              </IconButton>
              <IconButton label={`Video call ${displayNameFor(call.peer)}`} onClick={() => onCall(call.peer, 'video')}>
                <Video className="size-7 fill-current" aria-hidden="true" />
              </IconButton>
            </div>
          )
        })}
        {calls.length === 0 ? (
          <EmptyState
            icon={<Phone className="size-9" aria-hidden="true" />}
            title="Belum ada panggilan"
            body="Panggilan suara dan video yang kamu buat atau terima akan muncul di sini."
            actionLabel="Gabung kode ruang"
            onAction={onRoomCode}
          />
        ) : null}
      </div>
    </>
  )
}

export function PeoplePanel({
  token,
  currentUser,
  contacts,
  displayNameFor,
  onContactsChanged,
  onOpenChat,
  onCall,
}: {
  token: string
  currentUser: ApiUser
  contacts: ApiUser[]
  displayNameFor: (contact: ApiUser) => string
  onContactsChanged: () => void
  onOpenChat: (contact: ApiUser) => void
  onCall: (contact: ApiUser, mode: CallMode) => void
}) {
  const [query, setQuery] = React.useState('')
  const [results, setResults] = React.useState<ApiUser[]>([])
  const [searchedQuery, setSearchedQuery] = React.useState<string | null>(null)
  const [addingId, setAddingId] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const active = contacts.filter((contact) => isOnline(contact.lastSeenAt))
  const visibleContacts = contacts.filter((contact) => {
    const needle = query.trim().toLowerCase()
    return (
      !needle ||
      contact.displayName.toLowerCase().includes(needle) ||
      contact.email.toLowerCase().includes(needle)
    )
  })

  const search = async () => {
    if (!query.trim()) return
    setBusy(true)
    setError(null)
    try {
      const { users } = await apiExtras.searchUsers(token, query.trim())
      setResults(users.filter((user) => user.id !== currentUser.id))
      setSearchedQuery(query.trim())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pencarian gagal.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <header className="shrink-0 px-4 pb-2 pt-4">
        <h1 className="text-[28px] font-bold leading-8 text-white">People</h1>
        <div className="mt-4 flex gap-2">
          <label className="flex h-10 flex-1 items-center gap-2 rounded-full bg-[#3a3b3c] px-3.5 text-white/60 focus-within:ring-2 focus-within:ring-[#0084ff]/70">
            <Search className="size-[18px] shrink-0" aria-hidden="true" />
            <input
              value={query}
              aria-label="Cari nama atau email"
              onChange={(event) => {
                setQuery(event.target.value)
                setSearchedQuery(null)
                setResults([])
              }}
              onKeyDown={(event) => event.key === 'Enter' && void search()}
              placeholder="Cari nama atau email"
              className="min-w-0 flex-1 bg-transparent text-[15px] text-white outline-none placeholder:text-white/55"
            />
          </label>
          <button
            type="button"
            disabled={busy || !query.trim()}
            onClick={() => void search()}
            className="vox-press min-h-11 rounded-full bg-[#0084ff] px-4 text-sm font-semibold text-white disabled:opacity-40"
          >
            Cari
          </button>
        </div>
        {error ? <p role="alert" className="mt-2 text-sm text-[#ff8fa3]">{error}</p> : null}
      </header>

      <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 pb-24 md:pb-3">
        {results.length ? (
          <section aria-label="Hasil pencarian" className="px-2 py-2">
            <h2 className="px-2 pb-1 text-sm font-semibold text-white/60">Hasil pencarian</h2>
            {results.map((result) => {
              const already = contacts.some((contact) => contact.id === result.id)
              return (
                <div key={result.id} className="flex items-center gap-3 rounded-2xl px-2.5 py-2.5 hover:bg-white/[0.06]">
                  <Avatar user={result} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-white">{result.displayName}</span>
                    <span className="block truncate text-sm text-white/60">
                      {result.email} · {presenceLabel(result.lastSeenAt)}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={already ? `${result.displayName} sudah kontak` : `Tambah ${result.displayName} sebagai kontak dua arah`}
                    disabled={already || addingId === result.id}
                    onClick={() => {
                      setAddingId(result.id)
                      setError(null)
                      void apiExtras
                        .addContact(token, result.id)
                        .then(() => {
                          setResults([])
                          setSearchedQuery(null)
                          setQuery('')
                          onContactsChanged()
                        })
                        .catch((err) =>
                          setError(
                            err instanceof Error ? err.message : 'Kontak gagal ditambahkan.',
                          ),
                        )
                        .finally(() => setAddingId(null))
                    }}
                    className="vox-press flex min-h-11 items-center gap-1.5 rounded-full bg-[#0084ff] px-3.5 py-2 text-sm font-semibold text-white disabled:bg-[#3a3b3c] disabled:text-white/50"
                  >
                    {already ? <Check className="size-4" /> : <UserPlus className="size-4" />}
                    {already ? 'Kontak' : addingId === result.id ? 'Menambah…' : 'Tambah'}
                  </button>
                </div>
              )
            })}
          </section>
        ) : null}

        {searchedQuery && results.length === 0 ? (
          <p className="px-4 py-3 text-sm text-white/60" role="status">
            Tidak ada pengguna untuk “{searchedQuery}”. Periksa ejaan nama/email, atau minta
            temanmu mendaftar dulu.
          </p>
        ) : null}

        {active.length ? (
          <section aria-label="Aktif sekarang" className="px-2 py-2">
            <h2 className="px-2 pb-2 text-sm font-semibold text-white/60">Aktif sekarang</h2>
            <div className="scrollbar-thin flex gap-4 overflow-x-auto px-2 pb-1">
              {active.map((contact) => (
                <button
                  key={contact.id}
                  type="button"
                  aria-label={`${displayNameFor(contact)}, aktif sekarang`}
                  onClick={() => onOpenChat(contact)}
                  className="flex w-16 shrink-0 flex-col items-center gap-1.5 rounded-2xl py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
                >
                  <Avatar user={contact} size="lg" />
                  <span className="w-full truncate text-center text-xs text-white/75">
                    {displayNameFor(contact).split(' ')[0]}
                  </span>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        <section aria-label="Semua kontak" className="px-2 py-2">
          <h2 className="px-2 pb-1 text-sm font-semibold text-white/60">Semua kontak</h2>
          {visibleContacts.map((contact) => (
            <div key={contact.id} className="group flex items-center gap-1 rounded-2xl pr-1 hover:bg-white/[0.06]">
              <button
                type="button"
                onClick={() => onOpenChat(contact)}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl px-2.5 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
              >
                <Avatar user={contact} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[15px] font-medium text-white">{displayNameFor(contact)}</span>
                  <span className="block truncate text-sm text-white/50">{presenceLabel(contact.lastSeenAt)}</span>
                </span>
              </button>
              <IconButton label={`Chat ${displayNameFor(contact)}`} onClick={() => onOpenChat(contact)}>
                <MessageCircle className="size-6" aria-hidden="true" />
              </IconButton>
              <IconButton label={`Video call ${displayNameFor(contact)}`} onClick={() => onCall(contact, 'video')}>
                <Video className="size-7 fill-current" aria-hidden="true" />
              </IconButton>
            </div>
          ))}
          {visibleContacts.length === 0 ? (
            <EmptyState
              icon={<Users className="size-9" aria-hidden="true" />}
              title="Belum ada kontak"
              body="Cari email temanmu di atas, tambahkan sebagai kontak, lalu chat atau video call."
            />
          ) : null}
        </section>
      </div>
    </>
  )
}

export function RoomCodeDialog({
  onClose,
  onOpen,
}: {
  onClose: () => void
  onOpen: (room: string) => void
}) {
  const [room, setRoom] = React.useState('')
  const [recent, setRecent] = React.useState<string[]>([])
  const [copied, setCopied] = React.useState(false)
  React.useEffect(() => setRecent(loadRecentRooms()), [])
  const normalized = normalizeRoom(room)

  const copyInvite = async () => {
    const code = normalized || genRoomId()
    setRoom(code)
    const url = new URL(window.location.href)
    url.search = ''
    url.searchParams.set('room', code)
    url.searchParams.set('name', code)
    url.searchParams.set('mode', 'video')
    try {
      await navigator.clipboard.writeText(url.toString())
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard can be unavailable in insecure contexts.
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Kode ruang"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <section className="vox-panel-in w-full max-w-md rounded-t-[28px] bg-[#242526] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] text-white shadow-2xl sm:rounded-[28px]">
        <div className="flex items-start gap-3">
          <span className="flex size-12 items-center justify-center rounded-full bg-[#263951] text-[#2d88ff]">
            <Hash className="size-6" aria-hidden="true" />
          </span>
          <div className="flex-1">
            <h2 className="text-xl font-bold">Kode ruang</h2>
            <p className="mt-1 text-sm leading-5 text-white/55">
              Cara lama untuk panggilan cepat tanpa memilih kontak. Chat utama tetap ada di Chats.
            </p>
          </div>
          <IconButton label="Tutup kode ruang" onClick={onClose} className="text-white">
            <X className="size-6" aria-hidden="true" />
          </IconButton>
        </div>
        <form
          className="mt-5 space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            const code = normalized || genRoomId()
            rememberRoom(code)
            onOpen(code)
          }}
        >
          <input
            value={room}
            aria-label="Kode ruang"
            onChange={(event) => setRoom(event.target.value)}
            placeholder="Masukkan kode ruang"
            autoCapitalize="characters"
            autoComplete="off"
            className="h-12 w-full rounded-full bg-[#3a3b3c] px-5 text-[15px] text-white outline-none placeholder:text-white/45 focus:ring-2 focus:ring-[#0084ff]"
          />
          <button
            type="submit"
            className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-[#0084ff] font-semibold text-white hover:bg-[#0073e6]"
          >
            <Video className="size-5" aria-hidden="true" />
            {normalized ? `Gabung ${normalized}` : 'Buat ruang baru'}
          </button>
          <button
            type="button"
            onClick={() => void copyInvite()}
            className="flex h-11 w-full items-center justify-center gap-2 rounded-full bg-[#3a3b3c] text-sm font-semibold text-white hover:bg-[#4e4f50]"
          >
            {copied ? <Check className="size-4 text-[#31a24c]" /> : <Copy className="size-4" />}
            {copied ? 'Tautan disalin' : 'Buat dan salin undangan'}
          </button>
        </form>
        {recent.length ? (
          <div className="mt-5">
            <h3 className="text-sm font-semibold text-white/60">Terbaru</h3>
            <div className="mt-2 flex flex-wrap gap-2">
              {recent.map((item) => (
                <button
                  key={item}
                  type="button"
                  onClick={() => { rememberRoom(item); onOpen(item) }}
                  className="rounded-full bg-[#3a3b3c] px-3.5 py-2 text-sm font-medium hover:bg-[#4e4f50]"
                >
                  {item}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <button
          type="button"
          onClick={onClose}
          className="mt-5 flex w-full items-center justify-center gap-2 py-2 text-sm font-medium text-[#2d88ff]"
        >
          <ArrowLeft className="size-4" aria-hidden="true" /> Kembali ke Chats
        </button>
        <span className="hidden"><Plus /></span>
      </section>
    </div>
  )
}


export function ErrorBanner({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div role="alert" className="vox-banner-in mx-4 mb-2 flex items-center gap-2 rounded-2xl bg-[#f02849]/15 px-3 py-2 text-sm text-[#ff8fa3]">
      <span className="flex-1">{message}</span>
      <button type="button" aria-label="Tutup error" onClick={onClose} className="-m-1 flex size-10 shrink-0 items-center justify-center rounded-full">
        <X className="size-4" aria-hidden="true" />
      </button>
    </div>
  )
}

export function UnlockBanner({ onUnlock }: { onUnlock: (password: string) => Promise<void> }) {
  const [password, setPassword] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  return (
    <form
      className="vox-panel-in mx-4 mb-3 rounded-3xl bg-[#263951] p-4"
      onSubmit={(event) => {
        event.preventDefault()
        setBusy(true)
        setError(null)
        void onUnlock(password)
          .catch((err) => setError(err instanceof Error ? err.message : 'Kata sandi salah.'))
          .finally(() => setBusy(false))
      }}
    >
      <p className="flex items-center gap-2 font-semibold text-white">
        <Lock className="size-4 text-[#2d88ff]" aria-hidden="true" /> Buka chat terenkripsi
      </p>
      <p className="mt-1 text-sm leading-5 text-white/60">
        Kunci privat hanya ada di perangkat ini dan terkunci kata sandi akunmu.
      </p>
      <div className="mt-3 flex gap-2">
        <input
          type="password"
          aria-label="Kata sandi akun"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="Kata sandi"
          className="h-10 min-w-0 flex-1 rounded-full bg-black/30 px-4 text-sm text-white outline-none placeholder:text-white/45 focus:ring-2 focus:ring-[#0084ff]"
        />
        <button
          type="submit"
          disabled={busy || !password}
          className="vox-press min-h-11 rounded-full bg-[#0084ff] px-4 text-sm font-semibold text-white disabled:opacity-40"
        >
          {busy ? 'Membuka…' : 'Buka'}
        </button>
      </div>
      {error ? <p role="alert" className="mt-2 text-sm text-[#ff8fa3]">{error}</p> : null}
    </form>
  )
}


function HighlightedText({ text, query }: { text: string; query: string }) {
  const needle = query.trim().toLowerCase()
  if (!needle) return <>{text}</>
  const parts: React.ReactNode[] = []
  let rest = text
  let key = 0
  for (;;) {
    const index = rest.toLowerCase().indexOf(needle)
    if (index < 0) {
      parts.push(rest)
      break
    }
    if (index > 0) parts.push(rest.slice(0, index))
    parts.push(
      <mark key={key++} className="rounded bg-[#f5c33b]/80 px-0.5 text-black">
        {rest.slice(index, index + needle.length)}
      </mark>,
    )
    rest = rest.slice(index + needle.length)
  }
  return <>{parts}</>
}

export function MessageSearchResults({
  results,
  query = '',
  displayNameFor,
  onOpen,
}: {
  results: Array<{ contact: ApiUser; message: LocalMessage }>
  query?: string
  displayNameFor: (contact: ApiUser) => string
  onOpen: (contact: ApiUser, messageId: string) => void
}) {
  return (
    <section aria-label="Hasil pencarian pesan" className="px-2 pb-2 pt-1">
      <h2 className="px-2 pb-1 text-sm font-semibold text-white/60">Pesan ditemukan</h2>
      {results.map(({ contact, message }) => (
        <button
          key={`${contact.id}-${message.id}`}
          type="button"
          onClick={() => onOpen(contact, message.id)}
          className="vox-stagger-in flex w-full items-center gap-3 rounded-2xl px-2.5 py-2.5 text-left hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
        >
          <Avatar user={contact} size="sm" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-white">
              {displayNameFor(contact)}
            </span>
            <span className="block truncate text-sm text-white/70">
              {message.from === 'me' ? 'Kamu: ' : ''}
              <HighlightedText text={message.text} query={query} />
            </span>
          </span>
          <span className="shrink-0 text-xs text-white/40">
            {formatConversationTime(message.ts)}
          </span>
        </button>
      ))}
    </section>
  )
}

export function DesktopThreadPlaceholder({
  user,
  onNewMessage,
}: {
  user: ApiUser
  onNewMessage: () => void
}) {
  return (
    <div className="relative hidden flex-1 items-center justify-center overflow-hidden bg-[#18191a] px-10 md:flex">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_35%,rgba(0,132,255,0.16),transparent_34rem)]" />
      <div className="relative max-w-md text-center">
        <Avatar user={user} size="xl" className="vox-idle mx-auto" />
        <h2 className="mt-6 text-[28px] font-bold text-white">Pilih percakapan</h2>
        <p className="mx-auto mt-2 max-w-sm text-[15px] leading-6 text-white/55">
          Chat terenkripsi, panggilan suara, dan video call 1:1 ada di satu tempat.
        </p>
        <button
          type="button"
          onClick={onNewMessage}
          className="vox-press mt-6 inline-flex h-11 items-center gap-2 rounded-full bg-[#0084ff] px-5 text-sm font-semibold text-white hover:bg-[#0073e6]"
        >
          <SquarePen className="size-4" aria-hidden="true" /> Pesan baru
        </button>
      </div>
    </div>
  )
}

export function IncomingCallBanner({
  call,
  displayName,
  onDecline,
  onAnswer,
}: {
  call: CallRecord
  displayName: string
  onDecline: () => void
  onAnswer: () => void
}) {
  // Nada dering WebAudio ringan + getar (Android); berhenti saat banner
  // hilang. Browser tanpa gestur sebelumnya tetap menampilkan banner.
  useRingtone(true, 'incoming')
  return (
    <div
      role="alertdialog"
      aria-label={`Panggilan ${call.mode === 'video' ? 'video' : 'suara'} masuk dari ${displayName}`}
      className="vox-banner-in fixed inset-x-3 top-[max(0.75rem,env(safe-area-inset-top))] z-50 mx-auto flex max-w-md items-center gap-3 rounded-[28px] bg-[#242526] p-4 shadow-2xl ring-1 ring-white/10"
    >
      <Avatar user={call.peer} size="lg" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-semibold text-white">{displayName}</p>
        <p className="text-sm text-white/55">
          Panggilan {call.mode === 'video' ? 'video' : 'suara'} masuk…
        </p>
      </div>
      <button
        type="button"
        aria-label="Tolak panggilan"
        onClick={onDecline}
        className="vox-press flex size-12 shrink-0 items-center justify-center rounded-full bg-[#f02849] text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
      >
        <Phone className="size-5 rotate-[135deg] fill-current" aria-hidden="true" />
      </button>
      <button
        type="button"
        aria-label="Jawab panggilan"
        onClick={onAnswer}
        className="vox-answer-pulse vox-press flex size-12 shrink-0 items-center justify-center rounded-full bg-[#31a24c] text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
      >
        {call.mode === 'video' ? (
          <Video className="size-6 fill-current" aria-hidden="true" />
        ) : (
          <Phone className="size-5 fill-current" aria-hidden="true" />
        )}
      </button>
    </div>
  )
}
