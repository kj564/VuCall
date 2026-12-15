'use client'

import '@/app/lazy.css'

import * as React from 'react'
import {
  ArrowLeft,
  Camera,
  ChevronDown,
  Download,
  FileText,
  ImagePlus,
  Lock,
  Mic,
  Phone,
  Plus,
  Reply,
  SendHorizontal,
  ShieldCheck,
  Smile,
  Square,
  Trash2,
  Video,
  X,
} from 'lucide-react'
import {
  type ApiUser,
  type CallMode,
  type ConversationSetting,
} from '@/lib/api'
import {
  apiExtras,
  downloadAttachmentCiphertext,
  uploadAttachmentCiphertext,
} from '@/lib/api-extras'
import {
  MAX_ATTACHMENT_BYTES,
  MAX_REMOTE_ATTACHMENT_BYTES,
  formatDayLabel,
  formatMessageTime,
  messageReceiptState,
  presenceLabel,
  type ChatPayload,
  type LocalMessage,
} from '@/lib/chat'
import { CONVERSATION_THEMES, QUICK_EMOJI_CHOICES, themeById } from '@/lib/themes'
import { cn } from '@/lib/utils'
import { Avatar, IconButton, TypingDots } from './messenger-ui'

const EMOJI = ['😀', '😂', '🥰', '😍', '😮', '😢', '👍', '❤️', '🔥', '🎉', '🙏', '👏']
const REACTIONS = ['❤️', '😂', '😮', '😢', '😡', '👍']

