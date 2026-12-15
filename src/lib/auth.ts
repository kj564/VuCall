'use client'

import * as React from 'react'
import { api, apiConfigured, ApiError, setUnauthorizedHandler, type ApiUser } from './api'

/**
 * Account session + E2EE identity management.
 *
 * Identity model (WhatsApp-like): each account has an X25519 identity
 * keypair. The public key is published to the backend; the private key
 * never leaves the device. At rest it is stored wrapped (Argon2id +
 * ChaCha20Poly1305, Rust/WASM core) with the account password, so a
 * stolen localStorage blob alone does not expose it. Logging in on a new
 * device creates a NEW identity there (old messages to the old key stay
 * unreadable on that device unless restored from the encrypted backup) —
 * the fingerprint in Settings lets contacts detect key changes.
 */

const SESSION_KEY = 'vucall:session:v1'
const LEGACY_IDENTITY_KEY = 'vucall:identity:v1'
// Identitas ter-scope per akun: ganti akun tidak menimpa kunci terbungkus
// akun sebelumnya, jadi kembali ke akun lama tetap bisa membuka riwayatnya.
const identityKey = (userId: string) => `vucall:identity:v2:${userId}`
// Kunci terbungkus yang tidak bisa dibuka kata sandi saat ini disimpan di
// sini (bukan ditimpa diam-diam) agar tetap bisa dipulihkan kelak.
const ORPHANED_IDENTITY_KEY = 'vucall:identity:orphaned:v1'

type StoredSession = { token: string; user: ApiUser; expiresAt?: number }
type StoredIdentity = { userId: string; wrappedPrivateKey: string; publicKey: string }

function loadStoredIdentity(userId: string): StoredIdentity | null {
  const scoped = loadJson<StoredIdentity>(identityKey(userId))
  if (scoped && scoped.userId === userId) return scoped
  const legacy = loadJson<StoredIdentity>(LEGACY_IDENTITY_KEY)
  if (legacy && legacy.userId === userId) {
    saveJson(identityKey(userId), legacy)
    try {
      localStorage.removeItem(LEGACY_IDENTITY_KEY)
    } catch {
      // abaikan
    }
    return legacy
  }
  return null
}

function saveStoredIdentity(identity: StoredIdentity) {
  saveJson(identityKey(identity.userId), identity)
}

function loadJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

function saveJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Private browsing / quota: session simply will not persist.
  }
}

export async function ensureCrypto(): Promise<void> {
  const { initCrypto } = await import('./crypto')
  await initCrypto({ basePath: process.env.NEXT_PUBLIC_BASE_PATH || '' })
}

async function cryptoModule() {
  await ensureCrypto()
  return import('./crypto')
}

type AuthState = {
  ready: boolean
  token: string | null
  user: ApiUser | null
  privateKey: Uint8Array | null
  publicKey: Uint8Array | null
  init: () => Promise<void>
  register: (email: string, password: string, displayName: string) => Promise<void>
  login: (email: string, password: string) => Promise<void>
  unlock: (password: string) => Promise<void>
  logout: () => Promise<void>
  setUser: (user: ApiUser) => void
}

async function establishIdentity(
  token: string,
  user: ApiUser,
  password: string,
): Promise<{ privateKey: Uint8Array; publicKey: Uint8Array }> {
  const { fromB64, generateIdentity, publicFromPrivate, toB64, unwrapPrivateKey, wrapPrivateKey } =
    await cryptoModule()
  const stored = loadStoredIdentity(user.id)
  if (stored) {
    try {
      const privateKey = await unwrapPrivateKey(password, fromB64(stored.wrappedPrivateKey))
      const publicKey = publicFromPrivate(privateKey)
      if (toB64(publicKey) !== user.identityPublicKey) {
        await api.putIdentityKey(token, toB64(publicKey))
      }
      return { privateKey, publicKey }
    } catch {
      // Kata sandi sudah terverifikasi server, jadi kunci terbungkus ini
      // dibuat kata sandi lama / rusak. Simpan sebagai orphaned (tidak
      // ditimpa hilang) lalu buat identitas baru; kontak melihat
      // fingerprint baru dan pesan lama tetap tidak terbaca di perangkat
      // ini sampai kunci lama dipulihkan.
      saveJson(ORPHANED_IDENTITY_KEY, { ...stored, orphanedAt: Date.now() })
    }
  }
  const identity = generateIdentity()
  const wrapped = await wrapPrivateKey(password, identity.privateKey)
  saveStoredIdentity({
    userId: user.id,
    wrappedPrivateKey: toB64(wrapped),
    publicKey: toB64(identity.publicKey),
  })
  await api.putIdentityKey(token, toB64(identity.publicKey))
  return identity
}

let authState: AuthState
const authListeners = new Set<() => void>()
function setAuthState(partial: Partial<AuthState>) {
  authState = { ...authState, ...partial }
  for (const listener of authListeners) listener()
}
function getAuthState(): AuthState {
  return authState
}
const set = setAuthState
const get = getAuthState

