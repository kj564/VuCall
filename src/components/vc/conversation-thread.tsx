'use client'

import * as React from 'react'
import {
  ArrowLeft,
  Camera,
  FileText,
  ImagePlus,
  Lock,
  Mic,
  Phone,
  Plus,
  SendHorizontal,
  ShieldCheck,
  Smile,
  Square,
  ThumbsUp,
  Video,
  X,
} from 'lucide-react'
import type { ApiUser, CallMode } from '@/lib/api'
import {
  MAX_ATTACHMENT_BYTES,
  formatDayLabel,
  formatMessageTime,
  presenceLabel,
  type ChatPayload,
  type LocalMessage,
} from '@/lib/chat'
import { cn } from '@/lib/utils'
import { Avatar, IconButton, TypingDots } from './messenger-ui'

const EMOJI = ['😀', '😂', '🥰', '😍', '😮', '😢', '👍', '❤️', '🔥', '🎉', '🙏', '👏']
const REACTIONS = ['❤️', '😂', '😮', '😢', '😡', '👍']

export type ConversationThreadProps = {
  contact: ApiUser
  messages: LocalMessage[]
  typing: boolean
  canSend: boolean
  contactFingerprint?: string | null
  onBack: () => void
  onCall: (mode: CallMode) => void
  onSend: (payload: ChatPayload) => Promise<void>
  onTyping: (typing: boolean) => void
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

async function prepareAttachment(file: File): Promise<ChatPayload> {
  let blob: Blob = file
  let name = file.name || 'lampiran'
  let mime = file.type || 'application/octet-stream'

  if (file.type.startsWith('image/')) {
    const bitmap = await createImageBitmap(file).catch(() => null)
    if (bitmap) {
      const maxSide = 720
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      const context = canvas.getContext('2d')
      if (context) {
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
        for (const quality of [0.78, 0.62, 0.46, 0.32]) {
          const candidate = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, 'image/jpeg', quality),
          )
          if (candidate) {
            blob = candidate
            mime = 'image/jpeg'
            name = name.replace(/\.[^.]+$/, '') + '.jpg'
            if (candidate.size <= MAX_ATTACHMENT_BYTES) break
          }
        }
      }
      bitmap.close()
    }
  }

  if (blob.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      `Lampiran terlalu besar untuk chat E2EE saat ini (maks ${Math.round(MAX_ATTACHMENT_BYTES / 1024)} KB setelah kompresi).`,
    )
  }
  return {
    v: 1,
    type: 'attachment',
    name,
    mime,
    size: blob.size,
    dataUrl: await fileToDataUrl(blob),
  }
}

