'use client'

import * as React from 'react'
import { X } from 'lucide-react'

export type ToastInput = {
  title?: React.ReactNode
  description?: React.ReactNode
}

type ToastItem = ToastInput & { id: number }

let nextId = 1
let currentToast: ToastItem | null = null
let dismissTimer: ReturnType<typeof setTimeout> | null = null
const listeners = new Set<(toast: ToastItem | null) => void>()

function publish(toast: ToastItem | null) {
  currentToast = toast
  listeners.forEach((listener) => listener(toast))
}

export function toast(input: ToastInput) {
  if (dismissTimer) clearTimeout(dismissTimer)
  const item = { ...input, id: nextId++ }
  publish(item)
  dismissTimer = setTimeout(() => publish(null), 4200)
  return {
    id: item.id,
    dismiss: () => publish(null),
  }
}

export function useToast() {
  return { toast }
}

/** Minimal one-at-a-time toast, replacing the former Radix/shadcn stack. */
export function Toaster() {
  const [item, setItem] = React.useState<ToastItem | null>(currentToast)

  React.useEffect(() => {
    listeners.add(setItem)
    return () => {
      listeners.delete(setItem)
    }
  }, [])

  if (!item) return null

  return (
    <div
      role="status"
      aria-live="polite"
      className="animate-vucall-pop-in fixed bottom-5 left-1/2 z-[100] flex w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 items-start gap-3 rounded-2xl bg-[#242526] px-4 py-3 text-white shadow-2xl ring-1 ring-white/10"
    >
      <div className="min-w-0 flex-1">
        {item.title ? <p className="text-sm font-semibold leading-5">{item.title}</p> : null}
        {item.description ? (
          <p className="mt-0.5 text-sm leading-5 text-white/70">{item.description}</p>
        ) : null}
      </div>
      <button
        type="button"
        aria-label="Tutup pemberitahuan"
        onClick={() => publish(null)}
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-white/70 transition hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff]"
      >
        <X className="size-4" aria-hidden="true" />
      </button>
    </div>
  )
}
