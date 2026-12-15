'use client'

import * as React from 'react'
import { api, apiConfigured, type ApiUser } from './api'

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
const IDENTITY_KEY = 'vucall:identity:v1' // { userId, wrappedPrivateKey b64, publicKey b64 }

type StoredSession = { token: string; user: ApiUser }
type StoredIdentity = { userId: string; wrappedPrivateKey: string; publicKey: string }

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
  const stored = loadJson<StoredIdentity>(IDENTITY_KEY)
  if (stored && stored.userId === user.id) {
    try {
      const privateKey = await unwrapPrivateKey(password, fromB64(stored.wrappedPrivateKey))
      const publicKey = publicFromPrivate(privateKey)
      if (toB64(publicKey) !== user.identityPublicKey) {
        await api.putIdentityKey(token, toB64(publicKey))
      }
      return { privateKey, publicKey }
    } catch {
      // Wrapped key unreadable (password changed / corrupt): fall through
      // and mint a fresh identity; contacts will see a new fingerprint.
    }
  }
  const identity = generateIdentity()
  const wrapped = await wrapPrivateKey(password, identity.privateKey)
  saveJson(IDENTITY_KEY, {
    userId: user.id,
    wrappedPrivateKey: toB64(wrapped),
    publicKey: toB64(identity.publicKey),
  } satisfies StoredIdentity)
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
    const session = loadJson<StoredSession>(SESSION_KEY)
    if (!session) {
      set({ ready: true })
      return
    }
    try {
      const { user } = await api.me(session.token)
      // Identity private key stays wrapped until the password is entered
      // again; expose the public half so UI can show the fingerprint.
      const stored = loadJson<StoredIdentity>(IDENTITY_KEY)
      const { fromB64 } = await import('./crypto')
      set({
        ready: true,
        token: session.token,
        user,
        publicKey:
          stored && stored.userId === user.id ? fromB64(stored.publicKey) : null,
      })
    } catch {
      localStorage.removeItem(SESSION_KEY)
      set({ ready: true })
    }
  },

  register: async (email, password, displayName) => {
    const { token, user } = await api.register(email, password, displayName)
    const identity = await establishIdentity(token, user, password)
    const { toB64 } = await import('./crypto')
    saveJson(SESSION_KEY, { token, user } satisfies StoredSession)
    set({ token, user: { ...user, identityPublicKey: toB64(identity.publicKey) }, ...identity })
  },

  login: async (email, password) => {
    const { token, user } = await api.login(email, password)
    const identity = await establishIdentity(token, user, password)
    const { toB64 } = await import('./crypto')
    saveJson(SESSION_KEY, { token, user } satisfies StoredSession)
    set({ token, user: { ...user, identityPublicKey: toB64(identity.publicKey) }, ...identity })
  },

  unlock: async (password) => {
    const current = get().user
    if (!current) throw new Error('Sesi tidak ditemukan. Masuk kembali.')
    await get().login(current.email, password)
  },

  setUser: (user) => {
    const { token } = get()
    if (token) saveJson(SESSION_KEY, { token, user } satisfies StoredSession)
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