authState = {
  ready: false,
  token: null,
  user: null,
  privateKey: null,
  publicKey: null,

  init: async () => {
    if (get().ready) return
    if (!apiConfigured) {
      set({ ready: true })
      return
    }
    // Request ber-token yang dijawab 401 = sesi kedaluwarsa/dicabut:
    // bersihkan keadaan login agar UI jujur menampilkan layar masuk,
    // bukan aplikasi setengah login yang semua request-nya gagal.
    setUnauthorizedHandler(() => {
      if (!get().token) return
      localStorage.removeItem(SESSION_KEY)
      set({ token: null, user: null, privateKey: null, publicKey: null })
    })
    const session = loadJson<StoredSession>(SESSION_KEY)
    if (!session) {
      set({ ready: true })
      return
    }
    if (session.expiresAt && session.expiresAt <= Date.now()) {
      localStorage.removeItem(SESSION_KEY)
      set({ ready: true })
      return
    }
    try {
      const { user } = await api.me(session.token)
      // Identity private key stays wrapped until the password is entered
      // again; expose the public half so UI can show the fingerprint.
      const stored = loadStoredIdentity(user.id)
      const { fromB64 } = await import('./crypto')
      saveJson(SESSION_KEY, { ...session, user } satisfies StoredSession)
      set({
        ready: true,
        token: session.token,
        user,
        publicKey: stored ? fromB64(stored.publicKey) : null,
      })
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        localStorage.removeItem(SESSION_KEY)
        set({ ready: true })
        return
      }
      // Jaringan/server gagal sesaat BUKAN alasan membuang sesi: tetap
      // masuk dalam keadaan terkunci (kunci privat belum dibuka) dan
      // biarkan sinkronisasi berikutnya membuktikan sesi masih sah.
      const stored = loadStoredIdentity(session.user.id)
      const { fromB64 } = await import('./crypto').catch(() => ({ fromB64: null }))
      set({
        ready: true,
        token: session.token,
        user: session.user,
        publicKey: stored && fromB64 ? fromB64(stored.publicKey) : null,
      })
    }
  },

  register: async (email, password, displayName) => {
    const { token, sessionExpiresAt, user } = await api.register(email, password, displayName)
    // Simpan sesi DULU: bila pembuatan identitas gagal di tengah, akun
    // tetap bisa dibuka lewat unlock, bukan terkunci email_taken.
    saveJson(SESSION_KEY, { token, user, expiresAt: sessionExpiresAt } satisfies StoredSession)
    set({ token, user, privateKey: null, publicKey: null })
    const identity = await establishIdentity(token, user, password)
    const { toB64 } = await import('./crypto')
    const fullUser = { ...user, identityPublicKey: toB64(identity.publicKey) }
    saveJson(SESSION_KEY, { token, user: fullUser, expiresAt: sessionExpiresAt } satisfies StoredSession)
    set({ token, user: fullUser, ...identity })
  },

  login: async (email, password) => {
    const { token, sessionExpiresAt, user } = await api.login(email, password)
    saveJson(SESSION_KEY, { token, user, expiresAt: sessionExpiresAt } satisfies StoredSession)
    set({ token, user, privateKey: null, publicKey: null })
    const identity = await establishIdentity(token, user, password)
    const { toB64 } = await import('./crypto')
    const fullUser = { ...user, identityPublicKey: toB64(identity.publicKey) }
    saveJson(SESSION_KEY, { token, user: fullUser, expiresAt: sessionExpiresAt } satisfies StoredSession)
    set({ token, user: fullUser, ...identity })
  },

  unlock: async (password) => {
    const current = get().user
    const token = get().token
    if (!current || !token) throw new Error('Sesi tidak ditemukan. Masuk kembali.')
    const stored = loadStoredIdentity(current.id)
    if (stored) {
      // Sesi masih sah; kata sandi hanya membuka kunci lokal. Tidak perlu
      // login ulang (yang menumpuk sesi baru) dan kata sandi salah tidak
      // pernah mengganti identitas secara diam-diam.
      const { fromB64, publicFromPrivate, toB64, unwrapPrivateKey } = await cryptoModule()
      let privateKey: Uint8Array
      try {
        privateKey = await unwrapPrivateKey(password, fromB64(stored.wrappedPrivateKey))
      } catch {
        throw new Error('Kata sandi salah, atau kunci lokal perangkat ini rusak.')
      }
      const publicKey = publicFromPrivate(privateKey)
      if (toB64(publicKey) !== current.identityPublicKey) {
        await api.putIdentityKey(token, toB64(publicKey))
        set({ user: { ...current, identityPublicKey: toB64(publicKey) } })
      }
      set({ privateKey, publicKey })
      return
    }
    // Tidak ada identitas di perangkat ini (perangkat baru / penyimpanan
    // dibersihkan): login penuh membuat identitas baru untuk perangkat ini.
    await get().login(current.email, password)
  },

  setUser: (user) => {
    const { token } = get()
    if (token) {
      const session = loadJson<StoredSession>(SESSION_KEY)
      saveJson(SESSION_KEY, { token, user, expiresAt: session?.expiresAt } satisfies StoredSession)
    }
    set({ user })
  },

  logout: async () => {
    const { token } = get()
    if (token) await api.logout(token).catch(() => {})
    localStorage.removeItem(SESSION_KEY)
    set({ token: null, user: null, privateKey: null, publicKey: null })
  },
}

export function useAuthStore(): AuthState
export function useAuthStore<T>(selector: (state: AuthState) => T): T
export function useAuthStore<T>(selector?: (state: AuthState) => T): AuthState | T {
  const state = React.useSyncExternalStore(
    (listener) => {
      authListeners.add(listener)
      return () => authListeners.delete(listener)
    },
    getAuthState,
    getAuthState,
  )
  return selector ? selector(state) : state
}
useAuthStore.getState = getAuthState
