'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import {
  CloudUpload,
  Download,
  Lock,
  LogOut,
  Search,
  Send,
  ShieldCheck,
  UserPlus,
  Video,
} from 'lucide-react'
import { api, apiConfigured, pairRoomId, type ApiUser } from '@/lib/api'
import { ensureCrypto, useAuthStore } from '@/lib/auth'
import { decryptMessage, encryptMessage, fingerprint, fromB64, toB64 } from '@/lib/crypto'
import {
  createEncryptedBackup,
  mergeBackup,
  restoreEncryptedBackup,
  type BackupPayload,
} from '@/lib/backup'
import {
  downloadLatestBackup,
  isDriveBackupConfigured,
  uploadBackup,
} from '@/lib/drive-backup'
import { cn } from '@/lib/utils'

/**
 * Account + contacts + E2EE chat + encrypted backup, Messenger-style.
 * Rendered in the lobby only when NEXT_PUBLIC_API_URL is configured;
 * without a backend the app stays in legacy room-code mode.
 *
 * Chat plaintext exists only in this component's memory: sending encrypts
 * with the Rust/WASM core and posts the ciphertext envelope; receiving
 * fetches envelopes and decrypts locally. The Worker stores ciphertext.
 */

type LocalMessage = { id: string; from: 'me' | 'peer'; text: string; ts: number }

const HISTORY_KEY = 'vucall:chat-history:v1'

function loadHistory(): Record<string, LocalMessage[]> {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) || '{}') as Record<string, LocalMessage[]>
  } catch {
    return {}
  }
}

function saveHistory(history: Record<string, LocalMessage[]>) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history))
  } catch {
    // Quota/private mode: history simply will not persist.
  }
}

const inputCls =
  'h-11 w-full rounded-full bg-[#3a3b3c] px-4 text-[15px] text-white outline-none placeholder:text-white/45 focus:bg-[#444546] focus:ring-2 focus:ring-[#0084ff]/70'
const primaryBtn =
  'flex h-11 w-full items-center justify-center gap-2 rounded-full bg-[#0084ff] px-5 text-[15px] font-semibold text-white transition hover:bg-[#0073e6] disabled:opacity-50'

