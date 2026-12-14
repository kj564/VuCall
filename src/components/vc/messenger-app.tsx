'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'
import {
  ArrowLeft,
  Check,
  CloudUpload,
  Copy,
  Download,
  Hash,
  Lock,
  LogOut,
  MessageCircle,
  Phone,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  SquarePen,
  UserPlus,
  Users,
  Video,
  X,
} from 'lucide-react'
import {
  api,
  apiConfigured,
  chatRoomId,
  pairRoomId,
  type ApiUser,
  type CallMode,
  type CallRecord,
  type ConversationSummary,
} from '@/lib/api'
import { ensureCrypto, useAuthStore } from '@/lib/auth'
import {
  createEncryptedBackup,
  mergeBackup,
  restoreEncryptedBackup,
  type BackupPayload,
} from '@/lib/backup'
import {
  encodeChatPayload,
  formatConversationTime,
  isOnline,
  loadChatHistory,
  localMessageFromPayload,
  parseChatPayload,
  payloadPreview,
  presenceLabel,
  removeLocalMessage,
  saveChatHistory,
  upsertLocalMessage,
  type ChatHistory,
  type ChatPayload,
  type LocalMessage,
} from '@/lib/chat'
import { decryptMessage, encryptMessage, fingerprint, fromB64, toB64 } from '@/lib/crypto'
import {
  downloadLatestBackup,
  isDriveBackupConfigured,
  uploadBackup,
} from '@/lib/drive-backup'
import { Signaling } from '@/lib/signaling'
import { cn } from '@/lib/utils'
import { ConversationThread } from './conversation-thread'
import { Avatar, IconButton } from './messenger-ui'

type Tab = 'chats' | 'calls' | 'people'
type ChatFilter = 'all' | 'unread' | 'active'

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