export function ConversationThread({
  contact,
  messages,
  typing,
  canSend,
  contactFingerprint,
  onBack,
  onCall,
  onSend,
  onTyping,
}: ConversationThreadProps) {
  const [draft, setDraft] = React.useState('')
  const [showEmoji, setShowEmoji] = React.useState(false)
  const [reactionFor, setReactionFor] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [recording, setRecording] = React.useState(false)
  const [sending, setSending] = React.useState(false)
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const textareaRef = React.useRef<HTMLTextAreaElement>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)
  const cameraRef = React.useRef<HTMLInputElement>(null)
  const galleryRef = React.useRef<HTMLInputElement>(null)
  const recorderRef = React.useRef<MediaRecorder | null>(null)
  const recordChunksRef = React.useRef<Blob[]>([])
  const recordStreamRef = React.useRef<MediaStream | null>(null)
  const typingTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)

  const visibleMessages = React.useMemo(
    () => messages.filter((message) => message.kind !== 'reaction'),
    [messages],
  )
  const reactionsByTarget = React.useMemo(() => {
    const map = new Map<string, Array<{ from: 'me' | 'peer'; emoji: string; ts: number }>>()
    for (const message of messages) {
      if (message.kind !== 'reaction' || !message.targetId || !message.emoji) continue
      const existing = (map.get(message.targetId) ?? []).filter(
        (reaction) => reaction.from !== message.from,
      )
      existing.push({ from: message.from, emoji: message.emoji, ts: message.ts })
      map.set(message.targetId, existing)
    }
    return map
  }, [messages])

  const lastOwnDeliveredId = React.useMemo(() => {
    const delivered = visibleMessages.filter(
      (message) => message.from === 'me' && message.deliveredAt,
    )
    return delivered.at(-1)?.id
  }, [visibleMessages])

  React.useEffect(() => {
    const element = scrollRef.current
    if (element) element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' })
  }, [visibleMessages.length, typing, contact.id])

  React.useEffect(() => {
    setDraft('')
    setShowEmoji(false)
    setReactionFor(null)
    setError(null)
  }, [contact.id])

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
    onTyping(value.trim().length > 0)
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current)
    typingTimerRef.current = setTimeout(() => onTyping(false), 1800)
  }

  const sendPayload = async (payload: ChatPayload) => {
    if (!canSend || sending) return
    setSending(true)
    setError(null)
    try {
      await onSend(payload)
      onTyping(false)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Pesan gagal dikirim.')
      throw err
    } finally {
      setSending(false)
    }
  }

  const submit = async (event?: React.FormEvent) => {
    event?.preventDefault()
    const text = draft.trim()
    if (!text) return
    setDraft('')
    setShowEmoji(false)
    if (textareaRef.current) textareaRef.current.style.height = 'auto'
    try {
      await sendPayload({ v: 1, type: 'text', text })
    } catch {
      setDraft(text)
    }
  }

  const chooseFile = async (file: File | undefined) => {
    if (!file) return
    setError(null)
    try {
      await sendPayload(await prepareAttachment(file))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Lampiran gagal dikirim.')
    }
  }

  const toggleRecording = async () => {
    if (recording) {
      recorderRef.current?.stop()
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      recordStreamRef.current = stream
      const recorder = new MediaRecorder(stream)
      recorderRef.current = recorder
      recordChunksRef.current = []
      recorder.ondataavailable = (event) => {
        if (event.data.size) recordChunksRef.current.push(event.data)
      }
      recorder.onstop = () => {
        setRecording(false)
        stream.getTracks().forEach((track) => track.stop())
        const blob = new Blob(recordChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        })
        if (blob.size > MAX_ATTACHMENT_BYTES) {
          setError('Pesan suara terlalu panjang. Rekam lebih singkat, ya.')
          return
        }
        void fileToDataUrl(blob)
          .then((dataUrl) =>
            sendPayload({
              v: 1,
              type: 'attachment',
              name: 'pesan-suara.webm',
              mime: blob.type || 'audio/webm',
              size: blob.size,
              dataUrl,
            }),
          )
          .catch((err) =>
            setError(err instanceof Error ? err.message : 'Pesan suara gagal dikirim.'),
          )
      }
      recorder.start()
      setRecording(true)
      window.setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop()
      }, 10_000)
    } catch {
      setError('Mikrofon tidak tersedia atau izin ditolak.')
    }
  }

  return (
    <section aria-label={`Percakapan dengan ${contact.displayName}`} className="flex min-h-0 flex-1 flex-col bg-black">
      <header className="z-20 flex shrink-0 items-center gap-1 border-b border-white/[0.08] bg-black/95 px-2 py-2 backdrop-blur sm:px-3">
        <IconButton label="Kembali ke daftar chat" onClick={onBack} className="md:hidden">
          <ArrowLeft className="size-6" aria-hidden="true" />
        </IconButton>
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2.5 rounded-2xl px-1.5 py-1 text-left transition hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
          onClick={() => setReactionFor(null)}
        >
          <Avatar user={contact} size="sm" />
          <span className="min-w-0">
            <span className="block truncate text-[15px] font-semibold leading-5 text-white">
              {contact.displayName}
            </span>
            <span className="block truncate text-xs leading-4 text-white/50">
              {typing ? 'Sedang mengetik…' : presenceLabel(contact.lastSeenAt)}
            </span>
          </span>
        </button>
        <IconButton label={`Panggilan suara dengan ${contact.displayName}`} onClick={() => onCall('audio')}>
          <Phone className="size-[22px] fill-current" aria-hidden="true" />
        </IconButton>
        <IconButton label={`Video call dengan ${contact.displayName}`} onClick={() => onCall('video')}>
          <Video className="size-7 fill-current" aria-hidden="true" />
        </IconButton>
      </header>

      <div ref={scrollRef} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5">
        <div className="mx-auto flex w-full max-w-3xl flex-col">
          <div className="pb-7 pt-2 text-center">
            <Avatar user={contact} size="xl" className="mx-auto" />
            <h2 className="mt-3 text-xl font-bold text-white">{contact.displayName}</h2>
            <p className="mt-0.5 text-sm text-white/50">{contact.email}</p>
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

          {visibleMessages.length === 0 ? (
            <div className="py-10 text-center">
              <p className="font-medium text-white">Mulai percakapan</p>
              <p className="mx-auto mt-1 max-w-xs text-sm leading-5 text-white/50">
                Kirim pesan pertama ke {contact.displayName}. Chat ini terpisah dari panggilan dan
                tetap tersimpan terenkripsi.
              </p>
            </div>
          ) : null}

          {visibleMessages.map((message, index) => {
            const previous = visibleMessages[index - 1]
            const next = visibleMessages[index + 1]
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

            return (
              <React.Fragment key={message.id}>
                {showDay ? (
                  <div className="flex justify-center py-4">
                    <span className="rounded-full bg-[#242526] px-3 py-1 text-xs font-medium text-white/55">
                      {formatDayLabel(message.ts)}
                    </span>
                  </div>
                ) : null}
                <div
                  className={cn(
                    'group relative flex items-end gap-2',
                    mine ? 'justify-end' : 'justify-start',
                    startsGroup ? 'mt-3' : 'mt-0.5',
                  )}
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
                      <div className="flex size-14 items-center justify-center rounded-full bg-[#0084ff] text-white shadow-lg shadow-[#0084ff]/20">
                        <ThumbsUp className="size-7 fill-current" aria-label="Suka" />
                      </div>
                    ) : message.kind === 'attachment' && message.attachmentDataUrl ? (
                      <div
                        className={cn(
                          'overflow-hidden rounded-[20px] bg-[#242526] text-white ring-1 ring-white/10',
                          mine ? 'rounded-br-md' : 'rounded-bl-md',
                        )}
                      >
                        {message.attachmentMime?.startsWith('image/') ? (
                          <img
                            src={message.attachmentDataUrl}
                            alt={message.attachmentName || 'Foto terkirim'}
                            className="max-h-80 w-full object-cover"
                          />
                        ) : message.attachmentMime?.startsWith('audio/') ? (
                          <div className="p-3">
                            <audio controls src={message.attachmentDataUrl} className="w-56 max-w-full" />
                          </div>
                        ) : (
                          <a
                            href={message.attachmentDataUrl}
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
                              <span className="text-xs text-white/50">
                                {Math.max(1, Math.round((message.attachmentSize ?? 0) / 1024))} KB · unduh
                              </span>
                            </span>
                          </a>
                        )}
                        {message.text && message.attachmentMime?.startsWith('image/') ? (
                          <p className="px-3 py-2 text-sm">{message.text}</p>
                        ) : null}
                      </div>
                    ) : (
                      <div
                        title={formatMessageTime(message.ts)}
                        className={cn(
                          'whitespace-pre-wrap break-words px-3.5 py-2 text-[15px] leading-[1.35] text-white',
                          mine ? 'bg-[#0084ff]' : 'bg-[#3a3b3c]',
                          startsGroup && endsGroup && 'rounded-[20px]',
                          startsGroup && !endsGroup && (mine ? 'rounded-[20px] rounded-br-md' : 'rounded-[20px] rounded-bl-md'),
                          !startsGroup && !endsGroup && (mine ? 'rounded-[20px] rounded-r-md' : 'rounded-[20px] rounded-l-md'),
                          !startsGroup && endsGroup && (mine ? 'rounded-[20px] rounded-tr-md' : 'rounded-[20px] rounded-tl-md'),
                          message.status === 'failed' && 'bg-[#f02849]',
                        )}
                      >
                        {message.text}
                      </div>
                    )}

                    {reactions.length ? (
                      <div
                        className={cn(
                          'absolute -bottom-3 flex rounded-full bg-[#242526] px-1.5 py-0.5 text-xs shadow ring-1 ring-white/10',
                          mine ? 'left-1' : 'right-1',
                        )}
                        aria-label={`Reaksi ${reactions.map((r) => r.emoji).join(' ')}`}
                      >
                        {reactions.map((reaction) => (
                          <span key={reaction.from}>{reaction.emoji}</span>
                        ))}
                      </div>
                    ) : null}

                    {endsGroup ? (
                      <div
                        className={cn(
                          'mt-1 flex items-center gap-1 text-[11px] text-white/35',
                          mine ? 'justify-end' : 'justify-start',
                        )}
                      >
                        <span>{formatMessageTime(message.ts)}</span>
                        {mine && message.status === 'sending' ? <span>· Mengirim</span> : null}
                        {mine && message.status === 'failed' ? <span className="text-[#f02849]">· Gagal</span> : null}
                        {mine && message.id === lastOwnDeliveredId ? (
                          <Avatar user={contact} size="xs" showPresence={false} className="size-4 text-[7px]" />
                        ) : null}
                      </div>
                    ) : null}

                    {reactionFor === message.id ? (
                      <div
                        className={cn(
                          'absolute -top-11 z-20 flex rounded-full bg-[#242526] p-1 shadow-2xl ring-1 ring-white/10',
                          mine ? 'right-0' : 'left-0',
                        )}
                        role="toolbar"
                        aria-label="Pilih reaksi"
                      >
                        {REACTIONS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            aria-label={`Reaksi ${emoji}`}
                            className="flex size-9 items-center justify-center rounded-full text-xl transition hover:scale-110 hover:bg-white/10"
                            onClick={() => {
                              setReactionFor(null)
                              void sendPayload({
                                v: 1,
                                type: 'reaction',
                                targetId: message.id,
                                emoji,
                              }).catch(() => {})
                            }}
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>

                  <button
                    type="button"
                    aria-label="Beri reaksi"
                    title="Beri reaksi"
                    onClick={() => setReactionFor(reactionFor === message.id ? null : message.id)}
                    className={cn(
                      'mb-1 flex size-8 shrink-0 items-center justify-center rounded-full text-white/45 opacity-0 transition hover:bg-white/10 hover:text-white focus:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] group-hover:opacity-100',
                      mine && 'order-1',
                    )}
                  >
                    <Smile className="size-5" aria-hidden="true" />
                  </button>
                </div>
              </React.Fragment>
            )
          })}

          {typing ? (
            <div className="mt-3 flex items-end gap-2">
              <Avatar user={contact} size="xs" showPresence={false} />
              <div className="rounded-[20px] rounded-bl-md bg-[#3a3b3c] px-3.5 py-3">
                <TypingDots />
              </div>
            </div>
          ) : null}
          <div className="h-3" />
        </div>
      </div>

      {error ? (
        <div className="mx-3 mb-2 flex items-center gap-2 rounded-2xl bg-[#f02849]/15 px-3 py-2 text-sm text-[#ff8fa3] sm:mx-5">
          <span className="flex-1">{error}</span>
          <button type="button" aria-label="Tutup pesan error" onClick={() => setError(null)}>
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      ) : null}

      {showEmoji ? (
        <div className="mx-3 mb-2 flex flex-wrap gap-1 rounded-3xl bg-[#242526] p-2 ring-1 ring-white/10 sm:mx-5">
          {EMOJI.map((emoji) => (
            <button
              key={emoji}
              type="button"
              aria-label={`Sisipkan ${emoji}`}
              className="flex size-10 items-center justify-center rounded-full text-2xl transition hover:bg-white/10"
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
          <IconButton label="Lampirkan file" disabled={!canSend} onClick={() => fileRef.current?.click()}>
            <Plus className="size-6" aria-hidden="true" />
          </IconButton>
          <IconButton label="Kirim foto" disabled={!canSend} onClick={() => cameraRef.current?.click()} className="max-[359px]:hidden">
            <Camera className="size-[22px] fill-current" aria-hidden="true" />
          </IconButton>
          <IconButton label="Pilih foto" disabled={!canSend} onClick={() => galleryRef.current?.click()} className="max-[359px]:hidden">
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
            <span className="sr-only">Tulis pesan ke {contact.displayName}</span>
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
                if (event.key === 'Enter' && !event.shiftKey) {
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
              className="mb-0.5 flex size-9 shrink-0 items-center justify-center rounded-full text-[#2d88ff] transition hover:bg-white/10 disabled:opacity-35"
            >
              <Smile className="size-6" aria-hidden="true" />
            </button>
          </label>

          {draft.trim() ? (
            <button
              type="submit"
              aria-label="Kirim pesan"
              disabled={!canSend || sending}
              className="flex size-10 shrink-0 items-center justify-center rounded-full text-[#0084ff] transition hover:bg-white/10 disabled:opacity-35"
            >
              <SendHorizontal className="size-6 fill-current" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              aria-label="Kirim suka"
              disabled={!canSend || sending}
              onClick={() => void sendPayload({ v: 1, type: 'like' }).catch(() => {})}
              className="flex size-10 shrink-0 items-center justify-center rounded-full text-[#0084ff] transition hover:bg-white/10 disabled:opacity-35"
            >
              <ThumbsUp className="size-6 fill-current" aria-hidden="true" />
            </button>
          )}
        </div>
        <p className="mx-auto mt-1 flex max-w-3xl items-center justify-center gap-1 text-[11px] text-white/35">
          <ShieldCheck className="size-3.5" aria-hidden="true" />
          Terenkripsi end-to-end
        </p>
      </form>
    </section>
  )
}