export function AccountPanel() {
  const router = useRouter()
  const { ready, token, user, privateKey, publicKey, init, login, register, logout } =
    useAuthStore()
  const [mode, setMode] = React.useState<'login' | 'register'>('login')
  const [email, setEmail] = React.useState('')
  const [password, setPassword] = React.useState('')
  const [displayName, setDisplayName] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [contacts, setContacts] = React.useState<ApiUser[]>([])
  const [search, setSearch] = React.useState('')
  const [results, setResults] = React.useState<ApiUser[]>([])
  const [active, setActive] = React.useState<ApiUser | null>(null)
  const [history, setHistory] = React.useState<Record<string, LocalMessage[]>>({})
  const [draft, setDraft] = React.useState('')
  const [backupPass, setBackupPass] = React.useState('')
  const [notice, setNotice] = React.useState<string | null>(null)

  React.useEffect(() => {
    void init()
    setHistory(loadHistory())
  }, [init])

  const refreshContacts = React.useCallback(async () => {
    if (!token) return
    try {
      const { contacts: list } = await api.listContacts(token)
      setContacts(list)
    } catch {
      // Non-fatal: keep whatever is shown.
    }
  }, [token])

  React.useEffect(() => {
    void refreshContacts()
  }, [refreshContacts])

  const persistMessage = React.useCallback((contactId: string, msg: LocalMessage) => {
    setHistory((prev) => {
      const existing = prev[contactId] ?? []
      if (existing.some((m) => m.id === msg.id)) return prev
      const next = { ...prev, [contactId]: [...existing, msg].sort((a, b) => a.ts - b.ts) }
      saveHistory(next)
      return next
    })
  }, [])

  const syncConversation = React.useCallback(
    async (contact: ApiUser) => {
      if (!token || !user || !privateKey || !publicKey || !contact.identityPublicKey) return
      await ensureCrypto()
      const { messages } = await api.listMessages(token, contact.id)
      for (const m of messages) {
        try {
          const text = await decryptMessage(
            privateKey,
            publicKey,
            fromB64(contact.identityPublicKey),
            fromB64(m.envelope),
          )
          persistMessage(contact.id, {
            id: m.id,
            from: m.senderId === user.id ? 'me' : 'peer',
            text,
            ts: m.createdAt,
          })
        } catch {
          // Envelope for an older identity key: skip, cannot decrypt here.
        }
      }
      const incoming = messages.filter((m) => m.recipientId === user.id && !m.deliveredAt)
      if (incoming.length) await api.ackMessages(token, incoming.map((m) => m.id)).catch(() => {})
    },
    [token, user, privateKey, publicKey, persistMessage],
  )

  React.useEffect(() => {
    if (!active) return
    void syncConversation(active)
    const timer = setInterval(() => void syncConversation(active), 5000)
    return () => clearInterval(timer)
  }, [active, syncConversation])

  if (!apiConfigured) return null
  if (!ready) return null

  const submitAuth = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (mode === 'register') await register(email.trim(), password, displayName.trim())
      else await login(email.trim(), password)
      setPassword('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal masuk.')
    } finally {
      setBusy(false)
    }
  }

  if (!user || !token) {
    return (
      <section aria-label="Akun VuCall" className="mx-2 mb-2 rounded-3xl bg-[#242526] p-4">
        <h2 className="flex items-center gap-2 font-semibold text-white">
          <Lock className="size-4 text-[#2d88ff]" aria-hidden="true" />
          {mode === 'login' ? 'Masuk ke VuCall' : 'Buat akun VuCall'}
        </h2>
        <p className="mt-1 text-sm text-white/55">
          Akun untuk kontak, chat terenkripsi end-to-end, dan panggilan 1:1.
        </p>
        <form onSubmit={submitAuth} className="mt-3 space-y-2">
          {mode === 'register' ? (
            <input
              className={inputCls}
              placeholder="Nama tampilan"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              required
              autoComplete="name"
            />
          ) : null}
          <input
            className={inputCls}
            placeholder="Email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            autoComplete="email"
          />
          <input
            className={inputCls}
            placeholder="Kata sandi (min. 8 karakter)"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={8}
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
          />
          {error ? <p className="text-sm text-[#f02849]">{error}</p> : null}
          <button type="submit" disabled={busy} className={primaryBtn}>
            {busy ? 'Memproses…' : mode === 'login' ? 'Masuk' : 'Daftar'}
          </button>
        </form>
        <button
          type="button"
          className="mt-2 text-sm font-medium text-[#2d88ff]"
          onClick={() => setMode(mode === 'login' ? 'register' : 'login')}
        >
          {mode === 'login' ? 'Belum punya akun? Daftar' : 'Sudah punya akun? Masuk'}
        </button>
      </section>
    )
  }

  const sendChat = async (e: React.FormEvent) => {
    e.preventDefault()
    const text = draft.trim()
    if (!text || !active?.identityPublicKey || !privateKey || !publicKey) return
    setDraft('')
    try {
      await ensureCrypto()
      const envelope = await encryptMessage(
        privateKey,
        publicKey,
        fromB64(active.identityPublicKey),
        text,
      )
      const { message } = await api.sendMessage(token, active.id, toB64(envelope))
      persistMessage(active.id, { id: message.id, from: 'me', text, ts: message.createdAt })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengirim pesan.')
    }
  }

  const doSearch = async () => {
    if (!search.trim()) return
    try {
      const { users } = await api.searchUsers(token, search.trim())
      setResults(users.filter((u) => u.id !== user.id))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pencarian gagal.')
    }
  }

  const buildPayload = (): BackupPayload => ({
    version: 1,
    exportedAt: Date.now(),
    accountEmail: user.email,
    conversations: Object.entries(history).map(([contactId, messages]) => ({
      contactId,
      contactEmail: contacts.find((c) => c.id === contactId)?.email,
      messages: messages.map((m) => ({ id: m.id, from: m.from, text: m.text, ts: m.ts })),
    })),
  })

  const backupToDrive = async () => {
    setBusy(true)
    setError(null)
    try {
      const encrypted = await createEncryptedBackup(backupPass, buildPayload())
      await uploadBackup(encrypted)
      setNotice('Backup terenkripsi tersimpan di Google Drive kamu.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup gagal.')
    } finally {
      setBusy(false)
    }
  }

  const restoreFromDrive = async () => {
    setBusy(true)
    setError(null)
    try {
      const found = await downloadLatestBackup()
      if (!found) {
        setNotice('Tidak ada backup di Google Drive.')
        return
      }
      const restored = await restoreEncryptedBackup(backupPass, found.encryptedBytes)
      const merged = mergeBackup(buildPayload(), restored)
      const next: Record<string, LocalMessage[]> = {}
      for (const conv of merged.conversations) next[conv.contactId] = conv.messages
      setHistory(next)
      saveHistory(next)
      setNotice('Riwayat chat dipulihkan dari backup terenkripsi.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pemulihan gagal (passphrase salah?).')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-label="Akun dan kontak" className="mx-2 mb-2 space-y-3">
      <div className="rounded-3xl bg-[#242526] p-4">
        <div className="flex items-center gap-3">
          <span className="flex size-11 items-center justify-center rounded-full bg-gradient-to-br from-[#0084ff] to-[#7b2ff7] font-bold text-white">
            {user.displayName.slice(0, 2).toUpperCase()}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold text-white">{user.displayName}</p>
            <p className="truncate text-sm text-white/55">{user.email}</p>
          </div>
          <button
            type="button"
            aria-label="Keluar"
            onClick={() => void logout()}
            className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c] text-white hover:bg-[#4e4f50]"
          >
            <LogOut className="size-5" aria-hidden="true" />
          </button>
        </div>
        {publicKey ? (
          <p className="mt-3 flex items-start gap-2 text-xs leading-5 text-white/50">
            <ShieldCheck className="mt-0.5 size-4 shrink-0 text-[#31a24c]" aria-hidden="true" />
            <span>
              Sidik jari kunci kamu: <span className="font-mono text-white/75">{fingerprint(publicKey)}</span>
              <br />
              Bandingkan dengan kontakmu di luar aplikasi untuk memastikan tidak ada penyadapan kunci.
            </span>
          </p>
        ) : null}
        {!privateKey ? (
          <form onSubmit={submitAuth} className="mt-3 space-y-2">
            <p className="text-sm text-white/60">
              Kunci enkripsi di perangkat ini masih terkunci. Masukkan kata sandi untuk membuka chat.
            </p>
            <input
              className={inputCls}
              placeholder="Kata sandi"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              autoComplete="current-password"
              onFocus={() => setEmail(user.email)}
            />
            <button type="submit" disabled={busy} className={primaryBtn}>
              Buka kunci
            </button>
          </form>
        ) : null}
        {error ? <p className="mt-2 text-sm text-[#f02849]">{error}</p> : null}
        {notice ? <p className="mt-2 text-sm text-[#31a24c]">{notice}</p> : null}
      </div>

      <div className="rounded-3xl bg-[#242526] p-4">
        <h3 className="font-semibold text-white">Kontak</h3>
        <div className="mt-2 flex gap-2">
          <label className="flex h-10 flex-1 items-center gap-2 rounded-full bg-[#3a3b3c] px-3.5 text-white/60">
            <Search className="size-[18px]" aria-hidden="true" />
            <input
              className="min-w-0 flex-1 bg-transparent text-[15px] text-white outline-none placeholder:text-white/55"
              placeholder="Cari email pengguna"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void doSearch()}
            />
          </label>
          <button
            type="button"
            onClick={() => void doSearch()}
            className="rounded-full bg-[#0084ff] px-4 text-sm font-semibold text-white hover:bg-[#0073e6]"
          >
            Cari
          </button>
        </div>
        {results.map((u) => (
          <div key={u.id} className="mt-2 flex items-center gap-3 rounded-2xl px-2 py-2 hover:bg-white/[0.06]">
            <span className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c] text-sm font-bold text-white">
              {u.displayName.slice(0, 2).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-white">{u.displayName}</span>
              <span className="block truncate text-sm text-white/50">{u.email}</span>
            </span>
            <button
              type="button"
              aria-label={`Tambah ${u.displayName} sebagai kontak`}
              className="flex size-9 items-center justify-center rounded-full bg-[#0084ff] text-white"
              onClick={() =>
                void api.addContact(token, u.id).then(() => {
                  setResults([])
                  setSearch('')
                  void refreshContacts()
                })
              }
            >
              <UserPlus className="size-4" aria-hidden="true" />
            </button>
          </div>
        ))}
        {contacts.length === 0 ? (
          <p className="mt-3 text-sm text-white/50">Belum ada kontak. Cari email temanmu di atas.</p>
        ) : (
          contacts.map((c) => (
            <div key={c.id} className="mt-1 flex items-center gap-1 rounded-2xl pr-1 hover:bg-white/[0.06]">
              <button
                type="button"
                onClick={() => setActive(active?.id === c.id ? null : c)}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl px-2 py-2 text-left"
              >
                <span className="relative flex size-12 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#00a2ff] to-[#00d084] font-bold text-white">
                  {c.displayName.slice(0, 2).toUpperCase()}
                  <span className="absolute bottom-0.5 right-0.5 size-3 rounded-full border-2 border-[#242526] bg-[#31a24c]" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-white">{c.displayName}</span>
                  <span className="block truncate text-sm text-white/50">
                    {c.identityPublicKey ? 'Chat terenkripsi · ketuk untuk membuka' : 'Belum punya kunci enkripsi'}
                  </span>
                </span>
              </button>
              <button
                type="button"
                aria-label={`Video call ${c.displayName}`}
                className="flex size-10 shrink-0 items-center justify-center rounded-full text-[#2d88ff] hover:bg-white/10"
                onClick={() =>
                  router.push(`/?room=${encodeURIComponent(pairRoomId(user.id, c.id))}`)
                }
              >
                <Video className="size-5" aria-hidden="true" />
              </button>
            </div>
          ))
        )}

        {active ? (
          <div className="mt-3 border-t border-white/10 pt-3">
            <p className="text-sm font-semibold text-white">
              {active.displayName}{' '}
              <span className="font-normal text-white/45">· terenkripsi end-to-end</span>
            </p>
            <div className="scrollbar-thin mt-2 flex max-h-72 flex-col gap-2 overflow-y-auto pr-1">
              {(history[active.id] ?? []).map((m) => (
                <div key={m.id} className={cn('flex', m.from === 'me' ? 'justify-end' : 'justify-start')}>
                  <span
                    className={cn(
                      'max-w-[80%] break-words rounded-2xl px-3 py-1.5 text-sm text-white',
                      m.from === 'me' ? 'rounded-br-md bg-[#0084ff]' : 'rounded-bl-md bg-[#3a3b3c]',
                    )}
                  >
                    {m.text}
                  </span>
                </div>
              ))}
              {(history[active.id] ?? []).length === 0 ? (
                <p className="py-4 text-center text-sm text-white/40">Belum ada pesan.</p>
              ) : null}
            </div>
            <form onSubmit={sendChat} className="mt-2 flex items-center gap-2">
              <input
                className="h-10 flex-1 rounded-full bg-[#3a3b3c] px-4 text-[15px] text-white outline-none placeholder:text-white/45"
                placeholder={privateKey ? 'Ketik pesan terenkripsi…' : 'Buka kunci dulu untuk chat'}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                disabled={!privateKey || !active.identityPublicKey}
              />
              <button
                type="submit"
                aria-label="Kirim pesan"
                disabled={!draft.trim() || !privateKey}
                className="flex size-10 items-center justify-center rounded-full bg-[#0084ff] text-white disabled:opacity-40"
              >
                <Send className="size-4" aria-hidden="true" />
              </button>
            </form>
          </div>
        ) : null}
      </div>

      <div className="rounded-3xl bg-[#242526] p-4">
        <h3 className="font-semibold text-white">Backup chat terenkripsi</h3>
        <p className="mt-1 text-sm leading-5 text-white/55">
          Ala WhatsApp: riwayat dienkripsi di perangkat ini dengan passphrase kamu, lalu disimpan
          di Google Drive milikmu. VuCall tidak bisa membacanya. Passphrase hilang = backup tidak
          bisa dibuka.
        </p>
        <input
          className={cn(inputCls, 'mt-3')}
          placeholder="Passphrase backup (min. 8 karakter)"
          type="password"
          value={backupPass}
          onChange={(e) => setBackupPass(e.target.value)}
          autoComplete="off"
        />
        <div className="mt-2 grid grid-cols-2 gap-2">
          <button
            type="button"
            disabled={busy || backupPass.length < 8 || !isDriveBackupConfigured()}
            onClick={() => void backupToDrive()}
            className="flex h-11 items-center justify-center gap-2 rounded-full bg-[#0084ff] text-sm font-semibold text-white disabled:opacity-40"
          >
            <CloudUpload className="size-4" aria-hidden="true" /> Backup ke Drive
          </button>
          <button
            type="button"
            disabled={busy || backupPass.length < 8 || !isDriveBackupConfigured()}
            onClick={() => void restoreFromDrive()}
            className="flex h-11 items-center justify-center gap-2 rounded-full bg-[#3a3b3c] text-sm font-semibold text-white disabled:opacity-40"
          >
            <Download className="size-4" aria-hidden="true" /> Pulihkan
          </button>
        </div>
        {!isDriveBackupConfigured() ? (
          <p className="mt-2 text-xs text-white/40">
            Google Drive belum dikonfigurasi (NEXT_PUBLIC_GOOGLE_CLIENT_ID). Lihat docs/BACKUP.md.
          </p>
        ) : null}
      </div>
    </section>
  )
}