export type ConversationThreadProps = {
  contact: ApiUser
  displayName: string
  setting: ConversationSetting | null
  token: string
  highlightMessageId?: string | null
  messages: LocalMessage[]
  typing: boolean
  canSend: boolean
  contactPublicKeyB64?: string | null
  onBack: () => void
  onCall: (mode: CallMode) => void
  onSend: (payload: ChatPayload) => Promise<void>
  onRetry: (message: LocalMessage) => Promise<void>
  onSettingChange: (setting: {
    nickname: string | null
    theme: string
    quickEmoji: string
  }) => Promise<ConversationSetting>
  onTyping: (typing: boolean) => void
  hasMoreOlder?: boolean
  onLoadOlder?: () => Promise<number>
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`
}

function sameDay(a: number, b: number) {
  return new Date(a).toDateString() === new Date(b).toDateString()
}

async function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error('File tidak dapat dibaca.'))
    reader.readAsDataURL(file)
  })
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

async function prepareImageBlob(file: File): Promise<{ blob: Blob; name: string; mime: string }> {
  // GIF (animasi) dan PNG (transparansi) dikirim apa adanya; hanya foto
  // JPEG/WebP/HEIC yang dikecilkan ke JPEG agar tidak meledakkan kuota R2.
  if (file.type === 'image/gif' || file.type === 'image/png') {
    return { blob: file, name: file.name || 'foto', mime: file.type }
  }
  const bitmap = await createImageBitmap(file).catch(() => null)
  if (!bitmap) return { blob: file, name: file.name || 'foto', mime: file.type || 'image/jpeg' }
  try {
    const maxSide = 1600
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const context = canvas.getContext('2d')
    if (!context) return { blob: file, name: file.name || 'foto', mime: file.type || 'image/jpeg' }
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.82),
    )
    if (!blob) return { blob: file, name: file.name || 'foto', mime: file.type || 'image/jpeg' }
    return {
      blob,
      name: (file.name || 'foto').replace(/\.[^.]+$/, '') + '.jpg',
      mime: 'image/jpeg',
    }
  } finally {
    bitmap.close()
  }
}

/**
 * Lampiran kecil tetap inline di envelope E2EE. Lampiran besar dienkripsi
 * AES-GCM dengan kunci acak di client; ciphertext ke R2 lewat Worker,
 * kunci+IV hanya hidup di payload pesan E2EE. Server tidak melihat plaintext
 * maupun kunci.
 */
type AttachmentProgress = (stage: 'encrypt' | 'upload', sentBytes: number, totalBytes: number) => void

async function attachmentPayload(
  blob: Blob,
  name: string,
  mime: string,
  token: string,
  recipientId: string,
  onProgress?: AttachmentProgress,
): Promise<ChatPayload> {
  if (blob.size <= MAX_ATTACHMENT_BYTES) {
    return {
      v: 1,
      type: 'attachment',
      name,
      mime,
      size: blob.size,
      dataUrl: await fileToDataUrl(blob),
    }
  }
  if (blob.size > MAX_REMOTE_ATTACHMENT_BYTES) {
    throw new Error(
      `Lampiran terlalu besar (maks ${Math.round(MAX_REMOTE_ATTACHMENT_BYTES / 1024 / 1024)} MB).`,
    )
  }
  const config = await apiExtras.attachmentConfig(token).catch(() => ({ configured: false, maxBytes: 0 }))
  if (!config.configured) {
    throw new Error('Lampiran besar belum aktif: bucket R2 belum dipasang di server.')
  }
  const keyBytes = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, [
    'encrypt',
  ])
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    await blob.arrayBuffer(),
  )
  onProgress?.('encrypt', ciphertext.byteLength, ciphertext.byteLength)
  const { attachment } = await apiExtras.initAttachment(token, recipientId, ciphertext.byteLength)
  try {
    await uploadAttachmentCiphertext(token, attachment.uploadPath, ciphertext, (sent, total) =>
      onProgress?.('upload', sent, total),
    )
  } catch (err) {
    // Jangan tinggalkan ciphertext yatim di R2 bila unggahan gagal.
    void apiExtras.deleteAttachment(token, attachment.id).catch(() => {})
    throw err
  }
  return {
    v: 1,
    type: 'attachment',
    name,
    mime,
    size: blob.size,
    remote: {
      id: attachment.id,
      key: bytesToBase64Url(keyBytes),
      iv: bytesToBase64Url(iv),
      size: ciphertext.byteLength,
    },
  }
}

async function prepareAttachment(
  file: File,
  token: string,
  recipientId: string,
  onProgress?: AttachmentProgress,
): Promise<ChatPayload> {
  if (file.type.startsWith('image/')) {
    const prepared = await prepareImageBlob(file)
    return attachmentPayload(prepared.blob, prepared.name, prepared.mime, token, recipientId, onProgress)
  }
  return attachmentPayload(
    file,
    file.name || 'lampiran',
    file.type || 'application/octet-stream',
    token,
    recipientId,
    onProgress,
  )
}

async function decryptRemoteAttachment(
  message: LocalMessage,
  token: string,
  onProgress?: (receivedBytes: number, totalBytes: number | null) => void,
): Promise<{ url: string; blob: Blob }> {
  if (!message.attachmentRemoteId || !message.attachmentKey || !message.attachmentIv) {
    throw new Error('Metadata lampiran tidak lengkap.')
  }
  const ciphertext = await downloadAttachmentCiphertext(
    token,
    message.attachmentRemoteId,
    onProgress ?? (() => {}),
  )
  const key = await crypto.subtle.importKey(
    'raw',
    base64UrlToBytes(message.attachmentKey) as BufferSource,
    'AES-GCM',
    false,
    ['decrypt'],
  )
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: base64UrlToBytes(message.attachmentIv) as BufferSource },
    key,
    ciphertext,
  )
  const blob = new Blob([plaintext], { type: message.attachmentMime || 'application/octet-stream' })
  return { url: URL.createObjectURL(blob), blob }
}

export function ConversationThread({
  contact,
  displayName,
  setting,
  token,
  highlightMessageId,
  messages,
  typing,
  canSend,
  contactPublicKeyB64,
  onBack,
  onCall,
  onSend,
  onRetry,
  onSettingChange,
  onTyping,
  hasMoreOlder = false,
  onLoadOlder,
}: ConversationThreadProps) {
  const theme = themeById(setting?.theme)
  const quickEmoji = setting?.quickEmoji || '👍'
  const [contactFingerprint, setContactFingerprint] = React.useState<string | null>(null)
  React.useEffect(() => {
    let alive = true
    if (!contactPublicKeyB64) {
      setContactFingerprint(null)
      return
    }
    void import('@/lib/crypto')
      .then(({ fingerprint, fromB64 }) => {
        if (alive) setContactFingerprint(fingerprint(fromB64(contactPublicKeyB64)))
      })
      .catch(() => {
        if (alive) setContactFingerprint(null)
      })
    return () => {
      alive = false
    }
  }, [contactPublicKeyB64])
  const [draft, setDraft] = React.useState('')
  const [showEmoji, setShowEmoji] = React.useState(false)
  const [reactionFor, setReactionFor] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [recording, setRecording] = React.useState(false)
  const [recordSeconds, setRecordSeconds] = React.useState(0)
  const [pendingUploads, setPendingUploads] = React.useState<
    Array<{
      id: string
      name: string
      size: number
      stage: 'encrypt' | 'upload' | 'send'
      sentBytes: number
      totalBytes: number
      error: string | null
      retry: () => void
    }>
  >([])
  const [remoteProgress, setRemoteProgress] = React.useState<
    Record<string, { received: number; total: number | null }>
  >({})
  const [remoteError, setRemoteError] = React.useState<Record<string, string>>({})
  const [lightbox, setLightbox] = React.useState<{ url: string; name: string } | null>(null)
  const [unseenCount, setUnseenCount] = React.useState(0)
  const [visibleCount, setVisibleCount] = React.useState(150)
  const [loadingOlder, setLoadingOlder] = React.useState(false)
  const pendingPayloadRef = React.useRef(new Map<string, ChatPayload>())
  const [settingsOpen, setSettingsOpen] = React.useState(false)
  const [nickname, setNickname] = React.useState(setting?.nickname ?? '')
  const [themeId, setThemeId] = React.useState(setting?.theme ?? 'blue')
  const [quickEmojiChoice, setQuickEmojiChoice] = React.useState(setting?.quickEmoji ?? '👍')
  const [settingsBusy, setSettingsBusy] = React.useState(false)
  const [replyTo, setReplyTo] = React.useState<LocalMessage | null>(null)
  const [remoteUrls, setRemoteUrls] = React.useState<Record<string, string>>({})
  const [remoteBusy, setRemoteBusy] = React.useState<Record<string, boolean>>({})
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)
  const cameraRef = React.useRef<HTMLInputElement>(null)
  const galleryRef = React.useRef<HTMLInputElement>(null)
  const recorderRef = React.useRef<MediaRecorder | null>(null)
  const recordChunksRef = React.useRef<Blob[]>([])
  const recordStreamRef = React.useRef<MediaStream | null>(null)
  const typingTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const swipeRef = React.useRef<{ id: string; startX: number; startY: number } | null>(null)
  const longPressRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
  const remoteUrlsRef = React.useRef<Record<string, string>>({})
  remoteUrlsRef.current = remoteUrls
  const draftsRef = React.useRef(new Map<string, string>())
  const prevContactRef = React.useRef(contact.id)
  const nearBottomRef = React.useRef(true)
  const prevMessageCountRef = React.useRef(0)
  const anchorRef = React.useRef<{ scrollHeight: number; scrollTop: number } | null>(null)
  const typingSentRef = React.useRef(false)
  const typingSentAtRef = React.useRef(0)
  const recordStartedAtRef = React.useRef(0)
  const recordCancelledRef = React.useRef(false)
  const draftRef = React.useRef('')
  draftRef.current = draft

  const visibleMessages = React.useMemo(
    () => messages.filter((message) => message.kind !== 'reaction'),
    [messages],
  )
  const shownMessages = React.useMemo(
    () => visibleMessages.slice(-visibleCount),
    [visibleMessages, visibleCount],
  )
  const hiddenOlderCount = visibleMessages.length - shownMessages.length
  const reactionsByTarget = React.useMemo(() => {
    const map = new Map<string, Array<{ from: 'me' | 'peer'; emoji: string; ts: number }>>()
    for (const message of messages) {
      if (message.kind !== 'reaction' || !message.targetId) continue
      const existing = (map.get(message.targetId) ?? []).filter(
        (reaction) => reaction.from !== message.from,
      )
      // emoji kosong = reaksi pengirim ini dihapus.
      if (message.emoji) {
        existing.push({ from: message.from, emoji: message.emoji, ts: message.ts })
      }
      map.set(message.targetId, existing)
    }
    return map
  }, [messages])

  // Avatar kecil ala Messenger = pesan terakhir yang DIBACA peer.
  // delivered (perangkat peer menerima) dan sent dibedakan lewat teks.
  const lastOwnReadId = React.useMemo(() => {
    const read = visibleMessages.filter(
      (message) => message.from === 'me' && messageReceiptState(message) === 'read',
    )
    return read.at(-1)?.id
  }, [visibleMessages])
  const lastOwnMessageId = React.useMemo(
    () => visibleMessages.filter((message) => message.from === 'me').at(-1)?.id,
    [visibleMessages],
  )

  const scrollToBottom = React.useCallback((behavior: ScrollBehavior) => {
    const element = scrollRef.current
    if (element) element.scrollTo({ top: element.scrollHeight, behavior })
    nearBottomRef.current = true
    setUnseenCount(0)
  }, [])

  React.useEffect(() => {
    // Ganti kontak: simpan draft thread lama, pulihkan draft thread ini,
    // lompat instan ke bawah (bukan animasi melewati seluruh riwayat).
    draftsRef.current.set(prevContactRef.current, draftRef.current)
    prevContactRef.current = contact.id
    setDraft(draftsRef.current.get(contact.id) ?? '')
    setShowEmoji(false)
    setReactionFor(null)
    setError(null)
    setReplyTo(null)
    setSettingsOpen(false)
    setVisibleCount(150)
    setUnseenCount(0)
    prevMessageCountRef.current = 0
    nearBottomRef.current = true
    requestAnimationFrame(() => scrollToBottom('auto'))
    // draftRef/draftsRef adalah ref stabil; hanya contact.id yang memicu.
  }, [contact.id])

  React.useEffect(() => {
    const previousCount = prevMessageCountRef.current
    prevMessageCountRef.current = visibleMessages.length
    if (previousCount === 0 || visibleMessages.length <= previousCount) return
    const newest = visibleMessages.at(-1)
    if (nearBottomRef.current || newest?.from === 'me') {
      requestAnimationFrame(() => scrollToBottom('smooth'))
    } else {
      setUnseenCount((count) => count + (visibleMessages.length - previousCount))
    }
  }, [visibleMessages, scrollToBottom])

  React.useEffect(() => {
    if (typing && nearBottomRef.current) {
      requestAnimationFrame(() => scrollToBottom('smooth'))
    }
  }, [typing, scrollToBottom])

  // Jangkar scroll saat memuat pesan lama: posisi baca tidak melompat.
  React.useLayoutEffect(() => {
    const anchor = anchorRef.current
    const element = scrollRef.current
    if (!anchor || !element) return
    anchorRef.current = null
    element.scrollTop = element.scrollHeight - anchor.scrollHeight + anchor.scrollTop
  }, [visibleCount])

  React.useEffect(() => {
    setNickname(setting?.nickname ?? '')
    setThemeId(setting?.theme ?? 'blue')
    setQuickEmojiChoice(setting?.quickEmoji ?? '👍')
  }, [setting])

  React.useEffect(() => {
    if (!highlightMessageId) return
    const index = visibleMessages.findIndex((message) => message.id === highlightMessageId)
    if (index >= 0 && visibleMessages.length - index > visibleCount) {
      setVisibleCount(visibleMessages.length - index + 20)
    }
    const timer = setTimeout(() => {
      scrollRef.current
        ?.querySelector(`[data-message-id="${CSS.escape(highlightMessageId)}"]`)
        ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 120)
    return () => clearTimeout(timer)
  }, [highlightMessageId, visibleMessages, visibleCount])

  React.useEffect(
    () => () => {
      for (const url of Object.values(remoteUrlsRef.current)) URL.revokeObjectURL(url)
    },
    [],
  )

  React.useEffect(
    () => () => {
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current)
      onTyping(false)
      recorderRef.current?.stream.getTracks().forEach((track) => track.stop())
      recordStreamRef.current?.getTracks().forEach((track) => track.stop())
    },
    // onTyping is intentionally stable in the parent via useCallback.
    [onTyping],
  )

  const emitTyping = (value: string) => {
    const isTyping = value.trim().length > 0
    const now = Date.now()
    if (isTyping && (!typingSentRef.current || now - typingSentAtRef.current > 1200)) {
      onTyping(true)
      typingSentRef.current = true
      typingSentAtRef.current = now
    }
    if (!isTyping && typingSentRef.current) {
      onTyping(false)
      typingSentRef.current = false
    }
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current)
    if (isTyping) {
      typingTimerRef.current = setTimeout(() => {
        onTyping(false)
        typingSentRef.current = false
      }, 1800)
    }
  }

  const sendPayload = async (payload: ChatPayload) => {
    if (!canSend) throw new Error('Chat terenkripsi belum siap.')
    setError(null)
    try {
      await onSend(payload)
      onTyping(false)
      typingSentRef.current = false
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pesan gagal dikirim.')
      throw err
    }
  }

  const submit = async (event?: React.FormEvent) => {
    event?.preventDefault()
    const text = draft.trim()
    if (!text) return
    setDraft('')
    setShowEmoji(false)
    if (textareaRef.current) textareaRef.current.style.height = 'auto'
    const reply = replyTo
    setReplyTo(null)
    try {
      await sendPayload({
        v: 1,
        type: 'text',
        text,
        replyTo: reply
          ? { id: reply.id, text: reply.text.slice(0, 280), from: reply.from }
          : undefined,
      })
    } catch {
      // Bubble gagal dipertahankan di antrean; ketuk “Coba lagi” untuk retry.
    }
  }

  const runUpload = (
    entryId: string,
    prepare: (onProgress: AttachmentProgress) => Promise<ChatPayload>,
  ) => {
    const patch = (values: Partial<(typeof pendingUploads)[number]>) =>
      setPendingUploads((previous) =>
        previous.map((entry) => (entry.id === entryId ? { ...entry, ...values } : entry)),
      )
    patch({ error: null, stage: 'encrypt', sentBytes: 0 })
    const cached = pendingPayloadRef.current.get(entryId)
    const prepared = cached
      ? Promise.resolve(cached)
      : prepare((stage, sentBytes, totalBytes) => patch({ stage, sentBytes, totalBytes })).then(
          (payload) => {
            pendingPayloadRef.current.set(entryId, payload)
            return payload
          },
        )
    void prepared
      .then(async (payload) => {
        patch({ stage: 'send' })
        await sendPayload(payload)
        pendingPayloadRef.current.delete(entryId)
        setPendingUploads((previous) => previous.filter((entry) => entry.id !== entryId))
      })
      .catch((err) => {
        patch({
          error: err instanceof Error ? err.message : 'Lampiran gagal dikirim.',
        })
      })
  }

  const queueUpload = (
    name: string,
    size: number,
    prepare: (onProgress: AttachmentProgress) => Promise<ChatPayload>,
  ) => {
    const entryId = `upload-${crypto.randomUUID()}`
    setPendingUploads((previous) => [
      ...previous,
      {
        id: entryId,
        name,
        size,
        stage: 'encrypt' as const,
        sentBytes: 0,
        totalBytes: size,
        error: null,
        retry: () => runUpload(entryId, prepare),
      },
    ])
    runUpload(entryId, prepare)
    if (nearBottomRef.current) requestAnimationFrame(() => scrollToBottom('smooth'))
  }

  const chooseFile = (file: File | undefined) => {
    if (!file) return
    setError(null)
    if (file.size > MAX_REMOTE_ATTACHMENT_BYTES && !file.type.startsWith('image/')) {
      setError(
        `Lampiran terlalu besar: ${formatBytes(file.size)} (maks ${formatBytes(MAX_REMOTE_ATTACHMENT_BYTES)}).`,
      )
      return
    }
    queueUpload(file.name || 'lampiran', file.size, (onProgress) =>
      prepareAttachment(file, token, contact.id, onProgress),
    )
  }

  const stopRecording = (cancelled: boolean) => {
    recordCancelledRef.current = cancelled
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop()
  }

  const toggleRecording = async () => {
    if (recording) {
      stopRecording(false)
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      recordStreamRef.current = stream
      const recorder = new MediaRecorder(stream)
      recorderRef.current = recorder
      recordChunksRef.current = []
      recordCancelledRef.current = false
      recorder.ondataavailable = (event) => {
        if (event.data.size) recordChunksRef.current.push(event.data)
      }
      recorder.onstop = () => {
        setRecording(false)
        stream.getTracks().forEach((track) => track.stop())
        const durationMs = Date.now() - recordStartedAtRef.current
        if (recordCancelledRef.current) return
        const mime = recorder.mimeType || 'audio/webm'
        const blob = new Blob(recordChunksRef.current, { type: mime })
        if (blob.size === 0 || durationMs < 700) {
          setError('Rekaman terlalu pendek, tidak dikirim.')
          return
        }
        const extension = mime.includes('mp4')
          ? 'm4a'
          : mime.includes('ogg')
            ? 'ogg'
            : mime.includes('mpeg')
              ? 'mp3'
              : 'webm'
        queueUpload(`Pesan suara (${Math.round(durationMs / 1000)} dtk)`, blob.size, (onProgress) =>
          attachmentPayload(blob, `pesan-suara.${extension}`, mime, token, contact.id, onProgress),
        )
      }
      recorder.start()
      recordStartedAtRef.current = Date.now()
      setRecordSeconds(0)
      setRecording(true)
      window.setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop()
      }, 60_000)
    } catch {
      setError('Mikrofon tidak tersedia atau izin ditolak.')
    }
  }

  React.useEffect(() => {
    if (!recording) return
    const timer = setInterval(
      () => setRecordSeconds(Math.floor((Date.now() - recordStartedAtRef.current) / 1000)),
      250,
    )
    return () => clearInterval(timer)
  }, [recording])

  React.useEffect(() => {
    if (!reactionFor && !lightbox && !settingsOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setReactionFor(null)
      setLightbox(null)
      setSettingsOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [reactionFor, lightbox, settingsOpen])

  const saveSettings = async () => {
    setSettingsBusy(true)
    setError(null)
    try {
      await onSettingChange({
        nickname: nickname.trim() || null,
        theme: themeId,
        quickEmoji: quickEmojiChoice,
      })
      setSettingsOpen(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pengaturan percakapan gagal disimpan.')
    } finally {
      setSettingsBusy(false)
    }
  }

  const loadRemote = async (message: LocalMessage) => {
    if (remoteUrls[message.id] || remoteBusy[message.id]) return
    setRemoteBusy((previous) => ({ ...previous, [message.id]: true }))
    setRemoteError((previous) => ({ ...previous, [message.id]: '' }))
    setRemoteProgress((previous) => ({
      ...previous,
      [message.id]: { received: 0, total: null },
    }))
    try {
      const { url } = await decryptRemoteAttachment(message, token, (received, total) =>
        setRemoteProgress((previous) => ({ ...previous, [message.id]: { received, total } })),
      )
      setRemoteUrls((previous) => ({ ...previous, [message.id]: url }))
    } catch (err) {
      setRemoteError((previous) => ({
        ...previous,
        [message.id]: err instanceof Error ? err.message : 'Lampiran gagal dibuka.',
      }))
    } finally {
      setRemoteBusy((previous) => ({ ...previous, [message.id]: false }))
    }
  }

  const startLongPress = (messageId: string, event: React.PointerEvent) => {
    if ((event.target as HTMLElement).closest('button, a, audio, input, textarea')) return
    if (longPressRef.current) clearTimeout(longPressRef.current)
    longPressRef.current = setTimeout(() => {
      setReactionFor(messageId)
      navigator.vibrate?.(10)
    }, 450)
  }
  const cancelLongPress = () => {
    if (longPressRef.current) clearTimeout(longPressRef.current)
    longPressRef.current = null
  }

  return (
    <section aria-label={`Percakapan dengan ${displayName}`} className="vox-thread-in flex min-h-0 w-full min-w-0 flex-1 flex-col bg-black">
      <header className="z-20 flex shrink-0 items-center gap-1 border-b border-white/[0.08] bg-black/95 px-2 py-2 backdrop-blur sm:px-3">
        <IconButton label="Kembali ke daftar chat" onClick={onBack} className="md:hidden">
          <ArrowLeft className="size-6" aria-hidden="true" />
        </IconButton>
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-2xl px-1.5 py-1 text-left transition hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
          onClick={() => setSettingsOpen(true)}
        >
          <Avatar user={contact} size="sm" />
          <span className="min-w-0">
            <span className="block truncate text-[15px] font-semibold leading-5 text-white">
              {displayName}
            </span>
            <span className="block truncate text-xs leading-4 text-white/60">
              {typing ? 'Sedang mengetik…' : presenceLabel(contact.lastSeenAt)}
            </span>
          </span>
        </button>
        <IconButton label={`Panggilan suara dengan ${displayName}`} onClick={() => onCall('audio')}>
          <Phone className="size-[22px] fill-current" aria-hidden="true" />
        </IconButton>
        <IconButton label={`Video call dengan ${displayName}`} onClick={() => onCall('video')}>
          <Video className="size-7 fill-current" aria-hidden="true" />
        </IconButton>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget
          nearBottomRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 160
          if (nearBottomRef.current) setUnseenCount(0)
        }}
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col">
          <div className="pb-7 pt-2 text-center">
            <Avatar user={contact} size="xl" className="mx-auto" />
            <h2 className="mt-3 text-xl font-bold text-white">{displayName}</h2>
            <p className="mt-0.5 text-sm text-white/50">{displayName !== contact.displayName ? `${contact.displayName} · ` : ''}{contact.email}</p>
            <p className="mx-auto mt-3 flex max-w-md items-start justify-center gap-1.5 text-xs leading-5 text-white/45">
              <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <span>
                Pesan terenkripsi end-to-end. Server VuCall hanya menyimpan ciphertext.
                {contactFingerprint ? (
                  <>
                    {' '}Sidik jari kunci: <span className="font-mono text-white/65">{contactFingerprint}</span>
                  </>
                ) : null}
              </span>
            </p>
          </div>

          {hiddenOlderCount > 0 || hasMoreOlder ? (
            <div className="flex justify-center pb-2">
              <button
                type="button"
                disabled={loadingOlder}
                onClick={() => {
                  const element = scrollRef.current
                  if (element) {
                    anchorRef.current = {
                      scrollHeight: element.scrollHeight,
                      scrollTop: element.scrollTop,
                    }
                  }
                  if (hiddenOlderCount > 0) {
                    setVisibleCount((count) => count + 150)
                    return
                  }
                  if (!onLoadOlder || loadingOlder) return
                  setLoadingOlder(true)
                  void onLoadOlder()
                    .then((loaded) => {
                      if (loaded > 0) setVisibleCount((count) => count + loaded)
                    })
                    .catch((err) =>
                      setError(err instanceof Error ? err.message : 'Pesan lama gagal dimuat.'),
                    )
                    .finally(() => setLoadingOlder(false))
                }}
                className="vox-press min-h-10 rounded-full bg-[#242526] px-4 text-sm font-medium text-white/80 ring-1 ring-white/10 hover:bg-[#3a3b3c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
              >
                {loadingOlder
                  ? 'Memuat pesan lama…'
                  : hiddenOlderCount > 0
                    ? `Muat ${Math.min(hiddenOlderCount, 150)} pesan lama (${hiddenOlderCount} tersembunyi)`
                    : 'Muat pesan yang lebih lama'}
              </button>
            </div>
          ) : null}

          {visibleMessages.length === 0 ? (
            <div className="py-10 text-center">
              <p className="font-medium text-white">Mulai percakapan</p>
              <p className="mx-auto mt-1 max-w-xs text-sm leading-5 text-white/50">
                Kirim pesan pertama ke {displayName}. Chat ini terpisah dari panggilan dan
                tetap tersimpan terenkripsi.
              </p>
            </div>
          ) : null}

          {shownMessages.map((message, index) => {
            const previous = shownMessages[index - 1]
            const next = shownMessages[index + 1]
            const startsGroup =
              !previous ||
              previous.from !== message.from ||
              message.ts - previous.ts > 5 * 60_000 ||
              !sameDay(previous.ts, message.ts)
            const endsGroup =
              !next ||
              next.from !== message.from ||
              next.ts - message.ts > 5 * 60_000 ||
              !sameDay(message.ts, next.ts)
            const showDay = !previous || !sameDay(previous.ts, message.ts)
            const reactions = reactionsByTarget.get(message.id) ?? []
            const mine = message.from === 'me'
            const animateIn =
              Date.now() - message.ts < 15_000 || index >= shownMessages.length - 2
            const remoteUrl = remoteUrls[message.id]
            const attachmentUrl = message.attachmentDataUrl || remoteUrl

            return (
              <React.Fragment key={message.clientKey || message.id}>
                {showDay ? (
                  <div className="flex justify-center py-4">
                    <span className="rounded-full bg-[#242526] px-3 py-1 text-xs font-medium text-white/55">
                      {formatDayLabel(message.ts)}
                    </span>
                  </div>
                ) : null}
                <div
                  data-message-id={message.id}
                  className={cn(
                    'group relative flex touch-pan-y items-end gap-2',
                    mine ? 'justify-end' : 'justify-start',
                    startsGroup ? 'mt-3' : 'mt-0.5',
                    animateIn && (mine ? 'vox-message-in' : 'vox-message-in-peer'),
                    highlightMessageId === message.id && 'vox-highlight',
                  )}
                  onTouchStart={(event) => {
                    const touch = event.touches[0]
                    swipeRef.current = { id: message.id, startX: touch.clientX, startY: touch.clientY }
                  }}
                  onTouchMove={(event) => {
                    const swipe = swipeRef.current
                    if (!swipe || swipe.id !== message.id) return
                    const touch = event.touches[0]
                    const dx = touch.clientX - swipe.startX
                    const dy = Math.abs(touch.clientY - swipe.startY)
                    if (Math.abs(dx) > 8 || dy > 8) cancelLongPress()
                    if (dx > 8 && dy < 48) {
                      event.currentTarget.style.transform = `translateX(${Math.min(dx, 72)}px)`
                    }
                  }}
                  onTouchEnd={(event) => {
                    const swipe = swipeRef.current
                    const touch = event.changedTouches[0]
                    const element = event.currentTarget
                    element.style.transition = 'transform 180ms ease'
                    element.style.transform = ''
                    setTimeout(() => {
                      element.style.transition = ''
                    }, 190)
                    if (swipe?.id === message.id && touch.clientX - swipe.startX > 56) {
                      setReplyTo(message)
                      textareaRef.current?.focus()
                    }
                    swipeRef.current = null
                  }}
                  onPointerDown={(event) => startLongPress(message.id, event)}
                  onPointerMove={cancelLongPress}
                  onPointerUp={cancelLongPress}
                  onPointerLeave={cancelLongPress}
                  onPointerCancel={cancelLongPress}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    setReactionFor(message.id)
                  }}
                >
                  {!mine ? (
                    endsGroup ? (
                      <Avatar user={contact} size="xs" showPresence={false} className="mb-0.5" />
                    ) : (
                      <span className="size-7 shrink-0" aria-hidden="true" />
                    )
                  ) : null}

                  <div className={cn('relative max-w-[78%] sm:max-w-[68%]', mine && 'order-2')}>
                    {message.kind === 'like' ? (
                      <div
                        className="vox-pop-in flex size-14 items-center justify-center rounded-full text-[30px] text-white shadow-lg"
                        style={{ background: theme.bubble }}
                        aria-label={`Emoji cepat ${message.emoji || '👍'}`}
                      >
                        {message.emoji || '👍'}
                      </div>
                    ) : message.kind === 'attachment' && (attachmentUrl || message.attachmentRemoteId) ? (
                      <div
                        className={cn(
                          'overflow-hidden rounded-[20px] bg-[#242526] text-white ring-1 ring-white/10',
                          mine ? 'rounded-br-md' : 'rounded-bl-md',
                        )}
                      >
                        {!attachmentUrl ? (
                          <button
                            type="button"
                            disabled={remoteBusy[message.id]}
                            onClick={() => void loadRemote(message)}
                            className="flex items-center gap-3 p-3.5 text-left hover:bg-white/[0.06] disabled:opacity-50"
                          >
                            <span className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c]">
                              <Download className="size-5" aria-hidden="true" />
                            </span>
                            <span className="min-w-0">
                              <span className="block max-w-52 truncate text-sm font-medium">
                                {message.attachmentName || 'Lampiran terenkripsi'}
                              </span>
                              <span className="text-xs text-white/60">
                                {remoteBusy[message.id]
                                  ? remoteProgress[message.id]?.total
                                    ? `Mengunduh ${Math.min(100, Math.round(((remoteProgress[message.id]?.received ?? 0) / (remoteProgress[message.id]?.total ?? 1)) * 100))}% · ${formatBytes(remoteProgress[message.id]?.received ?? 0)} dari ${formatBytes(remoteProgress[message.id]?.total ?? 0)}`
                                    : `Mengunduh ${formatBytes(remoteProgress[message.id]?.received ?? 0)}…`
                                  : remoteError[message.id]
                                    ? `Gagal: ${remoteError[message.id]} Ketuk untuk coba lagi.`
                                    : `${formatBytes(message.attachmentSize ?? 0)} · ketuk untuk membuka`}
                              </span>
                            </span>
                          </button>
                        ) : message.attachmentMime?.startsWith('image/') ? (
                          <button
                            type="button"
                            aria-label={`Lihat foto ${message.attachmentName || ''} layar penuh`}
                            onClick={() =>
                              setLightbox({
                                url: attachmentUrl,
                                name: message.attachmentName || 'Foto',
                              })
                            }
                            className="block w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
                          >
                            <img
                              src={attachmentUrl}
                              alt={message.attachmentName || 'Foto terkirim'}
                              loading="lazy"
                              className="max-h-80 w-full object-cover"
                            />
                          </button>
                        ) : message.attachmentMime?.startsWith('audio/') ? (
                          <div className="p-3">
                            <audio
                              controls
                              preload="metadata"
                              src={attachmentUrl}
                              aria-label="Pesan suara"
                              className="w-56 max-w-full"
                            />
                          </div>
                        ) : (
                          <a
                            href={attachmentUrl}
                            download={message.attachmentName}
                            className="flex items-center gap-3 p-3.5 hover:bg-white/[0.06]"
                          >
                            <span className="flex size-10 items-center justify-center rounded-full bg-[#3a3b3c]">
                              <FileText className="size-5" aria-hidden="true" />
                            </span>
                            <span className="min-w-0">
                              <span className="block max-w-52 truncate text-sm font-medium">
                                {message.attachmentName}
                              </span>
                              <span className="text-xs text-white/60">
                                {formatBytes(message.attachmentSize ?? 0)} · unduh
                              </span>
                            </span>
                          </a>
                        )}
                        {message.text &&
                        message.text !== '📷 Foto' &&
                        message.attachmentMime?.startsWith('image/') ? (
                          <p className="px-3 py-2 text-sm">{message.text}</p>
                        ) : null}
                      </div>
                    ) : (
                      <div
                        title={formatMessageTime(message.ts)}
                        style={mine && message.status !== 'failed' ? { background: theme.bubble } : undefined}
                        className={cn(
                          'whitespace-pre-wrap break-words px-3.5 py-2 text-[15px] leading-[1.35] text-white',
                          !mine && 'bg-[#3a3b3c]',
                          startsGroup && endsGroup && 'rounded-[20px]',
                          startsGroup && !endsGroup && (mine ? 'rounded-[20px] rounded-br-md' : 'rounded-[20px] rounded-bl-md'),
                          !startsGroup && !endsGroup && (mine ? 'rounded-[20px] rounded-r-md' : 'rounded-[20px] rounded-l-md'),
                          !startsGroup && endsGroup && (mine ? 'rounded-[20px] rounded-tr-md' : 'rounded-[20px] rounded-tl-md'),
                          message.status === 'failed' && 'bg-[#f02849]',
                        )}
                      >
                        {message.replyToText ? (
                          <span className="mb-1.5 block rounded-xl bg-black/25 px-2.5 py-1.5 text-[13px] leading-5 text-white/75">
                            <span className="block font-semibold text-white/90">
                              {message.replyToFrom === 'me' ? 'Kamu' : displayName}
                            </span>
                            <span className="line-clamp-2">{message.replyToText}</span>
                          </span>
                        ) : null}
                        {message.text}
                      </div>
                    )}

                    {reactions.length ? (
                      <div
                        className={cn(
                          'vox-reaction-badge absolute -bottom-3 z-10 flex rounded-full bg-[#242526] px-1.5 py-0.5 text-xs shadow ring-1 ring-white/10',
                          mine ? 'left-1' : 'right-1',
                        )}
                        aria-label={`Reaksi ${reactions.map((r) => r.emoji).join(' ')}`}
                      >
                        {reactions.map((reaction) => (
                          <span key={reaction.from}>{reaction.emoji}</span>
                        ))}
                      </div>
                    ) : null}

                    {endsGroup ||
                    message.status === 'sending' ||
                    message.status === 'failed' ||
                    message.id === lastOwnReadId ||
                    message.id === lastOwnMessageId ? (
                      <div
                        className={cn(
                          'mt-1 flex items-center gap-1 text-[11px] text-white/50',
                          mine ? 'justify-end' : 'justify-start',
                        )}
                      >
                        {endsGroup ? <span>{formatMessageTime(message.ts)}</span> : null}
                        {mine && message.status === 'sending' ? <span>· Mengirim</span> : null}
                        {mine && message.status === 'failed' ? (
                          <button
                            type="button"
                            className="-my-1 min-h-8 px-1 py-1 font-semibold text-[#ff8fa3] underline-offset-2 hover:underline"
                            onClick={() =>
                              void onRetry(message).catch((err) =>
                                setError(err instanceof Error ? err.message : 'Retry gagal.'),
                              )
                            }
                          >
                            · Gagal — coba lagi
                          </button>
                        ) : null}
{mine && message.id === lastOwnReadId ? (
                          <span
                            role="img"
                            aria-label={`Dibaca ${displayName}`}
                            title={`Dibaca ${displayName}`}
                            className="flex items-center"
                          >
                            <Avatar user={contact} size="xs" showPresence={false} className="size-4 text-[7px]" />
                          </span>
                        ) : mine &&
                          message.id === lastOwnMessageId &&
                          messageReceiptState(message) === 'delivered' ? (
                          <span>· Diterima</span>
                        ) : mine &&
                          message.id === lastOwnMessageId &&
                          messageReceiptState(message) === 'sent' ? (
                          <span>· Terkirim</span>
                        ) : null}
                      </div>
                    ) : null}

                    {reactionFor === message.id ? (
                      <>
                      <button
                        type="button"
                        aria-label="Tutup pilihan reaksi"
                        className="fixed inset-0 z-10 cursor-default"
                        onClick={() => setReactionFor(null)}
                      />
                      <div
                        className={cn(
                          'vox-pop-in absolute -top-12 z-20 flex rounded-full bg-[#242526] p-1 shadow-2xl ring-1 ring-white/10',
                          mine ? 'right-0' : 'left-0',
                        )}
                        role="toolbar"
                        aria-label="Pilih reaksi"
                      >
                        {REACTIONS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            aria-label={reactions.some((reaction) => reaction.from === 'me' && reaction.emoji === emoji) ? `Hapus reaksi ${emoji}` : `Reaksi ${emoji}`}
                            aria-pressed={reactions.some(
                              (reaction) => reaction.from === 'me' && reaction.emoji === emoji,
                            )}
                            className={cn(
                              'flex size-11 items-center justify-center rounded-full text-xl transition hover:scale-110 hover:bg-white/10',
                              reactions.some(
                                (reaction) => reaction.from === 'me' && reaction.emoji === emoji,
                              ) && 'bg-white/15',
                            )}
                            onClick={() => {
                              setReactionFor(null)
                              void sendPayload({
                                v: 1,
                                type: 'reaction',
                                targetId: message.id,
                                // Ketuk emoji yang sama = hapus reaksi.
                                emoji: reactions.some(
                                  (reaction) =>
                                    reaction.from === 'me' && reaction.emoji === emoji,
                                )
                                  ? ''
                                  : emoji,
                              }).catch(() => {})
                            }}
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                      </>
                    ) : null}
                  </div>

                  <button
                    type="button"
                    aria-label="Balas pesan"
                    title="Balas pesan"
                    onClick={() => {
                      setReplyTo(message)
                      textareaRef.current?.focus()
                    }}
                    className={cn(
                      'mb-1 flex size-10 shrink-0 items-center justify-center rounded-full text-white/60 opacity-0 transition hover:bg-white/10 hover:text-white focus:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] group-hover:opacity-100',
                      mine && 'order-1',
                    )}
                  >
                    <Reply className="size-5" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label="Beri reaksi"
                    title="Beri reaksi"
                    onClick={() => setReactionFor(reactionFor === message.id ? null : message.id)}
                    className={cn(
                      'mb-1 flex size-10 shrink-0 items-center justify-center rounded-full text-white/60 opacity-0 transition hover:bg-white/10 hover:text-white focus:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] group-hover:opacity-100',
                      mine && 'order-1',
                    )}
                  >
                    <Smile className="size-5" aria-hidden="true" />
                  </button>
                </div>
              </React.Fragment>
            )
          })}

          {pendingUploads.map((entry) => {
            const percent =
              entry.totalBytes > 0
                ? Math.min(100, Math.round((entry.sentBytes / entry.totalBytes) * 100))
                : 0
            return (
              <div key={entry.id} className="mt-3 flex justify-end">
                <div className="w-full max-w-[78%] rounded-[20px] rounded-br-md bg-[#242526] p-3.5 text-white ring-1 ring-white/10 sm:max-w-[68%]">
                  <p className="truncate text-sm font-medium">{entry.name}</p>
                  <p className="mt-0.5 text-xs text-white/60" role="status">
                    {entry.error
                      ? `Gagal: ${entry.error}`
                      : entry.stage === 'encrypt'
                        ? `Mengenkripsi ${formatBytes(entry.size)}…`
                        : entry.stage === 'upload'
                          ? `Mengunggah terenkripsi ${percent}% · ${formatBytes(entry.sentBytes)} dari ${formatBytes(entry.totalBytes)}`
                          : 'Mengirim pesan…'}
                  </p>
                  {!entry.error ? (
                    <div
                      className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10"
                      role="progressbar"
                      aria-label={`Progres unggahan ${entry.name}`}
                      aria-valuenow={entry.stage === 'upload' ? percent : undefined}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="h-full rounded-full transition"
                        style={{
                          width: entry.stage === 'upload' ? `${percent}%` : '100%',
                          background: theme.accent,
                        }}
                      />
                    </div>
                  ) : (
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={entry.retry}
                        className="vox-press min-h-10 rounded-full bg-[#0084ff] px-4 text-sm font-semibold text-white"
                      >
                        Coba lagi
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const payload = pendingPayloadRef.current.get(entry.id)
                          pendingPayloadRef.current.delete(entry.id)
                          if (payload?.type === 'attachment' && payload.remote) {
                            void apiExtras
                              .deleteAttachment(token, payload.remote.id)
                              .catch(() => {})
                          }
                          setPendingUploads((previous) =>
                            previous.filter((item) => item.id !== entry.id),
                          )
                        }}
                        className="vox-press min-h-10 rounded-full bg-[#3a3b3c] px-4 text-sm font-semibold text-white"
                      >
                        Buang
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )
          })}

          {typing ? (
            <div className="vox-message-in-peer mt-3 flex items-end gap-2">
              <Avatar user={contact} size="xs" showPresence={false} />
              <div className="rounded-[20px] rounded-bl-md bg-[#3a3b3c] px-3.5 py-3">
                <TypingDots />
              </div>
            </div>
          ) : null}
          <div className="h-3" />
        </div>
      </div>
      {unseenCount > 0 ? (
        <button
          type="button"
          onClick={() => scrollToBottom('smooth')}
          className="vox-banner-in absolute bottom-3 left-1/2 z-20 flex min-h-10 -translate-x-1/2 items-center gap-1.5 rounded-full bg-[#242526] px-4 text-sm font-semibold text-white shadow-2xl ring-1 ring-white/15 hover:bg-[#3a3b3c] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
        >
          <ChevronDown className="size-4" aria-hidden="true" />
          {unseenCount} pesan baru
        </button>
      ) : null}
      </div>

      {error ? (
        <div role="alert" className="vox-banner-in mx-3 mb-2 flex items-center gap-2 rounded-2xl bg-[#f02849]/15 px-3 py-2 text-sm text-[#ff8fa3] sm:mx-5">
          <span className="flex-1">{error}</span>
          <button type="button" aria-label="Tutup pesan error" onClick={() => setError(null)} className="-m-1 flex size-10 shrink-0 items-center justify-center rounded-full">
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {showEmoji ? (
        <div className="vox-pop-in mx-3 mb-2 flex flex-wrap gap-1 rounded-3xl bg-[#242526] p-2 ring-1 ring-white/10 sm:mx-5">
          {EMOJI.map((emoji) => (
            <button
              key={emoji}
              type="button"
              aria-label={`Sisipkan ${emoji}`}
              className="flex size-11 items-center justify-center rounded-full text-2xl transition hover:bg-white/10"
              onClick={() => {
                const next = draft + emoji
                setDraft(next)
                emitTyping(next)
                textareaRef.current?.focus()
              }}
            >
              {emoji}
            </button>
          ))}
        </div>
      ) : null}

      {replyTo ? (
        <div className="vox-banner-in mx-3 mb-2 flex items-center gap-3 rounded-2xl bg-[#242526] px-3.5 py-2.5 ring-1 ring-white/10 sm:mx-5">
          <Reply className="size-5 shrink-0" style={{ color: theme.accent }} aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold text-white/60">
              Membalas {replyTo.from === 'me' ? 'pesanmu' : displayName}
            </span>
            <span className="block truncate text-sm text-white/85">{replyTo.text}</span>
          </span>
          <button type="button" aria-label="Batalkan balasan" onClick={() => setReplyTo(null)} className="-m-1 flex size-10 shrink-0 items-center justify-center rounded-full">
            <X className="size-5 text-white/60" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {recording ? (
        <div
          role="status"
          className="vox-banner-in mx-3 mb-2 flex items-center gap-3 rounded-2xl bg-[#f02849]/15 px-3.5 py-2.5 text-sm text-white sm:mx-5"
        >
          <span className="vox-typing-dot size-2.5 shrink-0 rounded-full bg-[#f02849]" aria-hidden="true" />
          <span className="flex-1">
            Merekam pesan suara {Math.floor(recordSeconds / 60)}:
            {String(recordSeconds % 60).padStart(2, '0')} / 1:00
          </span>
          <button
            type="button"
            onClick={() => stopRecording(true)}
            className="vox-press flex min-h-10 items-center gap-1.5 rounded-full bg-[#3a3b3c] px-3.5 font-semibold"
          >
            <Trash2 className="size-4" aria-hidden="true" /> Batal
          </button>
          <button
            type="button"
            onClick={() => stopRecording(false)}
            className="vox-press flex min-h-10 items-center gap-1.5 rounded-full bg-[#0084ff] px-3.5 font-semibold"
          >
            <SendHorizontal className="size-4" aria-hidden="true" /> Kirim
          </button>
        </div>
      ) : null}

      <form
        onSubmit={(event) => void submit(event)}
        className="shrink-0 bg-black px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1 sm:px-3"
      >
        <div className="mx-auto flex max-w-3xl items-end gap-0.5">
          <input
            ref={fileRef}
            type="file"
            className="hidden"
            onChange={(event) => {
              void chooseFile(event.target.files?.[0])
              event.target.value = ''
            }}
          />
          <input
            ref={cameraRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={(event) => {
              void chooseFile(event.target.files?.[0])
              event.target.value = ''
            }}
          />
          <input
            ref={galleryRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(event) => {
              void chooseFile(event.target.files?.[0])
              event.target.value = ''
            }}
          />
          <IconButton label={`Lampirkan file (maks ${formatBytes(MAX_REMOTE_ATTACHMENT_BYTES)}, terenkripsi)`} disabled={!canSend} onClick={() => fileRef.current?.click()}>
            <Plus className="size-6" aria-hidden="true" />
          </IconButton>
          <IconButton label="Kirim foto" disabled={!canSend} onClick={() => cameraRef.current?.click()} className="max-[479px]:hidden">
            <Camera className="size-[22px] fill-current" aria-hidden="true" />
          </IconButton>
          <IconButton label="Pilih foto" disabled={!canSend} onClick={() => galleryRef.current?.click()}>
            <ImagePlus className="size-[22px]" aria-hidden="true" />
          </IconButton>
          <IconButton
            label={recording ? 'Berhenti merekam pesan suara' : 'Rekam pesan suara'}
            disabled={!canSend}
            onClick={() => void toggleRecording()}
            className={cn(recording && 'bg-[#f02849] text-white hover:bg-[#d81f3f]')}
          >
            {recording ? <Square className="size-5 fill-current" /> : <Mic className="size-[22px] fill-current" />}
          </IconButton>

          <label className="flex min-h-10 min-w-0 flex-1 items-end rounded-[22px] bg-[#3a3b3c] pl-4 pr-1.5">
            <span className="sr-only">Tulis pesan ke {displayName}</span>
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              disabled={!canSend}
              placeholder={canSend ? 'Aa' : 'Buka kunci enkripsi untuk chat'}
              onChange={(event) => {
                setDraft(event.target.value)
                emitTyping(event.target.value)
                event.target.style.height = 'auto'
                event.target.style.height = `${Math.min(event.target.scrollHeight, 120)}px`
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void submit()
                }
              }}
              className="max-h-[120px] min-w-0 flex-1 resize-none bg-transparent py-2.5 text-[15px] leading-5 text-white outline-none placeholder:text-white/45 disabled:opacity-50"
            />
            <button
              type="button"
              aria-label="Emoji"
              aria-pressed={showEmoji}
              disabled={!canSend}
              onClick={() => setShowEmoji((value) => !value)}
              style={{ color: theme.accent }}
              className="vox-press mb-0.5 flex size-9 shrink-0 items-center justify-center rounded-full transition hover:bg-white/10 disabled:opacity-35"
            >
              <Smile className="size-6" aria-hidden="true" />
            </button>
          </label>

          {draft.trim() ? (
            <button
              type="submit"
              aria-label="Kirim pesan"
              disabled={!canSend}
              style={{ color: theme.accent }}
              className="vox-press flex size-11 shrink-0 items-center justify-center rounded-full transition hover:bg-white/10 disabled:opacity-35"
            >
              <SendHorizontal className="size-6 fill-current" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              aria-label={`Kirim emoji cepat ${quickEmoji}`}
              disabled={!canSend}
              onClick={() =>
                void sendPayload({ v: 1, type: 'like', emoji: quickEmoji }).catch(() => {})
              }
              className="vox-press flex size-11 shrink-0 items-center justify-center rounded-full text-[24px] transition hover:bg-white/10 disabled:opacity-35"
            >
              {quickEmoji}
            </button>
          )}
        </div>
        <p className="mx-auto mt-1 flex max-w-3xl items-center justify-center gap-1 text-[11px] text-white/50">
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          Terenkripsi end-to-end
        </p>
      </form>

      {lightbox ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Foto ${lightbox.name}`}
          className="fixed inset-0 z-50 flex flex-col bg-black/95"
          onClick={(event) => {
            if (event.target === event.currentTarget) setLightbox(null)
          }}
        >
          <div className="flex items-center gap-2 px-3 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))]">
            <p className="min-w-0 flex-1 truncate text-sm font-medium text-white">{lightbox.name}</p>
            <a
              href={lightbox.url}
              download={lightbox.name}
              aria-label="Unduh foto"
              className="flex size-11 items-center justify-center rounded-full text-white hover:bg-white/10"
            >
              <Download className="size-5" aria-hidden="true" />
            </a>
            <button
              type="button"
              autoFocus
              aria-label="Tutup foto"
              onClick={() => setLightbox(null)}
              className="flex size-11 items-center justify-center rounded-full text-white hover:bg-white/10"
            >
              <X className="size-6" aria-hidden="true" />
            </button>
          </div>
          <div className="flex min-h-0 flex-1 items-center justify-center p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <img src={lightbox.url} alt={lightbox.name} className="max-h-full max-w-full object-contain" />
          </div>
        </div>
      ) : null}

      {settingsOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-label={`Pengaturan percakapan dengan ${displayName}`}
          onClick={(event) => {
            if (event.target === event.currentTarget) setSettingsOpen(false)
          }}
        >
          <section className="vox-panel-in max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-[28px] bg-[#242526] p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] text-white shadow-2xl sm:rounded-[28px]">
            <div className="flex items-center gap-3">
              <Avatar user={contact} size="lg" />
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-xl font-bold">{displayName}</h2>
                <p className="truncate text-sm text-white/55">
                  {contact.displayName} · {contact.email}
                </p>
              </div>
              <IconButton label="Tutup pengaturan percakapan" autoFocus onClick={() => setSettingsOpen(false)} className="text-white">
                <X className="size-6" aria-hidden="true" />
              </IconButton>
            </div>

            <p className="mt-3 text-sm text-white/60">{presenceLabel(contact.lastSeenAt)}</p>
            {contactFingerprint ? (
              <div className="mt-3 rounded-2xl bg-black/25 p-3">
                <p className="flex items-center gap-1.5 text-sm font-semibold text-white/75">
                  <ShieldCheck className="size-4 text-[#31a24c]" aria-hidden="true" />
                  Sidik jari kunci {displayName}
                </p>
                <p className="mt-1 break-all font-mono text-xs leading-5 text-white/70">
                  {contactFingerprint}
                </p>
                <button
                  type="button"
                  onClick={() => void navigator.clipboard?.writeText(contactFingerprint).catch(() => {})}
                  className="vox-press mt-2 min-h-10 rounded-full bg-[#3a3b3c] px-4 text-sm font-semibold hover:bg-[#4e4f50]"
                >
                  Salin sidik jari
                </button>
              </div>
            ) : null}

            <label className="mt-5 block">
              <span className="text-sm font-semibold text-white/75">Nickname</span>
              <input
                value={nickname}
                onChange={(event) => setNickname(event.target.value)}
                maxLength={40}
                placeholder={contact.displayName}
                className="mt-2 h-11 w-full rounded-full bg-[#3a3b3c] px-4 text-sm text-white outline-none placeholder:text-white/40 focus:ring-2 focus:ring-[#0084ff]"
              />
              <span className="mt-1 block text-xs text-white/45">
                Hanya terlihat olehmu di perangkat/akun ini.
              </span>
            </label>

            <div className="mt-5">
              <p className="text-sm font-semibold text-white/75">Tema chat</p>
              <div className="mt-2 flex flex-wrap gap-2.5">
                {CONVERSATION_THEMES.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-label={`Tema ${item.label}`}
                    aria-pressed={themeId === item.id}
                    title={item.label}
                    onClick={() => setThemeId(item.id)}
                    className={cn(
                      'vox-press size-11 rounded-full ring-2 ring-transparent ring-offset-2 ring-offset-[#242526]',
                      themeId === item.id && 'ring-white',
                    )}
                    style={{ background: item.swatch }}
                  />
                ))}
              </div>
            </div>

            <div className="mt-5">
              <p className="text-sm font-semibold text-white/75">Emoji cepat</p>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {QUICK_EMOJI_CHOICES.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    aria-label={`Emoji cepat ${emoji}`}
                    aria-pressed={quickEmojiChoice === emoji}
                    onClick={() => setQuickEmojiChoice(emoji)}
                    className={cn(
                      'vox-press flex size-11 items-center justify-center rounded-full text-[24px] hover:bg-white/10',
                      quickEmojiChoice === emoji && 'bg-white/15 ring-2 ring-white/70',
                    )}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              disabled={settingsBusy}
              onClick={() => void saveSettings()}
              className="vox-press mt-6 h-12 w-full rounded-full font-semibold text-white disabled:opacity-40"
              style={{ background: themeById(themeId).bubble }}
            >
              {settingsBusy ? 'Menyimpan…' : 'Simpan pengaturan'}
            </button>
          </section>
        </div>
      ) : null}
    </section>
  )
}
