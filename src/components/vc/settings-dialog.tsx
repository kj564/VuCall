'use client'

import '@/app/lazy.css'

import * as React from 'react'
import { Bell, BellOff, Camera, CloudUpload, Download, Hash, LogOut, ShieldCheck, Trash2, X } from 'lucide-react'
import { type ApiUser } from '@/lib/api'
import { apiExtras } from '@/lib/api-extras'
import {
  createEncryptedBackup,
  downloadEncryptedBackupFile,
  mergeBackup,
  readEncryptedBackupFile,
  restoreEncryptedBackup,
  type BackupPayload,
} from '@/lib/backup'
import type { ChatHistory } from '@/lib/chat'
import { fingerprint } from '@/lib/crypto'
import {
  downloadLatestBackup,
  isDriveBackupConfigured,
  uploadBackup,
} from '@/lib/drive-backup'
import {
  canInstallPwa,
  disablePushNotifications,
  enablePushNotifications,
  isIos,
  isStandalonePwa,
  prepareAvatarDataUrl,
  promptInstallPwa,
  pushState,
  type PushState,
} from '@/lib/push'
import { Avatar, IconButton } from './messenger-ui'

/**
 * Pengaturan + backup Drive adalah chunk lazy: kode backup/OAuth tidak
 * masuk initial load Chats. Dibuka hanya saat pengguna mengetuk profil.
 */
