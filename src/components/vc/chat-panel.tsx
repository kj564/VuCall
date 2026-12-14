'use client'

import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Lock, SendHorizontal, Smile, ThumbsUp, X } from 'lucide-react'
import type { ChatMessage } from '@/lib/signaling'
import { formatMessageTime } from '@/lib/chat'
import { cn } from '@/lib/utils'
import { Avatar } from './messenger-ui'

export type ChatPanelProps = {
  open: boolean
  peerName?: string
  messages: ChatMessage[]
  onClose: () => void
  onSend: (text: string) => void
}

const EMOJI = ['😀', '😂', '🥰', '😍', '😮', '😢', '👍', '❤️', '🔥', '🎉']

export function ChatPanel({ open, peerName = 'Chat', messages, onClose, onSend }: ChatPanelProps) {
  const [text, setText] = useState('')
  const [showEmoji, setShowEmoji] = useState(false)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages.length, open])

  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const trimmed = text.trim()
    if (!trimmed) return
    onSend(trimmed)
    setText('')
    setShowEmoji(false)
  }

  return (
    <div
      role="complementary"
      aria-label={`Chat dengan ${peerName}`}
      className="animate-vucall-slide-in pointer-events-auto absolute right-0 top-0 z-30 flex h-full w-full max-w-[100vw] flex-col border-l border-white/10 bg-black/80 backdrop-blur-xl sm:w-[360px]"
    >
      <header className="flex items-center gap-2.5 border-b border-white/10 px-3 py-2.5">
        <Avatar name={peerName} size="sm" showPresence={false} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] font-semibold text-white">{peerName}</h2>
          <p className="flex items-center gap-1 text-xs text-white/50">
            <Lock className="size-3" aria-hidden="true" /> Chat terenkripsi end-to-end
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Tutup chat"
          className="flex size-9 items-center justify-center rounded-full text-[#2d88ff] transition hover:bg-white/10"
        >
          <X className="size-5" aria-hidden="true" />
        </button>
      </header>

      <div className="scrollbar-thin flex flex-1 flex-col overflow-y-auto px-3 py-3">
        {messages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <Avatar name={peerName} size="lg" showPresence={false} />
            <p className="mt-3 font-medium text-white">{peerName}</p>
            <p className="mt-1 text-sm leading-5 text-white/50">
              Pesan di panggilan ini terenkripsi dan juga muncul di percakapan kalian.
            </p>
          </div>
        ) : (
          messages.map((message, index) => {
            const previous = messages[index - 1]
            const next = messages[index + 1]
            const startsGroup =
              !previous || previous.from !== message.from || message.ts - previous.ts > 300_000
            const endsGroup =
              !next || next.from !== message.from || next.ts - message.ts > 300_000
            return (
              <ChatBubble
                key={message.id}
                message={message}
                startsGroup={startsGroup}
                endsGroup={endsGroup}
              />
            )
          })
        )}
        <div ref={bottomRef} aria-hidden="true" />
      </div>

      {showEmoji ? (
        <div className="mx-3 mb-2 flex flex-wrap gap-1 rounded-3xl bg-[#242526] p-2 ring-1 ring-white/10">
          {EMOJI.map((emoji) => (
            <button
              key={emoji}
              type="button"
              aria-label={`Sisipkan ${emoji}`}
              onClick={() => setText((value) => value + emoji)}
              className="flex size-10 items-center justify-center rounded-full text-2xl hover:bg-white/10"
            >
              {emoji}
            </button>
          ))}
        </div>
      ) : null}

      <form onSubmit={submit} className="flex items-end gap-1 border-t border-white/10 p-2.5">
        <label className="flex min-h-10 flex-1 items-end rounded-[22px] bg-[#3a3b3c] pl-4 pr-1">
          <span className="sr-only">Ketik pesan</span>
          <input
            type="text"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="Aa"
            autoComplete="off"
            className="min-w-0 flex-1 bg-transparent py-2.5 text-[15px] text-white outline-none placeholder:text-white/45"
          />
          <button
            type="button"
            aria-label="Emoji"
            aria-pressed={showEmoji}
            onClick={() => setShowEmoji((value) => !value)}
            className="mb-0.5 flex size-9 items-center justify-center rounded-full text-[#2d88ff] hover:bg-white/10"
          >
            <Smile className="size-6" aria-hidden="true" />
          </button>
        </label>
        {text.trim() ? (
          <button
            type="submit"
            aria-label="Kirim pesan"
            className="flex size-10 items-center justify-center rounded-full text-[#0084ff] hover:bg-white/10"
          >
            <SendHorizontal className="size-6 fill-current" aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            aria-label="Kirim suka"
            onClick={() => onSend('👍')}
            className="flex size-10 items-center justify-center rounded-full text-[#0084ff] hover:bg-white/10"
          >
            <ThumbsUp className="size-6 fill-current" aria-hidden="true" />
          </button>
        )}
      </form>
    </div>
  )
}

function ChatBubble({
  message,
  startsGroup,
  endsGroup,
}: {
  message: ChatMessage
  startsGroup: boolean
  endsGroup: boolean
}) {
  if (message.from === 'system') {
    return (
      <div className="flex justify-center py-2">
        <span className="rounded-full bg-white/5 px-3 py-1 text-center text-xs text-white/60">
          {message.text}
        </span>
      </div>
    )
  }
  const mine = message.from === 'me'
  return (
    <div className={cn('flex flex-col', mine ? 'items-end' : 'items-start', startsGroup ? 'mt-3' : 'mt-0.5')}>
      <div
        title={formatMessageTime(message.ts)}
        className={cn(
          'max-w-[80%] whitespace-pre-wrap break-words px-3.5 py-2 text-[15px] leading-[1.35] text-white',
          mine ? 'bg-[#0084ff]' : 'bg-[#3a3b3c]',
          startsGroup && endsGroup && 'rounded-[20px]',
          startsGroup && !endsGroup && (mine ? 'rounded-[20px] rounded-br-md' : 'rounded-[20px] rounded-bl-md'),
          !startsGroup && !endsGroup && (mine ? 'rounded-[20px] rounded-r-md' : 'rounded-[20px] rounded-l-md'),
          !startsGroup && endsGroup && (mine ? 'rounded-[20px] rounded-tr-md' : 'rounded-[20px] rounded-tl-md'),
        )}
      >
        {message.text}
      </div>
      {endsGroup ? (
        <span className="mt-1 text-[11px] text-white/35">{formatMessageTime(message.ts)}</span>
      ) : null}
    </div>
  )
}

export default ChatPanel
