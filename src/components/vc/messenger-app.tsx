'use client'

import * as React from 'react'
import { navigate } from '@/lib/router'
type IconProps = { className?: string; 'aria-hidden'?: boolean | 'true' | 'false' }
function makeIcon(children: React.ReactNode) {
  return function Icon({ className }: IconProps) {
    return (
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        aria-hidden="true"
      >
        {children}
      </svg>
    )
  }
}
const MessageCircle = makeIcon(<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />)
const Phone = makeIcon(<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" />)
const Search = makeIcon(<><circle cx="11" cy="11" r="7" /><path d="m21 21-4.5-4.5" /></>)
const Settings = makeIcon(<><circle cx="12" cy="12" r="3.5" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1" /></>)
const SquarePen = makeIcon(<><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" /></>)
const Users = makeIcon(<><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20c.8-3.2 3.4-5 6.5-5s5.7 1.8 6.5 5M16 5.2a3.5 3.5 0 0 1 0 6.3M17.5 15.3c2 .6 3.4 2.1 4 4.7" /></>)
const Video = makeIcon(<><rect x="2" y="6" width="13" height="12" rx="2" /><path d="m15 10 7-4v12l-7-4" /></>)
const X = makeIcon(<path d="M18 6 6 18M6 6l12 12" />)
import {
  api,
  apiConfigured,
  chatRoomId,
  inboxRoomId,
  pairRoomId,
  type ApiUser,
  type CallMode,
  type CallRecord,
  type ConversationSetting,
  type ConversationSummary,
} from '@/lib/api'
import { ensureCrypto, useAuthStore } from '@/lib/auth'
import {
  encodeChatPayload,
  formatConversationTime,
  isOnline,
  localMessageFromPayload,
  parseChatPayload,
  payloadPreview,
  type ChatHistory,
  type ChatPayload,
  type LocalMessage,
} from '@/lib/chat'
import type { Signaling } from '@/lib/signaling'
import { cn } from '@/lib/utils'
const ConversationThread = React.lazy(() =>
  import('./conversation-thread').then((module) => ({
    default: module.ConversationThread,
  })),
)
const SettingsDialog = React.lazy(() =>
  import('./settings-dialog').then((module) => ({ default: module.SettingsDialog })),
)
const AuthScreen = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.AuthScreen })),
)
const CallsPanel = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.CallsPanel })),
)
const PeoplePanel = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.PeoplePanel })),
)
const RoomCodeDialog = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.RoomCodeDialog })),
)
const EmptyState = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.EmptyState })),
)
const ErrorBanner = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.ErrorBanner })),
)
const UnlockBanner = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.UnlockBanner })),
)
const MessageSearchResults = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.MessageSearchResults })),
)
const DesktopThreadPlaceholder = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.DesktopThreadPlaceholder })),
)
const IncomingCallBanner = React.lazy(() =>
  import('./messenger-panels').then((module) => ({ default: module.IncomingCallBanner })),
)
import { Avatar, IconButton } from './messenger-ui'

type Tab = 'chats' | 'calls' | 'people'
type ChatFilter = 'all' | 'unread' | 'active'