export function SettingsDialog({
  user,
  token,
  onUserChanged,
  contacts,
  history,
  publicKey,
  privateKeyReady,
  unlockBanner,
  onClose,
  onRoomCode,
  onLogout,
  onHistoryRestored,
}: {
  user: ApiUser
  token: string
  onUserChanged: (user: ApiUser) => void
  contacts: ApiUser[]
  history: ChatHistory
  publicKey: Uint8Array | null
  privateKeyReady: boolean
  unlockBanner: React.ReactNode
  onClose: () => void
  onRoomCode: () => void
  onLogout: () => void
  onHistoryRestored: (history: ChatHistory) => void
}) {
  const [passphrase, setPassphrase] = React.useState('')
  const [passphraseConfirm, setPassphraseConfirm] = React.useState('')
  const [installAvailable, setInstallAvailable] = React.useState(false)
  const backupFileInputRef = React.useRef<HTMLInputElement>(null)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [displayName, setDisplayName] = React.useState(user.displayName)
  const [profileBusy, setProfileBusy] = React.useState(false)
  const [pushStatus, setPushStatus] = React.useState<PushState | 'loading'>('loading')
  const [pushBusy, setPushBusy] = React.useState(false)
  const avatarInputRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => setDisplayName(user.displayName), [user.displayName])
  React.useEffect(() => {
    const refresh = () => setInstallAvailable(canInstallPwa())
    refresh()
    window.addEventListener('vucall:install-available', refresh)
    return () => window.removeEventListener('vucall:install-available', refresh)
  }, [])
  React.useEffect(() => {
    let alive = true
    void pushState(token)
      .then((state) => {
        if (alive) setPushStatus(state)
      })
      .catch(() => {
        if (alive) setPushStatus('unsupported')
      })
    return () => {
      alive = false
    }
  }, [token])

  const saveProfile = async (profile: { displayName?: string; avatarDataUrl?: string | null }) => {
    setProfileBusy(true)
    setError(null)
    try {
      const { user: updated } = await apiExtras.updateProfile(token, profile)
      onUserChanged(updated)
      setNotice('Profil diperbarui.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Profil gagal diperbarui.')
    } finally {
      setProfileBusy(false)
    }
  }

  const chooseAvatar = async (file: File | undefined) => {
    if (!file) return
    try {
      const avatarDataUrl = await prepareAvatarDataUrl(file)
      await saveProfile({ avatarDataUrl })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Foto profil gagal diproses.')
    }
  }

  const togglePush = async () => {
    setPushBusy(true)
    setError(null)
    try {
      const next =
        pushStatus === 'subscribed'
          ? await disablePushNotifications(token)
          : await enablePushNotifications(token)
      setPushStatus(next)
      setNotice(
        next === 'subscribed'
          ? 'Notifikasi aktif. Isi pesan tidak pernah dikirim ke push service.'
          : next === 'not-configured'
            ? 'Push belum diaktifkan server (VAPID belum dipasang).'
            : next === 'not-installed'
              ? 'Pasang VuCall ke Home Screen dulu untuk push iPhone.'
              : 'Notifikasi belum aktif.',
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Notifikasi gagal diubah.')
    } finally {
      setPushBusy(false)
    }
  }

  const testPush = async () => {
    setPushBusy(true)
    setError(null)
    try {
      await apiExtras.testPush(token)
      setNotice('Notifikasi uji dikirim.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Notifikasi uji gagal.')
    } finally {
      setPushBusy(false)
    }
  }
  const ownFingerprint = React.useMemo(() => {
    if (!publicKey) return null
    try {
      return fingerprint(publicKey)
    } catch {
      return null
    }
  }, [publicKey])

  const payload = (): BackupPayload => ({
    version: 1,
    exportedAt: Date.now(),
    accountEmail: user.email,
    conversations: Object.entries(history).map(([contactId, messages]) => ({
      contactId,
      contactEmail: contacts.find((contact) => contact.id === contactId)?.email,
      messages: messages
        .filter((message) => message.kind !== 'reaction')
        .map((message) => ({
          id: message.id,
          from: message.from,
          text: message.text,
          ts: message.ts,
        })),
    })),
  })

  const backup = async () => {
    setBusy(true)
    setError(null)
    try {
      await uploadBackup(await createEncryptedBackup(passphrase, payload()))
      setNotice('Backup terenkripsi tersimpan di Google Drive kamu.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Backup gagal.')
    } finally {
      setBusy(false)
    }
  }

  const restore = async () => {
    setBusy(true)
    setError(null)
    try {
      const found = await downloadLatestBackup()
      if (!found) {
        setNotice('Tidak ada backup di Google Drive.')
        return
      }
      const restored = await restoreEncryptedBackup(passphrase, found.encryptedBytes)
      const merged = mergeBackup(payload(), restored)
      const next: ChatHistory = {}
      for (const conversation of merged.conversations) {
        next[conversation.contactId] = conversation.messages.map((message) => ({
          ...message,
          kind: 'text' as const,
          status: 'sent' as const,
        }))
      }
      onHistoryRestored(next)
      setNotice('Riwayat chat dipulihkan dari backup terenkripsi.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pemulihan gagal.')
    } finally {
      setBusy(false)
    }
  }

  const applyRestored = (restored: BackupPayload) => {
    const merged = mergeBackup(payload(), restored)
    const next: ChatHistory = {}
    for (const conversation of merged.conversations) {
      next[conversation.contactId] = conversation.messages.map((message) => ({
        ...message,
        kind: 'text' as const,
        status: 'sent' as const,
      }))
    }
    onHistoryRestored(next)
  }

  const exportBackupFile = async () => {
    setBusy(true)
    setError(null)
    try {
      if (passphrase !== passphraseConfirm) {
        throw new Error('Konfirmasi passphrase tidak sama. Backup tidak dibuat.')
      }
      downloadEncryptedBackupFile(await createEncryptedBackup(passphrase, payload()))
      setNotice('File backup terenkripsi (.vcbk) diunduh. Simpan passphrase-nya; tanpa itu file tidak bisa dibuka.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ekspor backup gagal.')
    } finally {
      setBusy(false)
    }
  }

  const importBackupFile = async (file: File | undefined) => {
    if (!file) return
    setBusy(true)
    setError(null)
    try {
      const encrypted = await readEncryptedBackupFile(file)
      applyRestored(await restoreEncryptedBackup(passphrase, encrypted))
      setNotice('Riwayat chat dipulihkan dari file backup terenkripsi.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impor backup gagal.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-label="Profil dan pengaturan"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose()
      }}
    >
      <section className="vox-panel-in scrollbar-thin max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-[28px] bg-[#242526] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] text-white shadow-2xl sm:rounded-[28px]">
        <div className="flex items-center gap-3">
          <Avatar user={user} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-xl font-bold">{user.displayName}</h2>
            <p className="truncate text-sm text-white/55">{user.email}</p>
          </div>
          <IconButton label="Tutup pengaturan" autoFocus onClick={onClose} className="text-white">
            <X className="size-6" aria-hidden="true" />
          </IconButton>
        </div>

        {!privateKeyReady ? <div className="mt-5">{unlockBanner}</div> : null}

        <div className="vox-stagger-in mt-5 rounded-3xl bg-black/25 p-4">
          <h3 className="font-semibold">Profil</h3>
          <p className="mt-1 text-sm leading-5 text-white/55">
            Foto dikecilkan di perangkatmu (maks 256×256) sebelum diunggah.
          </p>
          <div className="mt-3 flex items-center gap-3">
            <Avatar user={user} size="lg" />
            <div className="flex flex-wrap gap-2">
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(event) => {
                  void chooseAvatar(event.target.files?.[0])
                  event.target.value = ''
                }}
              />
              <button
                type="button"
                disabled={profileBusy}
                onClick={() => avatarInputRef.current?.click()}
                className="vox-press flex h-11 items-center gap-2 rounded-full bg-[#0084ff] px-4 text-sm font-semibold disabled:opacity-40"
              >
                <Camera className="size-4" aria-hidden="true" /> {profileBusy ? 'Memproses…' : 'Ganti foto'}
              </button>
              {user.avatarUpdatedAt ? (
                <button
                  type="button"
                  disabled={profileBusy}
                  onClick={() => void saveProfile({ avatarDataUrl: null })}
                  className="vox-press flex h-11 items-center gap-2 rounded-full bg-[#3a3b3c] px-4 text-sm font-semibold disabled:opacity-40"
                >
                  <Trash2 className="size-4" aria-hidden="true" /> Hapus
                </button>
              ) : null}
            </div>
          </div>
          <form
            className="mt-3 flex gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void saveProfile({ displayName: displayName.trim() })
            }}
          >
            <input
              value={displayName}
              aria-label="Nama tampilan"
              onChange={(event) => setDisplayName(event.target.value)}
              maxLength={80}
              placeholder="Nama tampilan"
              className="h-11 min-w-0 flex-1 rounded-full bg-[#3a3b3c] px-4 text-sm text-white outline-none placeholder:text-white/45 focus:ring-2 focus:ring-[#0084ff]"
            />
            <button
              type="submit"
              disabled={profileBusy || !displayName.trim() || displayName.trim() === user.displayName}
              className="vox-press h-11 rounded-full bg-[#0084ff] px-5 text-sm font-semibold disabled:opacity-40"
            >
              Simpan
            </button>
          </form>
        </div>

        <div className="vox-stagger-in mt-3 rounded-3xl bg-black/25 p-4" style={{ animationDelay: '60ms' }}>
          <h3 className="flex items-center gap-2 font-semibold">
            {pushStatus === 'subscribed' ? (
              <Bell className="size-5 text-[#31a24c]" aria-hidden="true" />
            ) : (
              <BellOff className="size-5 text-white/55" aria-hidden="true" />
            )}
            Notifikasi
          </h3>
          <p className="mt-1 text-sm leading-5 text-white/55">
            {pushStatus === 'loading'
              ? 'Memeriksa dukungan notifikasi…'
              : pushStatus === 'subscribed'
                ? 'Aktif di perangkat ini. Push hanya berbunyi “pesan/panggilan baru”, tanpa isi chat.'
                : pushStatus === 'not-installed'
                  ? 'Di iPhone, ketuk Bagikan lalu “Tambahkan ke Layar Utama”, buka VuCall dari ikon itu, lalu aktifkan notifikasi di sini.'
                  : pushStatus === 'not-configured'
                    ? 'Server belum memasang kunci VAPID, jadi push belum bisa diaktifkan.'
                    : pushStatus === 'denied'
                      ? 'Izin notifikasi ditolak browser. Ubah di pengaturan situs/aplikasi.'
                      : pushStatus === 'unsupported'
                        ? 'Browser ini tidak mendukung Web Push.'
                        : 'Aktifkan agar pesan dan panggilan membangunkan VuCall saat aplikasi tertutup.'}
          </p>
          {isIos() && !isStandalonePwa() ? (
            <p className="mt-2 text-xs leading-5 text-white/45">
              Safari iOS hanya memberi Web Push ke web app Home Screen (iOS 16.4+).
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={pushBusy || pushStatus === 'loading' || pushStatus === 'unsupported' || pushStatus === 'denied'}
              onClick={() => void togglePush()}
              className="vox-press h-11 rounded-full bg-[#0084ff] px-5 text-sm font-semibold disabled:opacity-40"
            >
              {pushBusy ? 'Memproses…' : pushStatus === 'subscribed' ? 'Matikan notifikasi' : 'Aktifkan notifikasi'}
            </button>
            {pushStatus === 'subscribed' ? (
              <button
                type="button"
                disabled={pushBusy}
                onClick={() => void testPush()}
                className="vox-press h-11 rounded-full bg-[#3a3b3c] px-5 text-sm font-semibold disabled:opacity-40"
              >
                Kirim uji
              </button>
            ) : null}
            {installAvailable ? (
              <button
                type="button"
                onClick={() => {
                  void promptInstallPwa().then(() => setInstallAvailable(canInstallPwa()))
                }}
                className="vox-press h-11 rounded-full bg-[#3a3b3c] px-5 text-sm font-semibold"
              >
                Pasang aplikasi
              </button>
            ) : null}
          </div>
        </div>

        {notice ? <p role="status" className="vox-banner-in mt-3 text-sm text-[#31a24c]">{notice}</p> : null}
        {error ? <p role="alert" className="vox-banner-in mt-3 text-sm text-[#ff8fa3]">{error}</p> : null}

        <div className="mt-3 rounded-3xl bg-black/25 p-4">
          <p className="flex items-center gap-2 font-semibold">
            <ShieldCheck className="size-5 text-[#31a24c]" aria-hidden="true" /> Enkripsi end-to-end
          </p>
          <p className="mt-1 text-sm leading-5 text-white/55">
            Chat memakai kunci X25519 di perangkat ini. Bandingkan sidik jari dengan kontakmu di
            luar aplikasi untuk memastikan tidak ada penyadapan kunci.
          </p>
          {ownFingerprint ? (
            <>
              <p className="mt-3 break-all rounded-2xl bg-black/30 px-3 py-2 font-mono text-xs leading-5 text-white/75">
                {ownFingerprint}
              </p>
              <button
                type="button"
                onClick={() =>
                  void navigator.clipboard
                    ?.writeText(ownFingerprint)
                    .then(() => setNotice('Sidik jari disalin.'))
                    .catch(() => setError('Clipboard tidak tersedia di browser ini.'))
                }
                className="vox-press mt-2 min-h-11 rounded-full bg-[#3a3b3c] px-4 text-sm font-semibold hover:bg-[#4e4f50]"
              >
                Salin sidik jari saya
              </button>
            </>
          ) : (
            <p className="mt-2 text-sm text-white/50">
              Buka kunci enkripsi untuk melihat sidik jari kuncimu.
            </p>
          )}
        </div>

        <div className="mt-3 rounded-3xl bg-black/25 p-4">
          <h3 className="font-semibold">Backup chat terenkripsi</h3>
          <p className="mt-1 text-sm leading-5 text-white/55">
            Ala WhatsApp: riwayat dienkripsi dengan passphrase kamu lalu disimpan di Google Drive
            milikmu. VuCall tidak bisa membacanya.
          </p>
          <input
            type="password"
            aria-label="Passphrase backup"
            autoComplete="off"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            placeholder="Passphrase backup (min. 8 karakter)"
            className="mt-3 h-11 w-full rounded-full bg-[#3a3b3c] px-4 text-sm text-white outline-none placeholder:text-white/45 focus:ring-2 focus:ring-[#0084ff]"
          />
          <input
            type="password"
            autoComplete="off"
            value={passphraseConfirm}
            onChange={(event) => setPassphraseConfirm(event.target.value)}
            placeholder="Ulangi passphrase (untuk membuat backup)"
            aria-label="Konfirmasi passphrase backup"
            className="mt-2 h-11 w-full rounded-full bg-[#3a3b3c] px-4 text-sm text-white outline-none placeholder:text-white/45 focus:ring-2 focus:ring-[#0084ff]"
          />
          <div className="mt-2 grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={busy || passphrase.length < 8 || !isDriveBackupConfigured()}
              onClick={() => void backup()}
              className="flex h-11 items-center justify-center gap-2 rounded-full bg-[#0084ff] text-sm font-semibold disabled:opacity-40"
            >
              <CloudUpload className="size-4" aria-hidden="true" /> Backup
            </button>
            <button
              type="button"
              disabled={busy || passphrase.length < 8 || !isDriveBackupConfigured()}
              onClick={() => void restore()}
              className="flex h-11 items-center justify-center gap-2 rounded-full bg-[#3a3b3c] text-sm font-semibold disabled:opacity-40"
            >
              <Download className="size-4" aria-hidden="true" /> Pulihkan
            </button>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={busy || passphrase.length < 8}
              onClick={() => void exportBackupFile()}
              className="flex h-11 items-center justify-center gap-2 rounded-full bg-[#3a3b3c] text-sm font-semibold disabled:opacity-40"
            >
              <Download className="size-4" aria-hidden="true" /> Ekspor file
            </button>
            <button
              type="button"
              disabled={busy || passphrase.length < 8}
              onClick={() => backupFileInputRef.current?.click()}
              className="flex h-11 items-center justify-center gap-2 rounded-full bg-[#3a3b3c] text-sm font-semibold disabled:opacity-40"
            >
              <CloudUpload className="size-4" aria-hidden="true" /> Impor file
            </button>
            <input
              ref={backupFileInputRef}
              type="file"
              accept=".vcbk,application/octet-stream"
              className="hidden"
              aria-label="Pilih file backup terenkripsi"
              onChange={(event) => {
                void importBackupFile(event.target.files?.[0])
                event.target.value = ''
              }}
            />
          </div>
          <p className="mt-2 text-xs leading-5 text-white/40">
            File lokal selalu terenkripsi passphrase yang sama; tidak pernah plaintext.
            {!isDriveBackupConfigured()
              ? ' Google Drive belum aktif pada build ini (OAuth client ID belum dipasang), jadi tombol Drive di atas nonaktif.'
              : ''}
          </p>
        </div>

        <div className="mt-3 space-y-1">
          <button
            type="button"
            onClick={onRoomCode}
            className="flex w-full items-center gap-3 rounded-2xl px-3 py-3 text-left hover:bg-white/[0.06]"
          >
            <span className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c]">
              <Hash className="size-5" aria-hidden="true" />
            </span>
            <span>
              <span className="block font-medium">Kode ruang</span>
              <span className="block text-sm text-white/50">Gabung panggilan tanpa kontak</span>
            </span>
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="flex w-full items-center gap-3 rounded-2xl px-3 py-3 text-left text-[#ff8fa3] hover:bg-white/[0.06]"
          >
            <span className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c]">
              <LogOut className="size-5" aria-hidden="true" />
            </span>
            <span className="font-medium">Keluar</span>
          </button>
        </div>
      </section>
    </div>
  )
}