export function MessengerApp() {
  const router = useRouter()
  const { ready, token, user, privateKey, publicKey, init, login, register, unlock, logout } =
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
  const previewCacheRef = React.useRef(new Map<string, string>())
  const contactsRef = React.useRef<ApiUser[]>([])
  const typingTimeoutRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  React.useEffect(() => {
    void init()
    setHistory(loadChatHistory())
    const params = new URLSearchParams(window.location.search)
    const chat = params.get('chat')
    const requestedTab = params.get('tab')
    if (chat) setActiveId(chat)
    if (requestedTab === 'calls' || requestedTab === 'people' || requestedTab === 'chats') {
      setTab(requestedTab)
    }
  }, [init])

  const persistHistory = React.useCallback((next: ChatHistory) => {
    setHistory(next)
    saveChatHistory(next)
  }, [])

  const addLocalMessage = React.useCallback(
    (contactId: string, message: LocalMessage) => {
      setHistory((previous) => {
        const next = upsertLocalMessage(previous, contactId, message)
        saveChatHistory(next)
        return next
      })
    },
    [],
  )

  const decryptEnvelope = React.useCallback(
    async (contact: ApiUser, envelope: string) => {
      if (!privateKey || !publicKey || !contact.identityPublicKey) return null
      await ensureCrypto()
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
      const [contactsResult, conversationsResult, callsResult] = await Promise.allSettled([
        api.listContacts(token),
        api.listConversations(token),
        api.listCalls(token),
      ])

      const nextContacts =
        contactsResult.status === 'fulfilled' ? contactsResult.value.contacts : contactsRef.current
      if (contactsResult.status === 'fulfilled') {
        contactsRef.current = nextContacts
        setContacts(nextContacts)
      }
      if (callsResult.status === 'fulfilled') setCalls(callsResult.value.calls)

      let nextConversations: ConversationSummary[]
      if (conversationsResult.status === 'fulfilled') {
        nextConversations = conversationsResult.value.conversations
      } else {
        // Compatibility while the new backend is rolling out: contacts plus
        // locally decrypted history still form a real conversation list.
        const local = loadChatHistory()
        const known = new Map(nextContacts.map((contact) => [contact.id, contact]))
        for (const contactId of Object.keys(local)) {
          if (!known.has(contactId)) {
            try {
              const { user: peer } = await api.getUser(token, contactId)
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

      const nextPreviews: Record<string, string> = {}
      await Promise.all(
        nextConversations.map(async (conversation) => {
          const latest = conversation.latestMessage
          if (!latest) {
            const localLatest = loadChatHistory()[conversation.user.id]?.at(-1)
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
  }, [decryptEnvelope, token, user])

  React.useEffect(() => {
    if (!token || !user) return
    void refreshData()
    const timer = setInterval(() => void refreshData(), 6000)
    return () => clearInterval(timer)
    // refreshData intentionally re-created when identity unlocks; interval is
    // reset then so previews can decrypt as soon as the key is available.
  }, [refreshData, token, user])

  React.useEffect(() => {
    if (!token || !user) return
    const beat = () => void api.presence(token).catch(() => {})
    beat()
    const timer = setInterval(beat, 30_000)
    return () => clearInterval(timer)
  }, [token, user])

  const activeContact = React.useMemo(() => {
    if (!activeId) return null
    return (
      conversations.find((conversation) => conversation.user.id === activeId)?.user ??
      contacts.find((contact) => contact.id === activeId) ??
      null
    )
  }, [activeId, contacts, conversations])

  const syncThread = React.useCallback(
    async (contact: ApiUser) => {
      if (!token || !user || !privateKey || !publicKey || !contact.identityPublicKey) return
      const { messages } = await api.listMessages(token, contact.id)
      const incomingIds: string[] = []
      const decrypted: LocalMessage[] = []
      for (const stored of messages) {
        try {
          const payload = await decryptEnvelope(contact, stored.envelope)
          if (!payload) continue
          decrypted.push(
            localMessageFromPayload(
              stored.id,
              stored.senderId === user.id ? 'me' : 'peer',
              payload,
              stored.createdAt,
              stored.deliveredAt,
            ),
          )
          if (stored.recipientId === user.id && !stored.deliveredAt) incomingIds.push(stored.id)
        } catch {
          // Old identity key: keep the ciphertext inaccessible on this device.
        }
      }
      // Merge into current state (never replace from a stale snapshot) so
      // overlapping syncs/sends cannot drop a just-arrived message.
      setHistory((previous) => {
        let next = previous
        for (const message of decrypted) {
          next = upsertLocalMessage(next, contact.id, message)
        }
        saveChatHistory(next)
        return next
      })
      if (incomingIds.length) {
        await api.ackMessages(token, incomingIds).catch(() => {})
        void refreshData()
      }
    },
    [decryptEnvelope, privateKey, publicKey, refreshData, token, user],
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
    const timer = setInterval(run, 3500)
    return () => clearInterval(timer)
  }, [activeId, syncThread])

  // Typing presence uses its own authenticated pair room, separate from the
  // call room, so opening a thread never looks like joining a call.
  const typingSignalingRef = React.useRef<Signaling | null>(null)
  React.useEffect(() => {
    if (!activeId || !token || !user) return
    const peerId = activeId
    const signaling = new Signaling({
      onSignal: (message) => {
        if (message.type !== 'typing') return
        const data = message.data as { typing?: unknown }
        setTypingByContact((previous) => ({
          ...previous,
          [peerId]: data.typing === true,
        }))
        if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current)
        if (data.typing === true) {
          typingTimeoutRef.current = setTimeout(() => {
            setTypingByContact((previous) => ({ ...previous, [peerId]: false }))
          }, 2500)
        }
      },
    })
    typingSignalingRef.current = signaling
    void signaling.joinRoom(chatRoomId(user.id, peerId))
    return () => {
      signaling.leaveRoom()
      signaling.disconnect()
      if (typingSignalingRef.current === signaling) typingSignalingRef.current = null
      setTypingByContact((previous) => ({ ...previous, [peerId]: false }))
    }
  }, [activeContact, token, user])

  const sendTyping = React.useCallback((typing: boolean) => {
    typingSignalingRef.current?.sendSignal('typing', { typing })
  }, [])

  const openConversation = React.useCallback((contact: ApiUser) => {
    setActiveId(contact.id)
    setTab('chats')
    const url = new URL(window.location.href)
    url.searchParams.set('chat', contact.id)
    url.searchParams.delete('tab')
    window.history.replaceState(null, '', url)
  }, [])

  const closeConversation = React.useCallback(() => {
    setActiveId(null)
    const url = new URL(window.location.href)
    url.searchParams.delete('chat')
    window.history.replaceState(null, '', url)
  }, [])

  const startCall = React.useCallback(
    async (contact: ApiUser, mode: CallMode) => {
      if (!token || !user) return
      let callId = ''
      try {
        const { call } = await api.createCall(token, contact.id, mode)
        callId = call.id
      } catch {
        // Calling must not be blocked by history logging.
      }
      const params = new URLSearchParams({
        room: pairRoomId(user.id, contact.id),
        peer: contact.id,
        name: contact.displayName,
        mode,
        direction: 'outgoing',
      })
      if (callId) params.set('callId', callId)
      router.push(`/?${params.toString()}`)
    },
    [router, token, user],
  )

  const sendPayload = React.useCallback(
    async (contact: ApiUser, payload: ChatPayload) => {
      if (!token || !user || !privateKey || !publicKey || !contact.identityPublicKey) {
        throw new Error('Chat terenkripsi belum siap. Buka kunci dan pastikan kontak punya kunci.')
      }
      const tempId = `temp-${crypto.randomUUID()}`
      const optimistic = localMessageFromPayload(tempId, 'me', payload, Date.now())
      optimistic.status = 'sending'
      addLocalMessage(contact.id, optimistic)
      try {
        await ensureCrypto()
        const envelope = await encryptMessage(
          privateKey,
          publicKey,
          fromB64(contact.identityPublicKey),
          encodeChatPayload(payload),
        )
        const result = await api.sendMessage(token, contact.id, toB64(envelope))
        const stored = result.message ?? {
          id: result.id,
          senderId: user.id,
          recipientId: contact.id,
          envelope: toB64(envelope),
          createdAt: result.createdAt,
          deliveredAt: null,
        }
        setHistory((previous) => {
          const withoutTemp = removeLocalMessage(previous, contact.id, tempId)
          const next = upsertLocalMessage(
            withoutTemp,
            contact.id,
            localMessageFromPayload(stored.id, 'me', payload, stored.createdAt, stored.deliveredAt),
          )
          saveChatHistory(next)
          return next
        })
        setPreviews((previous) => ({
          ...previous,
          [contact.id]: `Kamu: ${payloadPreview(payload)}`,
        }))
        void refreshData()
      } catch (err) {
        setHistory((previous) => {
          const next = removeLocalMessage(previous, contact.id, tempId)
          saveChatHistory(next)
          return next
        })
        throw err
      }
    },
    [addLocalMessage, privateKey, publicKey, refreshData, token, user],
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
        <AuthScreen
          configured={apiConfigured}
          onLogin={login}
          onRegister={register}
          onRoomCode={() => setRoomCodeOpen(true)}
        />
        {roomCodeOpen ? (
          <RoomCodeDialog
            onClose={() => setRoomCodeOpen(false)}
            onOpen={(room) => router.push(`/?room=${encodeURIComponent(room)}`)}
          />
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
      conversation.user.displayName.toLowerCase().includes(needle) ||
      conversation.user.email.toLowerCase().includes(needle) ||
      (previews[conversation.user.id] ?? '').toLowerCase().includes(needle)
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
                    <button type="button" aria-label="Bersihkan pencarian" onClick={() => setQuery('')}>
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
                        'rounded-full px-3.5 py-1.5 text-sm font-medium transition',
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

              {!privateKey ? <UnlockBanner onUnlock={unlock} /> : null}
              {error ? <ErrorBanner message={error} onClose={() => setError(null)} /> : null}

              <div className="scrollbar-thin min-h-0 flex-1 overflow-y-auto pb-24 md:pb-3">
                {activeContacts.length ? (
                  <div className="scrollbar-thin flex gap-4 overflow-x-auto px-4 py-3" aria-label="Kontak aktif sekarang">
                    {activeContacts.map((contact) => (
                      <button
                        key={contact.id}
                        type="button"
                        onClick={() => openConversation(contact)}
                        className="flex w-16 shrink-0 flex-col items-center gap-1.5 rounded-2xl py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
                      >
                        <Avatar user={contact} size="lg" />
                        <span className="w-full truncate text-center text-xs text-white/75">
                          {contact.displayName.split(' ')[0]}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}

                {visibleConversations.map((conversation) => {
                  const contact = conversation.user
                  const unread = conversation.unreadCount > 0 && activeId !== contact.id
                  return (
                    <div
                      key={contact.id}
                      className={cn(
                        'group mx-2 flex items-center gap-1 rounded-2xl pr-1 transition hover:bg-white/[0.06]',
                        activeId === contact.id && 'bg-white/[0.08]',
                      )}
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
                              {contact.displayName}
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
                                {conversation.unreadCount > 99 ? '99+' : conversation.unreadCount}
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                      <IconButton
                        label={`Video call ${contact.displayName}`}
                        onClick={() => void startCall(contact, 'video')}
                        className="opacity-0 group-hover:opacity-100 focus:opacity-100 max-md:opacity-100"
                      >
                        <Video className="size-6 fill-current" aria-hidden="true" />
                      </IconButton>
                    </div>
                  )
                })}

                {visibleConversations.length === 0 ? (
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
                ) : null}
                {loading && conversations.length === 0 ? (
                  <p className="py-8 text-center text-sm text-white/45">Memuat percakapan…</p>
                ) : null}
              </div>
            </>
          ) : tab === 'calls' ? (
            <CallsPanel
              calls={calls}
              onOpenChat={openConversation}
              onCall={(contact, mode) => void startCall(contact, mode)}
              onRoomCode={() => setRoomCodeOpen(true)}
            />
          ) : (
            <PeoplePanel
              token={token}
              currentUser={user}
              contacts={contacts}
              onContactsChanged={() => void refreshData()}
              onOpenChat={openConversation}
              onCall={(contact, mode) => void startCall(contact, mode)}
            />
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
            <ConversationThread
              contact={activeContact}
              messages={history[activeContact.id] ?? []}
              typing={Boolean(typingByContact[activeContact.id])}
              canSend={Boolean(privateKey && activeContact.identityPublicKey)}
              contactFingerprint={
                activeContact.identityPublicKey && publicKey
                  ? safeFingerprint(activeContact.identityPublicKey)
                  : null
              }
              onBack={closeConversation}
              onCall={(mode) => void startCall(activeContact, mode)}
              onSend={(payload) => sendPayload(activeContact, payload)}
              onTyping={sendTyping}
            />
          ) : (
            <div className="relative hidden flex-1 items-center justify-center overflow-hidden bg-[#18191a] px-10 md:flex">
              <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_35%,rgba(0,132,255,0.16),transparent_34rem)]" />
              <div className="relative max-w-md text-center">
                <Avatar user={user} size="xl" className="mx-auto" />
                <h2 className="mt-6 text-[28px] font-bold text-white">Pilih percakapan</h2>
                <p className="mx-auto mt-2 max-w-sm text-[15px] leading-6 text-white/55">
                  Chat terenkripsi, panggilan suara, dan video call 1:1 ada di satu tempat.
                </p>
                <button
                  type="button"
                  onClick={() => setTab('people')}
                  className="mt-6 inline-flex h-11 items-center gap-2 rounded-full bg-[#0084ff] px-5 text-sm font-semibold text-white hover:bg-[#0073e6]"
                >
                  <SquarePen className="size-4" aria-hidden="true" /> Pesan baru
                </button>
              </div>
            </div>
          )}
        </section>
      </div>

      {incomingCall ? (
        <div className="fixed inset-x-3 top-3 z-50 mx-auto flex max-w-md items-center gap-3 rounded-[28px] bg-[#242526] p-4 shadow-2xl ring-1 ring-white/10">
          <Avatar user={incomingCall.peer} size="lg" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-semibold text-white">{incomingCall.peer.displayName}</p>
            <p className="text-sm text-white/55">
              Panggilan {incomingCall.mode === 'video' ? 'video' : 'suara'} masuk…
            </p>
          </div>
          <button
            type="button"
            aria-label="Tolak panggilan"
            onClick={() => {
              setDismissedCalls((previous) => new Set(previous).add(incomingCall.id))
              void api.updateCall(token, incomingCall.id, 'declined').catch(() => {})
            }}
            className="flex size-12 items-center justify-center rounded-full bg-[#f02849] text-white"
          >
            <Phone className="size-5 rotate-[135deg] fill-current" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label="Jawab panggilan"
            onClick={() => {
              const params = new URLSearchParams({
                room: pairRoomId(user.id, incomingCall.peer.id),
                peer: incomingCall.peer.id,
                name: incomingCall.peer.displayName,
                mode: incomingCall.mode,
                direction: 'incoming',
                callId: incomingCall.id,
              })
              router.push(`/?${params.toString()}`)
            }}
            className="flex size-12 items-center justify-center rounded-full bg-[#31a24c] text-white"
          >
            {incomingCall.mode === 'video' ? (
              <Video className="size-6 fill-current" aria-hidden="true" />
            ) : (
              <Phone className="size-5 fill-current" aria-hidden="true" />
            )}
          </button>
        </div>
      ) : null}

      {settingsOpen ? (
        <SettingsDialog
          user={user}
          contacts={contacts}
          history={history}
          publicKey={publicKey}
          privateKeyReady={Boolean(privateKey)}
          onUnlock={unlock}
          onClose={() => setSettingsOpen(false)}
          onRoomCode={() => {
            setSettingsOpen(false)
            setRoomCodeOpen(true)
          }}
          onLogout={() => void logout()}
          onHistoryRestored={(next) => persistHistory(next)}
        />
      ) : null}
      {roomCodeOpen ? (
        <RoomCodeDialog
          onClose={() => setRoomCodeOpen(false)}
          onOpen={(room) => {
            rememberRoom(room)
            router.push(`/?room=${encodeURIComponent(room)}&name=${encodeURIComponent(room)}&mode=video`)
          }}
        />
      ) : null}
    </main>
  )
}

function safeFingerprint(publicKeyB64: string): string | null {
  try {
    return fingerprint(fromB64(publicKeyB64))
  } catch {
    return null
  }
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
        'relative flex size-12 items-center justify-center rounded-2xl transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]',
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
        'relative flex flex-col items-center gap-0.5 rounded-xl py-1.5 text-[11px] font-medium transition',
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

function EmptyState({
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
    <div className="px-6 py-12 text-center">
      <span className="mx-auto flex size-20 items-center justify-center rounded-full bg-[#242526] text-white/45">
        {icon}
      </span>
      <p className="mt-4 font-medium text-white">{title}</p>
      <p className="mx-auto mt-1 max-w-[280px] text-sm leading-5 text-white/50">{body}</p>
      {actionLabel && onAction ? (
        <button
          type="button"
          onClick={onAction}
          className="mt-5 rounded-full bg-[#0084ff] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#0073e6]"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  )
}

function ErrorBanner({ message, onClose }: { message: string; onClose: () => void }) {
  return (
    <div className="mx-4 mb-2 flex items-center gap-2 rounded-2xl bg-[#f02849]/15 px-3 py-2 text-sm text-[#ff8fa3]">
      <span className="flex-1">{message}</span>
      <button type="button" aria-label="Tutup error" onClick={onClose}>
        <X className="size-4" aria-hidden="true" />
      </button>
    </div>
  )
}

function UnlockBanner({ onUnlock }: { onUnlock: (password: string) => Promise<void> }) {
  const [password, setPassword] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  return (
    <form
      className="mx-4 mb-3 rounded-3xl bg-[#263951] p-4"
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
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          placeholder="Kata sandi"
          className="h-10 min-w-0 flex-1 rounded-full bg-black/30 px-4 text-sm text-white outline-none placeholder:text-white/45 focus:ring-2 focus:ring-[#0084ff]"
        />
        <button
          type="submit"
          disabled={busy || !password}
          className="rounded-full bg-[#0084ff] px-4 text-sm font-semibold text-white disabled:opacity-40"
        >
          {busy ? 'Membuka…' : 'Buka'}
        </button>
      </div>
      {error ? <p className="mt-2 text-sm text-[#ff8fa3]">{error}</p> : null}
    </form>
  )
}

function AuthScreen({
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
      <section className="relative w-full max-w-[420px]">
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
              placeholder="Nama tampilan"
              autoComplete="name"
              required
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          ) : null}
          <input
            className={input}
            placeholder="Email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <input
            className={input}
            placeholder="Kata sandi (min. 8 karakter)"
            type="password"
            autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
            required
            minLength={8}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
          {error ? <p className="text-sm text-[#ff8fa3]">{error}</p> : null}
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

function CallsPanel({
  calls,
  onOpenChat,
  onCall,
  onRoomCode,
}: {
  calls: CallRecord[]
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
          const duration =
            call.answeredAt && call.endedAt
              ? ` · ${Math.max(1, Math.round((call.endedAt - call.answeredAt) / 60000))}m`
              : ''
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
                    {call.peer.displayName}
                  </span>
                  <span className="mt-0.5 flex items-center gap-1.5 truncate text-sm text-white/55">
                    <Icon className={cn('size-4 shrink-0', missed && 'text-[#f02849]')} aria-hidden="true" />
                    <span className="truncate">
                      {call.direction === 'incoming' ? 'Masuk' : 'Keluar'} ·{' '}
                      {call.mode === 'video' ? 'Video' : 'Suara'} · {formatConversationTime(call.createdAt)}
                      {duration}
                    </span>
                  </span>
                </span>
              </button>
              <IconButton label={`Panggilan suara ${call.peer.displayName}`} onClick={() => onCall(call.peer, 'audio')}>
                <Phone className="size-[22px] fill-current" aria-hidden="true" />
              </IconButton>
              <IconButton label={`Video call ${call.peer.displayName}`} onClick={() => onCall(call.peer, 'video')}>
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
            actionLabel="Lihat kontak"
            onAction={onRoomCode}
          />
        ) : null}
      </div>
    </>
  )
}

function PeoplePanel({
  token,
  currentUser,
  contacts,
  onContactsChanged,
  onOpenChat,
  onCall,
}: {
  token: string
  currentUser: ApiUser
  contacts: ApiUser[]
  onContactsChanged: () => void
  onOpenChat: (contact: ApiUser) => void
  onCall: (contact: ApiUser, mode: CallMode) => void
}) {
  const [query, setQuery] = React.useState('')
  const [results, setResults] = React.useState<ApiUser[]>([])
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
      const { users } = await api.searchUsers(token, query.trim())
      setResults(users.filter((user) => user.id !== currentUser.id))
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
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => event.key === 'Enter' && void search()}
              placeholder="Cari nama atau email"
              className="min-w-0 flex-1 bg-transparent text-[15px] text-white outline-none placeholder:text-white/55"
            />
          </label>
          <button
            type="button"
            disabled={busy || !query.trim()}
            onClick={() => void search()}
            className="rounded-full bg-[#0084ff] px-4 text-sm font-semibold text-white disabled:opacity-40"
          >
            Cari
          </button>
        </div>
        {error ? <p className="mt-2 text-sm text-[#ff8fa3]">{error}</p> : null}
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
                    <span className="block truncate text-sm text-white/50">{result.email}</span>
                  </span>
                  <button
                    type="button"
                    aria-label={already ? `${result.displayName} sudah kontak` : `Tambah ${result.displayName}`}
                    disabled={already}
                    onClick={() =>
                      void api.addContact(token, result.id).then(() => {
                        setResults([])
                        setQuery('')
                        onContactsChanged()
                      })
                    }
                    className="flex items-center gap-1.5 rounded-full bg-[#0084ff] px-3.5 py-2 text-sm font-semibold text-white disabled:bg-[#3a3b3c] disabled:text-white/50"
                  >
                    {already ? <Check className="size-4" /> : <UserPlus className="size-4" />}
                    {already ? 'Kontak' : 'Tambah'}
                  </button>
                </div>
              )
            })}
          </section>
        ) : null}

        {active.length ? (
          <section aria-label="Aktif sekarang" className="px-2 py-2">
            <h2 className="px-2 pb-2 text-sm font-semibold text-white/60">Aktif sekarang</h2>
            <div className="scrollbar-thin flex gap-4 overflow-x-auto px-2 pb-1">
              {active.map((contact) => (
                <button
                  key={contact.id}
                  type="button"
                  onClick={() => onOpenChat(contact)}
                  className="flex w-16 shrink-0 flex-col items-center gap-1.5"
                >
                  <Avatar user={contact} size="lg" />
                  <span className="w-full truncate text-center text-xs text-white/75">
                    {contact.displayName.split(' ')[0]}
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
                  <span className="block truncate text-[15px] font-medium text-white">{contact.displayName}</span>
                  <span className="block truncate text-sm text-white/50">{presenceLabel(contact.lastSeenAt)}</span>
                </span>
              </button>
              <IconButton label={`Chat ${contact.displayName}`} onClick={() => onOpenChat(contact)}>
                <MessageCircle className="size-6" aria-hidden="true" />
              </IconButton>
              <IconButton label={`Video call ${contact.displayName}`} onClick={() => onCall(contact, 'video')}>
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

function SettingsDialog({
  user,
  contacts,
  history,
  publicKey,
  privateKeyReady,
  onUnlock,
  onClose,
  onRoomCode,
  onLogout,
  onHistoryRestored,
}: {
  user: ApiUser
  contacts: ApiUser[]
  history: ChatHistory
  publicKey: Uint8Array | null
  privateKeyReady: boolean
  onUnlock: (password: string) => Promise<void>
  onClose: () => void
  onRoomCode: () => void
  onLogout: () => void
  onHistoryRestored: (history: ChatHistory) => void
}) {
  const [passphrase, setPassphrase] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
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

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-sm sm:items-center sm:p-6" role="dialog" aria-modal="true" aria-label="Profil dan pengaturan">
      <section className="scrollbar-thin max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-[28px] bg-[#242526] p-5 text-white shadow-2xl sm:rounded-[28px]">
        <div className="flex items-center gap-3">
          <Avatar user={user} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-xl font-bold">{user.displayName}</h2>
            <p className="truncate text-sm text-white/55">{user.email}</p>
          </div>
          <IconButton label="Tutup pengaturan" onClick={onClose} className="text-white">
            <X className="size-6" aria-hidden="true" />
          </IconButton>
        </div>

        {!privateKeyReady ? <div className="mt-5"><UnlockBanner onUnlock={onUnlock} /></div> : null}

        <div className="mt-5 rounded-3xl bg-black/25 p-4">
          <p className="flex items-center gap-2 font-semibold">
            <ShieldCheck className="size-5 text-[#31a24c]" aria-hidden="true" /> Enkripsi end-to-end
          </p>
          <p className="mt-1 text-sm leading-5 text-white/55">
            Chat memakai kunci X25519 di perangkat ini. Bandingkan sidik jari dengan kontakmu di
            luar aplikasi untuk memastikan tidak ada penyadapan kunci.
          </p>
          {ownFingerprint ? (
            <p className="mt-3 break-all rounded-2xl bg-black/30 px-3 py-2 font-mono text-xs leading-5 text-white/75">
              {ownFingerprint}
            </p>
          ) : null}
        </div>

        <div className="mt-3 rounded-3xl bg-black/25 p-4">
          <h3 className="font-semibold">Backup chat terenkripsi</h3>
          <p className="mt-1 text-sm leading-5 text-white/55">
            Ala WhatsApp: riwayat dienkripsi dengan passphrase kamu lalu disimpan di Google Drive
            milikmu. VuCall tidak bisa membacanya.
          </p>
          <input
            type="password"
            autoComplete="off"
            value={passphrase}
            onChange={(event) => setPassphrase(event.target.value)}
            placeholder="Passphrase backup (min. 8 karakter)"
            className="mt-3 h-11 w-full rounded-full bg-[#3a3b3c] px-4 text-sm text-white outline-none placeholder:text-white/45 focus:ring-2 focus:ring-[#0084ff]"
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
          {!isDriveBackupConfigured() ? (
            <p className="mt-2 text-xs text-white/40">Google Drive belum dikonfigurasi pada build ini.</p>
          ) : null}
          {notice ? <p className="mt-2 text-sm text-[#31a24c]">{notice}</p> : null}
          {error ? <p className="mt-2 text-sm text-[#ff8fa3]">{error}</p> : null}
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

function RoomCodeDialog({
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
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center sm:p-6" role="dialog" aria-modal="true" aria-label="Kode ruang">
      <section className="w-full max-w-md rounded-t-[28px] bg-[#242526] p-5 text-white shadow-2xl sm:rounded-[28px]">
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
            onOpen(normalized || genRoomId())
          }}
        >
          <input
            value={room}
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
                  onClick={() => onOpen(item)}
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