export function MessengerApp() {
  const { ready, token, user, privateKey, publicKey, init, login, register, unlock, logout, setUser } =
    useAuthStore()
  const [tab, setTab] = React.useState<Tab>('chats')
  const [filter, setFilter] = React.useState<ChatFilter>('all')
  const [query, setQuery] = React.useState('')
  const [contacts, setContacts] = React.useState<ApiUser[]>([])
  const [conversations, setConversations] = React.useState<ConversationSummary[]>([])
  const [calls, setCalls] = React.useState<CallRecord[]>([])
  const [history, setHistory] = React.useState<ChatHistory>({})
  const [previews, setPreviews] = React.useState<Record<string, string>>({})
  const [activeId, setActiveId] = React.useState<string | null>(null)
  const [typingByContact, setTypingByContact] = React.useState<Record<string, boolean>>({})
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [roomCodeOpen, setRoomCodeOpen] = React.useState(false)
  const [dismissedCalls, setDismissedCalls] = React.useState<Set<string>>(new Set())
  const [settingsByPeer, setSettingsByPeer] = React.useState<Record<string, ConversationSetting>>({})
  const [highlightMessageId, setHighlightMessageId] = React.useState<string | null>(null)
  const [messageSearchResults, setMessageSearchResults] = React.useState<
    Array<{ contact: ApiUser; message: LocalMessage; score: number }>
  >([])
  const previewCacheRef = React.useRef(new Map<string, string>())
  const contactsRef = React.useRef<ApiUser[]>([])
  const typingTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const historyHydratedRef = React.useRef(false)
  const refreshDataRef = React.useRef<() => Promise<void>>(async () => {})
  const syncThreadRef = React.useRef<
    (contact: ApiUser, forceLatest?: boolean) => Promise<void>
  >(async () => {})
  const activeIdRef = React.useRef<string | null>(null)
  const contactsRefForInbox = React.useRef<ApiUser[]>([])
  const conversationsRefForInbox = React.useRef<ConversationSummary[]>([])

  const ownerId = user?.id ?? null
  const ownerIdRef = React.useRef<string | null>(null)
  ownerIdRef.current = ownerId
  const previousOwnerRef = React.useRef<string | null>(null)
  // Cursor sinkron per thread (lihat syncThread); dibersihkan ganti akun.
  const threadSyncRef = React.useRef(
    new Map<
      string,
      {
        cursor: string | null
        olderLoaded: boolean
        olderCursor: string | null
        hasMoreOlder: boolean
      }
    >(),
  )
  const [hasMoreOlderByPeer, setHasMoreOlderByPeer] = React.useState<Record<string, boolean>>({})
  // Modul riwayat lokal + endpoint sekunder hanya dibutuhkan setelah akun
  // diketahui; memuatnya dinamis menjaga shell Chats initial tetap ringan.
  const historyModuleRef = React.useRef<typeof import('@/lib/chat-history') | null>(null)
  const loadHistoryModule = React.useCallback(async () => {
    if (!historyModuleRef.current) {
      historyModuleRef.current = await import('@/lib/chat-history')
    }
    return historyModuleRef.current
  }, [])
  const apiExtrasRef = React.useRef<typeof import('@/lib/api-extras') | null>(null)
  const loadApiExtras = React.useCallback(async () => {
    if (!apiExtrasRef.current) {
      apiExtrasRef.current = await import('@/lib/api-extras')
    }
    return apiExtrasRef.current.apiExtras
  }, [])

  React.useEffect(() => {
    void init()
    const params = new URLSearchParams(window.location.search)
    const chat = params.get('chat')
    const requestedTab = params.get('tab')
    if (chat) setActiveId(chat)
    if (requestedTab === 'calls' || requestedTab === 'people' || requestedTab === 'chats') {
      setTab(requestedTab)
    }
  }, [init])

  // Riwayat lokal hanya milik akun yang sedang masuk. Ganti akun/logout
  // membersihkan seluruh state percakapan dari layar dan memuat riwayat
  // ter-scope akun baru; riwayat akun lama tetap tersimpan ter-scope
  // untuknya, tidak ditampilkan/dicampur ke akun lain.
  React.useEffect(() => {
    const previousOwner = previousOwnerRef.current
    previousOwnerRef.current = ownerId
    if (previousOwner && previousOwner !== ownerId) {
      setHistory({})
      setPreviews({})
      setConversations([])
      setContacts([])
      setCalls([])
      setSettingsByPeer({})
      setActiveId(null)
      previewCacheRef.current.clear()
      threadSyncRef.current.clear()
      setHasMoreOlderByPeer({})
      historyHydratedRef.current = false
    }
    if (!ownerId) return
    let cancelled = false
    void (async () => {
      const historyModule = await loadHistoryModule()
      if (cancelled || ownerIdRef.current !== ownerId) return
      const localHistory = historyModule.loadChatHistory(ownerId)
      setHistory(localHistory)
      try {
        const { loadHistoryFromIndexedDb, saveHistoryToIndexedDb } =
          await import('@/lib/history-db')
        const indexedHistory = await loadHistoryFromIndexedDb(ownerId)
        if (cancelled || ownerIdRef.current !== ownerId) return
        const merged = historyModule.mergeChatHistory(indexedHistory, localHistory)
        historyHydratedRef.current = true
        setHistory((previous) => historyModule.mergeChatHistory(merged, previous))
        historyModule.saveChatHistory(ownerId, merged)
        await saveHistoryToIndexedDb(ownerId, merged)
      } catch {
        if (!cancelled && ownerIdRef.current === ownerId) historyHydratedRef.current = true
      }
    })()
    return () => {
      cancelled = true
    }
  }, [loadHistoryModule, ownerId])

  const saveHistory = React.useCallback(
    (next: ChatHistory) => {
      const owner = ownerIdRef.current
      if (!owner) return
      void loadHistoryModule()
        .then(({ saveChatHistory }) => saveChatHistory(owner, next))
        .catch(() => {})
      if (!historyHydratedRef.current) return
      void import('@/lib/history-db')
        .then(({ saveHistoryToIndexedDb }) => saveHistoryToIndexedDb(owner, next))
        .catch(() => {})
    },
    [loadHistoryModule],
  )

  const persistHistory = React.useCallback(
    (next: ChatHistory) => {
      setHistory(next)
      saveHistory(next)
    },
    [saveHistory],
  )

  const addLocalMessage = React.useCallback(
    async (contactId: string, message: LocalMessage) => {
      const { upsertLocalMessage } = await loadHistoryModule()
      setHistory((previous) => {
        const next = upsertLocalMessage(previous, contactId, message)
        saveHistory(next)
        return next
      })
    },
    [loadHistoryModule, saveHistory],
  )

  const decryptEnvelope = React.useCallback(
    async (contact: ApiUser, envelope: string) => {
      if (!privateKey || !publicKey || !contact.identityPublicKey) return null
      await ensureCrypto()
      const { decryptMessage, fromB64 } = await import('@/lib/crypto')
      const raw = await decryptMessage(
        privateKey,
        publicKey,
        fromB64(contact.identityPublicKey),
        fromB64(envelope),
      )
      return parseChatPayload(raw)
    },
    [privateKey, publicKey],
  )

  const refreshData = React.useCallback(async () => {
    if (!token || !user) return
    setLoading(true)
    try {
      const [apiExtras, historyModule] = await Promise.all([
        loadApiExtras(),
        loadHistoryModule(),
      ])
      const [contactsResult, conversationsResult, callsResult, settingsResult] =
        await Promise.allSettled([
          apiExtras.listContacts(token),
          api.listConversations(token),
          apiExtras.listCalls(token),
          apiExtras.listConversationSettings(token),
        ])

      const nextContacts =
        contactsResult.status === 'fulfilled' ? contactsResult.value.contacts : contactsRef.current
      if (contactsResult.status === 'fulfilled') {
        contactsRef.current = nextContacts
        setContacts(nextContacts)
      }
      if (callsResult.status === 'fulfilled') setCalls(callsResult.value.calls)
      if (settingsResult.status === 'fulfilled') {
        setSettingsByPeer(
          Object.fromEntries(
            settingsResult.value.settings.map((setting) => [setting.peerId, setting]),
          ),
        )
      }

      let nextConversations: ConversationSummary[]
      if (conversationsResult.status === 'fulfilled') {
        nextConversations = conversationsResult.value.conversations
      } else {
        // Compatibility while the new backend is rolling out: contacts plus
        // locally decrypted history still form a real conversation list.
        const local = historyModule.loadChatHistory(user.id)
        const known = new Map(nextContacts.map((contact) => [contact.id, contact]))
        for (const contactId of Object.keys(local)) {
          if (!known.has(contactId)) {
            try {
              const { user: peer } = await apiExtras.getUser(token, contactId)
              known.set(contactId, peer)
            } catch {
              // Ignore stale local conversations whose account is gone.
            }
          }
        }
        nextConversations = Array.from(known.values()).map((contact) => {
          const messages = local[contact.id] ?? []
          const latest = messages.at(-1)
          return {
            user: contact,
            latestMessage: null,
            unreadCount: 0,
            lastMessageAt: latest?.ts ?? null,
          }
        })
      }
      nextConversations.sort(
        (a, b) =>
          (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0) ||
          a.user.displayName.localeCompare(b.user.displayName),
      )
      setConversations(nextConversations)
      setError(null)
      // Inbox tersinkron = perangkat penerima menerima pesan masuk itu
      // (delivered), walau thread belum dibuka (tetap unread sampai read).
      const undeliveredPeers = nextConversations
        .filter(
          (conversation) =>
            conversation.latestMessage &&
            conversation.latestMessage.recipientId === user.id &&
            !conversation.latestMessage.deliveredAt,
        )
        .map((conversation) => conversation.user.id)
      if (undeliveredPeers.length) {
        void api.markDelivered(token, undeliveredPeers).catch(() => {})
      }

      const nextPreviews: Record<string, string> = {}
      await Promise.all(
        nextConversations.map(async (conversation) => {
          const latest = conversation.latestMessage
          if (!latest) {
            const localLatest = historyModule.loadChatHistory(user.id)[conversation.user.id]?.at(-1)
            nextPreviews[conversation.user.id] = localLatest
              ? `${localLatest.from === 'me' ? 'Kamu: ' : ''}${localLatest.text}`
              : 'Mulai percakapan terenkripsi'
            return
          }
          const cached = previewCacheRef.current.get(latest.id)
          if (cached) {
            nextPreviews[conversation.user.id] = cached
            return
          }
          try {
            const payload = await decryptEnvelope(conversation.user, latest.envelope)
            const preview = payload
              ? `${latest.senderId === user.id ? 'Kamu: ' : ''}${payloadPreview(payload)}`
              : 'Pesan terenkripsi'
            previewCacheRef.current.set(latest.id, preview)
            nextPreviews[conversation.user.id] = preview
          } catch {
            nextPreviews[conversation.user.id] = 'Pesan terenkripsi'
          }
        }),
      )
      setPreviews((previous) => ({ ...previous, ...nextPreviews }))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Data VuCall gagal dimuat.')
    } finally {
      setLoading(false)
    }
  }, [decryptEnvelope, loadApiExtras, loadHistoryModule, token, user])

  React.useEffect(() => {
    if (!token || !user) return
    void refreshData()
    const timer = setInterval(() => void refreshData(), 30_000)
    return () => clearInterval(timer)
    // refreshData intentionally re-created when identity unlocks; interval is
    // reset then so previews can decrypt as soon as the key is available.
  }, [refreshData, token, user])

  React.useEffect(() => {
    if (!token || !user) return
    const beat = () =>
      void loadApiExtras()
        .then((apiExtras) => apiExtras.presence(token))
        .catch(() => {})
    beat()
    const timer = setInterval(beat, 30_000)
    return () => clearInterval(timer)
  }, [loadApiExtras, token, user])

  const activeContact = React.useMemo(() => {
    if (!activeId) return null
    return (
      conversations.find((conversation) => conversation.user.id === activeId)?.user ??
      contacts.find((contact) => contact.id === activeId) ??
      null
    )
  }, [activeId, contacts, conversations])

  // Sinkron thread berbasis cursor: pertama kali halaman TERBARU +
  // halaman lebih lama (terbatas 5 halaman/1000 pesan agar thread raksasa
  // tidak mengunduh semuanya sekaligus; sisanya terjangkau cursor before
  // untuk fitur muat-lebih-lama UI), berikutnya inkremental after=cursor
  // mengikuti hasMoreNewer sampai habis sehingga pesan melewati satu
  // halaman tidak hilang. forceLatest (event delivered/read) memuat ulang
  // halaman terbaru agar tanda terima pesan sendiri ikut segar.
  const mergeStoredMessages = React.useCallback(
    async (
      contact: ApiUser,
      storedMessages: import('@/lib/api').StoredMessage[],
      ackRead: boolean,
    ): Promise<number> => {
      if (!token || !user) return 0
      const owner = user.id
      const unreadIds: string[] = []
      const decrypted: LocalMessage[] = []
      for (const stored of storedMessages) {
        try {
          const payload = await decryptEnvelope(contact, stored.envelope)
          if (!payload) continue
          const local = localMessageFromPayload(
            stored.id,
            stored.senderId === user.id ? 'me' : 'peer',
            payload,
            stored.createdAt,
            stored.deliveredAt,
            stored.readAt ?? null,
          )
          if (stored.clientMessageId) local.clientMessageId = stored.clientMessageId
          decrypted.push(local)
          const unread =
            stored.recipientId === user.id &&
            (stored.readAt === undefined ? !stored.deliveredAt : !stored.readAt)
          if (unread) unreadIds.push(stored.id)
        } catch {
          // Old identity key: keep the ciphertext inaccessible on this device.
        }
      }
      if (ownerIdRef.current !== owner) return 0
      const { upsertLocalMessage } = await loadHistoryModule()
      if (ownerIdRef.current !== owner) return 0
      setHistory((previous) => {
        let next = previous
        for (const message of decrypted) {
          next = upsertLocalMessage(next, contact.id, message)
        }
        saveHistory(next)
        return next
      })
      if (ackRead && unreadIds.length) {
        await api.ackMessages(token, unreadIds, 'read').catch(() => {})
        void refreshData()
      }
      return decrypted.length
    },
    [decryptEnvelope, loadHistoryModule, refreshData, saveHistory, token, user],
  )

  const syncThread = React.useCallback(
    async (contact: ApiUser, forceLatest = false) => {
      if (!token || !user || !privateKey || !publicKey || !contact.identityPublicKey) return
      const owner = user.id
      const state = threadSyncRef.current.get(contact.id)
      const storedMessages: import('@/lib/api').StoredMessage[] = []
      if (!state || forceLatest || !state.cursor) {
        let page = await api.listMessages(token, contact.id, { limit: 200 })
        storedMessages.push(...page.messages)
        let olderLoaded = state?.olderLoaded ?? false
        let olderCursor = page.page?.olderCursor ?? null
        let hasMoreOlder = page.page?.hasMoreOlder ?? false
        for (let i = 0; !olderLoaded && hasMoreOlder && olderCursor && i < 4; i++) {
          page = await api.listMessages(token, contact.id, {
            limit: 200,
            before: olderCursor,
          })
          storedMessages.unshift(...page.messages)
          olderCursor = page.page?.olderCursor ?? null
          hasMoreOlder = page.page?.hasMoreOlder ?? false
        }
        if (!olderLoaded) olderLoaded = true
        // Cursor harus menunjuk pesan TERBARU halaman pertama, bukan
        // halaman lama terakhir yang dimuat di loop di atas.
        const latest = storedMessages.at(-1)
        threadSyncRef.current.set(contact.id, {
          cursor: latest ? `${latest.createdAt}:${latest.id}` : (state?.cursor ?? null),
          olderLoaded,
          olderCursor,
          hasMoreOlder,
        })
        setHasMoreOlderByPeer((previous) => ({ ...previous, [contact.id]: hasMoreOlder }))
      } else {
        let cursor: string | null = state.cursor
        for (let i = 0; cursor && i < 10; i++) {
          const page = await api.listMessages(token, contact.id, {
            limit: 200,
            after: cursor,
          })
          storedMessages.push(...page.messages)
          cursor = page.page?.newerCursor ?? cursor
          if (!page.page?.hasMoreNewer) break
        }
        threadSyncRef.current.set(contact.id, { ...state, cursor })
      }
      await mergeStoredMessages(contact, storedMessages, true)
    },
    [mergeStoredMessages, privateKey, publicKey, token, user],
  )

  const loadOlderMessages = React.useCallback(
    async (contact: ApiUser): Promise<number> => {
      if (!token || !user || !privateKey || !publicKey || !contact.identityPublicKey) return 0
      const state = threadSyncRef.current.get(contact.id)
      if (!state?.hasMoreOlder || !state.olderCursor) return 0
      const page = await api.listMessages(token, contact.id, {
        limit: 200,
        before: state.olderCursor,
      })
      const olderCursor = page.page?.olderCursor ?? null
      const hasMoreOlder = page.page?.hasMoreOlder ?? false
      threadSyncRef.current.set(contact.id, { ...state, olderCursor, hasMoreOlder })
      setHasMoreOlderByPeer((previous) => ({ ...previous, [contact.id]: hasMoreOlder }))
      // Pesan lama yang baru dimuat tidak otomatis "dibaca" hanya karena
      // pengguna menggulir; ack read tetap dari sinkron thread aktif.
      return mergeStoredMessages(contact, page.messages, false)
    },
    [mergeStoredMessages, privateKey, publicKey, token, user],
  )

  const activeContactRef = React.useRef<ApiUser | null>(null)
  activeContactRef.current = activeContact
  React.useEffect(() => {
    if (!activeId) return
    const run = () => {
      const contact = activeContactRef.current
      if (contact) void syncThread(contact)
    }
    run()
    const timer = setInterval(run, 15_000)
    return () => clearInterval(timer)
  }, [activeId, syncThread])

  // Typing presence uses its own authenticated pair room, separate from the
  // call room, so opening a thread never looks like joining a call.
  const typingSignalingRef = React.useRef<Signaling | null>(null)
  React.useEffect(() => {
    if (!activeId || !token || !user) return
    const peerId = activeId
    let signaling: Signaling | null = null
    let cancelled = false
    void import('@/lib/signaling').then(({ Signaling }) => {
      if (cancelled) return
      signaling = new Signaling({
      onSignal: (message) => {
        if (message.type !== 'typing') return
        const data = message.data as boolean | { typing?: unknown; isTyping?: unknown }
        const isTyping =
          data === true ||
          (typeof data === 'object' && data !== null && (data.typing === true || data.isTyping === true))
        setTypingByContact((previous) => ({
          ...previous,
          [peerId]: isTyping,
        }))
        if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current)
        if (isTyping) {
          typingTimeoutRef.current = setTimeout(() => {
            setTypingByContact((previous) => ({ ...previous, [peerId]: false }))
          }, 2500)
        }
      },
    })
      typingSignalingRef.current = signaling
      void signaling.joinRoom(chatRoomId(user.id, peerId))
    })
    return () => {
      cancelled = true
      signaling?.leaveRoom()
      signaling?.disconnect()
      if (typingSignalingRef.current === signaling) typingSignalingRef.current = null
      setTypingByContact((previous) => ({ ...previous, [peerId]: false }))
    }
  }, [activeId, token, user])

  const sendTyping = React.useCallback((typing: boolean) => {
    typingSignalingRef.current?.sendSignal('typing', { typing })
  }, [])

  const displayNameFor = React.useCallback(
    (contact: ApiUser) => settingsByPeer[contact.id]?.nickname || contact.displayName,
    [settingsByPeer],
  )

  // Realtime inbox (P2): event metadata dari Durable Object menggantikan
  // polling cepat. Polling 30 dtk/15 dtk di atas hanya fallback bila socket
  // putus. Event tidak membawa plaintext; pesan diambil via API E2EE.
  refreshDataRef.current = refreshData
  syncThreadRef.current = syncThread
  activeIdRef.current = activeId
  contactsRefForInbox.current = contacts
  conversationsRefForInbox.current = conversations
  React.useEffect(() => {
    if (!token || !user) return
    let signaling: Signaling | null = null
    let cancelled = false
    void import('@/lib/signaling').then(({ Signaling }) => {
      if (cancelled) return
      signaling = new Signaling({
      onInboxEvent: (event) => {
        void refreshDataRef.current()
        if (
          (event.event === 'message' ||
            event.event === 'delivered' ||
            event.event === 'read') &&
          event.peerId &&
          event.peerId === activeIdRef.current
        ) {
          const contact =
            conversationsRefForInbox.current.find((item) => item.user.id === event.peerId)?.user ??
            contactsRefForInbox.current.find((item) => item.id === event.peerId)
          if (contact) {
            void syncThreadRef.current(contact, event.event !== 'message')
          }
        }
      },
      })
      void signaling.joinRoom(inboxRoomId(user.id))
    })
    return () => {
      cancelled = true
      signaling?.leaveRoom()
      signaling?.disconnect()
    }
  }, [token, user])

  // Pencarian pesan lokal di riwayat terdekripsi (IndexedDB/state), skor
  // dari inti Rust/WASM yang diimpor dinamis agar tidak masuk initial.
  React.useEffect(() => {
    const needle = query.trim()
    if (needle.length < 2) {
      setMessageSearchResults([])
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      void import('@/lib/rust-core')
        .then(({ rustSearchScore }) => {
          if (!alive) return
          const known = new Map<string, ApiUser>()
          for (const contact of contacts) known.set(contact.id, contact)
          for (const conversation of conversations) known.set(conversation.user.id, conversation.user)
          const results: Array<{ contact: ApiUser; message: LocalMessage; score: number }> = []
          for (const [contactId, messages] of Object.entries(history)) {
            const contact = known.get(contactId)
            if (!contact) continue
            for (const message of messages) {
              if (message.kind === 'reaction') continue
              const ageDays = Math.max(0, (Date.now() - message.ts) / 86_400_000)
              const score = rustSearchScore(message.text, needle, ageDays)
              if (score > 0) results.push({ contact, message, score })
            }
          }
          results.sort((a, b) => b.score - a.score || b.message.ts - a.message.ts)
          setMessageSearchResults(results.slice(0, 20))
        })
        .catch(() => {
          if (alive) setMessageSearchResults([])
        })
    }, 180)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [contacts, conversations, history, query])

  const openConversation = React.useCallback((contact: ApiUser, highlightId?: string) => {
    setActiveId(contact.id)
    setHighlightMessageId(highlightId ?? null)
    setTab('chats')
    const url = new URL(window.location.href)
    url.searchParams.set('chat', contact.id)
    url.searchParams.delete('tab')
    window.history.replaceState(null, '', url)
  }, [])

  const closeConversation = React.useCallback(() => {
    setActiveId(null)
    setHighlightMessageId(null)
    const url = new URL(window.location.href)
    url.searchParams.delete('chat')
    window.history.replaceState(null, '', url)
  }, [])

  const startCall = React.useCallback(
    async (contact: ApiUser, mode: CallMode) => {
      if (!token || !user) return
      let callId = ''
      try {
        const apiExtras = await loadApiExtras()
        const { call } = await apiExtras.createCall(token, contact.id, mode)
        callId = call.id
      } catch {
        // Calling must not be blocked by history logging.
      }
      const params = new URLSearchParams({
        room: pairRoomId(user.id, contact.id),
        peer: contact.id,
        name: displayNameFor(contact),
        mode,
        direction: 'outgoing',
      })
      if (callId) params.set('callId', callId)
      navigate(`/?${params.toString()}`)
    },
    [displayNameFor, loadApiExtras, token, user],
  )

  const sendPayload = React.useCallback(
    async (contact: ApiUser, payload: ChatPayload, retryMessage?: LocalMessage) => {
      if (!token || !user || !privateKey || !publicKey || !contact.identityPublicKey) {
        throw new Error('Chat terenkripsi belum siap. Buka kunci dan pastikan kontak punya kunci.')
      }
      const tempId = retryMessage?.id ?? `temp-${crypto.randomUUID()}`
      const clientKey = retryMessage?.clientKey || tempId
      // Kunci idempotency stabil: retry pesan antrean yang sama memakai
      // kunci yang sama persis, jadi server mendeduplikasi bila kiriman
      // pertama sebenarnya sampai tetapi responsnya hilang.
      const clientMessageId = retryMessage?.clientMessageId || tempId
      const attempts = retryMessage?.retryAttempts ?? 0
      const optimistic = localMessageFromPayload(
        tempId,
        'me',
        payload,
        retryMessage?.ts ?? Date.now(),
      )
      optimistic.clientKey = clientKey
      optimistic.clientMessageId = clientMessageId
      optimistic.status = 'sending'
      optimistic.retryPayload = payload
      optimistic.retryAttempts = attempts
      const historyModule = await loadHistoryModule()
      await addLocalMessage(contact.id, optimistic)
      try {
        await ensureCrypto()
        const { encryptMessage, fromB64, toB64 } = await import('@/lib/crypto')
        const envelope = await encryptMessage(
          privateKey,
          publicKey,
          fromB64(contact.identityPublicKey),
          encodeChatPayload(payload),
        )
        const result = await api.sendMessage(token, contact.id, toB64(envelope), clientMessageId)
        const stored = result.message ?? {
          id: result.id,
          senderId: user.id,
          recipientId: contact.id,
          envelope: toB64(envelope),
          createdAt: result.createdAt,
          deliveredAt: null,
          readAt: null,
          clientMessageId,
        }
        const sent = localMessageFromPayload(
          stored.id,
          'me',
          payload,
          stored.createdAt,
          stored.deliveredAt,
          stored.readAt ?? null,
        )
        sent.clientKey = clientKey
        sent.clientMessageId = clientMessageId
        setHistory((previous) => {
          const withoutTemp = historyModule.removeLocalMessage(previous, contact.id, tempId)
          const next = historyModule.upsertLocalMessage(withoutTemp, contact.id, sent)
          saveHistory(next)
          return next
        })
        setPreviews((previous) => ({
          ...previous,
          [contact.id]: `Kamu: ${payloadPreview(payload)}`,
        }))
        void refreshData()
      } catch (err) {
        // Antrean keluar: bubble gagal dipertahankan untuk retry manual/online,
        // bukan dihapus. Payload plaintext hanya tersimpan lokal perangkat.
        const failed = { ...optimistic, status: 'failed' as const, retryAttempts: attempts + 1 }
        setHistory((previous) => {
          const next = historyModule.upsertLocalMessage(previous, contact.id, failed)
          saveHistory(next)
          return next
        })
        throw err
      }
    },
    [addLocalMessage, loadHistoryModule, privateKey, publicKey, refreshData, saveHistory, token, user],
  )

  const retryMessage = React.useCallback(
    async (contact: ApiUser, message: LocalMessage) => {
      const payload =
        message.retryPayload ??
        (message.kind === 'like'
          ? { v: 1 as const, type: 'like' as const, emoji: message.emoji }
          : { v: 1 as const, type: 'text' as const, text: message.text })
      const { rustQueueDecision, rustMessageRetryDelayMs } = await import('@/lib/rust-core')
      const decision = rustQueueDecision(
        message.retryAttempts ?? 0,
        message.status === 'sent',
        navigator.onLine,
      )
      if (decision === 'duplicate') return
      if (decision === 'drop') throw new Error('Pesan gagal terlalu sering. Salin teksnya lalu kirim ulang.')
      if (decision === 'wait') {
        const delay = rustMessageRetryDelayMs(message.retryAttempts ?? 0)
        await new Promise((resolve) => setTimeout(resolve, Math.min(delay, 1500)))
        if (!navigator.onLine) throw new Error('Masih offline. Pesan tetap di antrean.')
      }
      await sendPayload(contact, payload, message)
    },
    [sendPayload],
  )

  // Saat koneksi kembali, coba kirim antrean gagal sekali.
  const historyRefForRetry = React.useRef<ChatHistory>({})
  historyRefForRetry.current = history
  const contactsRefForRetry = React.useRef<ApiUser[]>([])
  contactsRefForRetry.current = contacts
  const conversationsRefForRetry = React.useRef<ConversationSummary[]>([])
  conversationsRefForRetry.current = conversations
  React.useEffect(() => {
    const onOnline = () => {
      const known = new Map<string, ApiUser>()
      for (const contact of contactsRefForRetry.current) known.set(contact.id, contact)
      for (const conversation of conversationsRefForRetry.current) {
        known.set(conversation.user.id, conversation.user)
      }
      for (const [contactId, messages] of Object.entries(historyRefForRetry.current)) {
        const contact = known.get(contactId)
        if (!contact) continue
        for (const message of messages) {
          if (message.from === 'me' && message.status === 'failed' && message.retryPayload) {
            void retryMessage(contact, message).catch(() => {})
          }
        }
      }
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [retryMessage])

  const updateConversationSetting = React.useCallback(
    async (
      contact: ApiUser,
      setting: { nickname: string | null; theme: string; quickEmoji: string },
    ) => {
      if (!token) throw new Error('Sesi tidak ditemukan.')
      const apiExtras = await loadApiExtras()
      const { setting: saved } = await apiExtras.putConversationSetting(
        token,
        contact.id,
        setting,
      )
      setSettingsByPeer((previous) => ({ ...previous, [contact.id]: saved }))
      return saved
    },
    [loadApiExtras, token],
  )

  if (!ready) {
    return (
      <main className="flex h-[100dvh] items-center justify-center bg-black">
        <span className="size-7 animate-spin rounded-full border-2 border-white/25 border-t-[#0084ff]" />
      </main>
    )
  }

  if (!apiConfigured || !user || !token) {
    return (
      <>
        <React.Suspense
          fallback={
            <main className="flex h-[100dvh] items-center justify-center bg-black">
              <span className="size-7 animate-spin rounded-full border-2 border-white/25 border-t-[#0084ff]" />
            </main>
          }
        >
          <AuthScreen
            configured={apiConfigured}
            onLogin={login}
            onRegister={register}
            onRoomCode={() => setRoomCodeOpen(true)}
          />
        </React.Suspense>
        {roomCodeOpen ? (
          <React.Suspense fallback={null}>
            <RoomCodeDialog
              onClose={() => setRoomCodeOpen(false)}
              onOpen={(room) => navigate(`/?room=${encodeURIComponent(room)}`)}
            />
          </React.Suspense>
        ) : null}
      </>
    )
  }

  const totalUnread = conversations.reduce((sum, item) => sum + item.unreadCount, 0)
  const visibleConversations = conversations.filter((conversation) => {
    if (filter === 'unread' && conversation.unreadCount === 0) return false
    if (filter === 'active' && !isOnline(conversation.user.lastSeenAt)) return false
    const needle = query.trim().toLowerCase()
    if (!needle) return true
    return (
      displayNameFor(conversation.user).toLowerCase().includes(needle) ||
      conversation.user.displayName.toLowerCase().includes(needle) ||
      conversation.user.email.toLowerCase().includes(needle) ||
      (previews[conversation.user.id] ?? '').toLowerCase().includes(needle) ||
      (history[conversation.user.id] ?? []).some((message) =>
        message.text.toLowerCase().includes(needle),
      )
    )
  })
  const activeContacts = contacts.filter((contact) => isOnline(contact.lastSeenAt))
  const incomingCall = calls.find(
    (call) =>
      call.direction === 'incoming' &&
      call.status === 'ringing' &&
      Date.now() - call.createdAt < 90_000 &&
      !dismissedCalls.has(call.id),
  )

  return (
    <main className="h-[100dvh] overflow-hidden bg-black text-[#e4e6eb]">
      <div className="mx-auto grid h-full w-full max-w-[1600px] grid-cols-[minmax(0,1fr)] md:grid-cols-[72px_380px_minmax(0,1fr)]">
        <nav
          aria-label="Navigasi utama"
          className="hidden flex-col items-center gap-2 border-r border-white/[0.08] bg-black px-2 py-4 md:flex"
        >
          <button
            type="button"
            aria-label="Profil dan pengaturan"
            onClick={() => setSettingsOpen(true)}
            className="mb-3 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
          >
            <Avatar user={user} size="sm" />
          </button>
          <RailButton active={tab === 'chats'} label="Chats" badge={totalUnread} onClick={() => setTab('chats')}>
            <MessageCircle className="size-6" aria-hidden="true" />
          </RailButton>
          <RailButton active={tab === 'calls'} label="Calls" onClick={() => setTab('calls')}>
            <Phone className="size-6" aria-hidden="true" />
          </RailButton>
          <RailButton active={tab === 'people'} label="People" onClick={() => setTab('people')}>
            <Users className="size-6" aria-hidden="true" />
          </RailButton>
          <div className="mt-auto">
            <RailButton active={settingsOpen} label="Pengaturan" onClick={() => setSettingsOpen(true)}>
              <Settings className="size-6" aria-hidden="true" />
            </RailButton>
          </div>
        </nav>

        <section
          aria-label="Panel VuCall"
          className={cn(
            'min-h-0 flex-col border-white/[0.08] bg-black md:flex md:border-r',
            activeContact ? 'hidden md:flex' : 'flex',
          )}
        >
          {tab === 'chats' ? (
            <>
              <header className="shrink-0 px-4 pb-2 pt-4">
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    aria-label="Profil dan pengaturan"
                    onClick={() => setSettingsOpen(true)}
                    className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] md:hidden"
                  >
                    <Avatar user={user} size="sm" />
                  </button>
                  <h1 className="flex-1 text-[28px] font-bold leading-8 tracking-[-0.02em] text-white">
                    Chats
                  </h1>
                  <button
                    type="button"
                    aria-label="Pesan baru"
                    title="Pesan baru"
                    onClick={() => setTab('people')}
                    className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c] text-white transition hover:bg-[#4e4f50]"
                  >
                    <SquarePen className="size-5" aria-hidden="true" />
                  </button>
                </div>
                <label className="mt-4 flex h-10 items-center gap-2 rounded-full bg-[#3a3b3c] px-3.5 text-white/60 focus-within:ring-2 focus-within:ring-[#0084ff]/70">
                  <Search className="size-[18px] shrink-0" aria-hidden="true" />
                  <span className="sr-only">Cari VuCall</span>
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Cari VuCall"
                    className="min-w-0 flex-1 bg-transparent text-[15px] text-white outline-none placeholder:text-white/55"
                  />
                  {query ? (
                    <button type="button" aria-label="Bersihkan pencarian" onClick={() => setQuery('')} className="-m-1 flex size-10 shrink-0 items-center justify-center rounded-full">
                      <X className="size-4" aria-hidden="true" />
                    </button>
                  ) : null}
                </label>
                <div className="mt-3 flex gap-2" aria-label="Filter chat">
                  {(
                    [
                      ['all', 'Semua'],
                      ['unread', 'Belum dibaca'],
                      ['active', 'Aktif'],
                    ] as Array<[ChatFilter, string]>
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={filter === value}
                      onClick={() => setFilter(value)}
                      className={cn(
                        'vox-press min-h-10 rounded-full px-4 py-2 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]',
                        filter === value
                          ? 'bg-[#263951] text-[#2d88ff]'
                          : 'bg-[#3a3b3c] text-white/85 hover:bg-[#4e4f50]',
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </header>

              {!privateKey ? (
                <React.Suspense fallback={null}>
                  <UnlockBanner onUnlock={unlock} />
                </React.Suspense>
              ) : null}
              {error ? (
                <React.Suspense fallback={null}>
                  <ErrorBanner message={error} onClose={() => setError(null)} />
                </React.Suspense>
              ) : null}

              <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto pb-24 md:pb-3">
                {query.trim().length >= 2 && messageSearchResults.length ? (
                  <React.Suspense fallback={null}>
                    <MessageSearchResults
                      results={messageSearchResults}
                      query={query}
                      displayNameFor={displayNameFor}
                      onOpen={openConversation}
                    />
                  </React.Suspense>
                ) : null}

                {activeContacts.length ? (
                  <div className="scrollbar-thin flex gap-4 overflow-x-auto px-4 py-3" aria-label="Kontak aktif sekarang">
                    {activeContacts.map((contact, index) => (
                      <button
                        key={contact.id}
                        type="button"
                        aria-label={`${displayNameFor(contact)}, aktif sekarang`}
                        onClick={() => openConversation(contact)}
                        className="vox-stagger-in flex w-16 shrink-0 flex-col items-center gap-1.5 rounded-2xl py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
                        style={{ animationDelay: `${Math.min(index, 8) * 35}ms` }}
                      >
                        <Avatar user={contact} size="lg" />
                        <span className="w-full truncate text-center text-xs text-white/75">
                          {displayNameFor(contact).split(' ')[0]}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}

                {visibleConversations.map((conversation, index) => {
                  const contact = conversation.user
                  const unread = conversation.unreadCount > 0 && activeId !== contact.id
                  return (
                    <div
                      key={contact.id}
                      className={cn(
                        'vox-stagger-in group mx-2 flex items-center gap-1 rounded-2xl pr-1 transition hover:bg-white/[0.06]',
                        activeId === contact.id && 'bg-white/[0.08]',
                      )}
                      style={{ animationDelay: `${Math.min(index, 10) * 30}ms` }}
                    >
                      <button
                        type="button"
                        onClick={() => openConversation(contact)}
                        className="flex min-w-0 flex-1 items-center gap-3 rounded-2xl px-2.5 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
                      >
                        <Avatar user={contact} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span className={cn('truncate text-[15px] text-white', unread ? 'font-bold' : 'font-medium')}>
                              {displayNameFor(contact)}
                            </span>
                            {conversation.lastMessageAt ? (
                              <span className={cn('ml-auto shrink-0 text-xs', unread ? 'font-semibold text-[#2d88ff]' : 'text-white/45')}>
                                {formatConversationTime(conversation.lastMessageAt)}
                              </span>
                            ) : null}
                          </span>
                          <span className="mt-0.5 flex items-center gap-2">
                            <span className={cn('min-w-0 flex-1 truncate text-sm', unread ? 'font-semibold text-white' : 'text-white/55')}>
                              {typingByContact[contact.id]
                                ? 'Sedang mengetik…'
                                : previews[contact.id] || 'Mulai percakapan terenkripsi'}
                            </span>
                            {unread ? (
                              <span className="flex min-w-5 shrink-0 items-center justify-center rounded-full bg-[#0084ff] px-1.5 py-0.5 text-[11px] font-bold text-white">
                                <span className="sr-only">{conversation.unreadCount} pesan belum dibaca</span>
                                <span aria-hidden="true">{conversation.unreadCount > 99 ? '99+' : conversation.unreadCount}</span>
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                      <IconButton
                        label={`Video call ${displayNameFor(contact)}`}
                        onClick={() => void startCall(contact, 'video')}
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 max-md:opacity-100"
                      >
                        <Video className="size-6 fill-current" aria-hidden="true" />
                      </IconButton>
                    </div>
                  )
                })}

                {visibleConversations.length === 0 ? (
                  <React.Suspense fallback={null}>
                    <EmptyState
                    icon={<MessageCircle className="size-9" aria-hidden="true" />}
                    title={query ? 'Tidak ditemukan' : 'Belum ada percakapan'}
                    body={
                      query
                        ? 'Coba nama atau email lain, atau tambahkan kontak baru di People.'
                        : 'Tambahkan kontak lewat email, lalu mulai chat terenkripsi atau video call 1:1.'
                    }
                    actionLabel="Tambah kontak"
                      onAction={() => setTab('people')}
                    />
                  </React.Suspense>
                ) : null}
                {loading && conversations.length === 0 ? (
                  <p className="py-8 text-center text-sm text-white/45">Memuat percakapan…</p>
                ) : null}
              </div>
            </>
          ) : tab === 'calls' ? (
            <React.Suspense fallback={<p className="py-8 text-center text-sm text-white/45">Memuat panggilan…</p>}>
              <div key="calls" className="vox-thread-in flex min-h-0 flex-1 flex-col">
                <CallsPanel
                  calls={calls}
                  displayNameFor={displayNameFor}
                  onOpenChat={openConversation}
                  onCall={(contact, mode) => void startCall(contact, mode)}
                  onRoomCode={() => setRoomCodeOpen(true)}
                />
              </div>
            </React.Suspense>
          ) : (
            <React.Suspense fallback={<p className="py-8 text-center text-sm text-white/45">Memuat kontak…</p>}>
              <div key="people" className="vox-thread-in flex min-h-0 flex-1 flex-col">
                <PeoplePanel
                                token={token}
                  currentUser={user}
                  contacts={contacts}
                  displayNameFor={displayNameFor}
                  onContactsChanged={() => void refreshData()}
                  onOpenChat={openConversation}
                  onCall={(contact, mode) => void startCall(contact, mode)}
                />
              </div>
            </React.Suspense>
          )}

          <nav
            aria-label="Navigasi VuCall"
            className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-3 border-t border-white/[0.08] bg-black/95 px-3 pb-[env(safe-area-inset-bottom)] pt-1 backdrop-blur md:hidden"
          >
            <MobileTab active={tab === 'chats'} label="Chats" badge={totalUnread} onClick={() => setTab('chats')}>
              <MessageCircle className="size-6" aria-hidden="true" />
            </MobileTab>
            <MobileTab active={tab === 'calls'} label="Calls" onClick={() => setTab('calls')}>
              <Phone className="size-6" aria-hidden="true" />
            </MobileTab>
            <MobileTab active={tab === 'people'} label="People" onClick={() => setTab('people')}>
              <Users className="size-6" aria-hidden="true" />
            </MobileTab>
          </nav>
        </section>

        <section className={cn('min-h-0 min-w-0 flex-col bg-black', activeContact ? 'flex' : 'hidden md:flex')}>
          {activeContact ? (
            <React.Suspense
              fallback={
                <div className="flex flex-1 items-center justify-center bg-black">
                  <span className="size-7 animate-spin rounded-full border-2 border-white/25 border-t-[#0084ff]" />
                </div>
              }
            >
              <ConversationThread
                contact={activeContact}
                displayName={displayNameFor(activeContact)}
                setting={settingsByPeer[activeContact.id] ?? null}
token={token}
                highlightMessageId={highlightMessageId}
                messages={history[activeContact.id] ?? []}
                typing={Boolean(typingByContact[activeContact.id])}
                canSend={Boolean(privateKey && activeContact.identityPublicKey)}
                contactPublicKeyB64={publicKey ? activeContact.identityPublicKey : null}
                onBack={closeConversation}
                onCall={(mode) => void startCall(activeContact, mode)}
                onSend={(payload) => sendPayload(activeContact, payload)}
                onRetry={(message) => retryMessage(activeContact, message)}
                onSettingChange={(setting) => updateConversationSetting(activeContact, setting)}
                onTyping={sendTyping}
                hasMoreOlder={Boolean(hasMoreOlderByPeer[activeContact.id])}
                onLoadOlder={() => loadOlderMessages(activeContact)}
              />
            </React.Suspense>
          ) : (
            <React.Suspense fallback={<div className="hidden flex-1 bg-[#18191a] md:block" />}>
              <DesktopThreadPlaceholder user={user} onNewMessage={() => setTab('people')} />
            </React.Suspense>
          )}
        </section>
      </div>

      {incomingCall ? (
        <React.Suspense fallback={null}>
          <IncomingCallBanner
            call={incomingCall}
            displayName={displayNameFor(incomingCall.peer)}
            onDecline={() => {
              setDismissedCalls((previous) => new Set(previous).add(incomingCall.id))
              void loadApiExtras()
                .then((apiExtras) => apiExtras.updateCall(token, incomingCall.id, 'declined'))
                .catch(() => {})
            }}
            onAnswer={() => {
              const params = new URLSearchParams({
                room: pairRoomId(user.id, incomingCall.peer.id),
                peer: incomingCall.peer.id,
                name: displayNameFor(incomingCall.peer),
                mode: incomingCall.mode,
                direction: 'incoming',
                callId: incomingCall.id,
              })
              navigate(`/?${params.toString()}`)
            }}
          />
        </React.Suspense>
      ) : null}

      {settingsOpen ? (
        <React.Suspense fallback={null}>
          <SettingsDialog
          user={user}
token={token}
          onUserChanged={setUser}
          contacts={contacts}
          history={history}
          publicKey={publicKey}
            privateKeyReady={Boolean(privateKey)}
            unlockBanner={
              <React.Suspense fallback={null}>
                <UnlockBanner onUnlock={unlock} />
              </React.Suspense>
            }
          onClose={() => setSettingsOpen(false)}
          onRoomCode={() => {
            setSettingsOpen(false)
            setRoomCodeOpen(true)
          }}
          onLogout={() => void logout()}
            onHistoryRestored={(next) => persistHistory(next)}
          />
        </React.Suspense>
      ) : null}
      {roomCodeOpen ? (
        <React.Suspense fallback={null}>
          <RoomCodeDialog
            onClose={() => setRoomCodeOpen(false)}
            onOpen={(room) => {
              navigate(`/?room=${encodeURIComponent(room)}&name=${encodeURIComponent(room)}&mode=video`)
            }}
          />
        </React.Suspense>
      ) : null}
    </main>
  )
}

function RailButton({
  active,
  label,
  badge,
  onClick,
  children,
}: {
  active: boolean
  label: string
  badge?: number
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      title={label}
      onClick={onClick}
      className={cn(
        'vox-press relative flex size-12 items-center justify-center rounded-2xl transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]',
        active ? 'bg-[#263951] text-[#2d88ff]' : 'text-white/60 hover:bg-white/[0.07] hover:text-white',
      )}
    >
      {children}
      {badge ? (
        <span className="absolute right-1 top-1 flex min-w-5 items-center justify-center rounded-full bg-[#f02849] px-1 text-[10px] font-bold text-white">
          {badge > 99 ? '99+' : badge}
        </span>
      ) : null}
    </button>
  )
}

function MobileTab({
  active,
  label,
  badge,
  onClick,
  children,
}: {
  active: boolean
  label: string
  badge?: number
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'vox-press relative flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-xl py-1.5 text-[11px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]',
        active ? 'text-[#2d88ff]' : 'text-white/55',
      )}
    >
      {children}
      {label}
      {badge ? (
        <span className="absolute right-[calc(50%-22px)] top-0 flex min-w-5 items-center justify-center rounded-full bg-[#f02849] px-1 text-[10px] font-bold text-white">
          {badge > 99 ? '99+' : badge}
        </span>
      ) : null}
    </button>
  )
}

