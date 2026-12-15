'use client'

import * as React from 'react'
import { cn } from '@/lib/utils'
import { isOnline } from '@/lib/chat'
import { avatarUrl, type ApiUser } from '@/lib/api'

const GRADIENTS = [
  'from-[#0084ff] to-[#7b2ff7]',
  'from-[#00a2ff] to-[#00d084]',
  'from-[#f02849] to-[#f5533d]',
  'from-[#7b2ff7] to-[#f107a3]',
  'from-[#0f9d58] to-[#0084ff]',
  'from-[#f59e0b] to-[#ef4444]',
  'from-[#06b6d4] to-[#3b82f6]',
]

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
  return name.trim().slice(0, 2).toUpperCase() || 'VC'
}

export function gradientFor(seed: string): string {
  let hash = 0
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return GRADIENTS[hash % GRADIENTS.length]
}

export function Avatar({
  user,
  name,
  size = 'md',
  showPresence = true,
  className,
}: {
  user?: Pick<ApiUser, 'id' | 'displayName' | 'lastSeenAt' | 'avatarUpdatedAt'> | null
  name?: string
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl'
  showPresence?: boolean
  className?: string
}) {
  const displayName = name || user?.displayName || 'VuCall'
  const [photoFailed, setPhotoFailed] = React.useState(false)
  const photo = user && !photoFailed ? avatarUrl(user) : null
  const seed = user?.id || displayName
  const online = isOnline(user?.lastSeenAt)
  const sizes = {
    xs: 'size-7 text-[10px]',
    sm: 'size-10 text-xs',
    md: 'size-14 text-base',
    lg: 'size-16 text-lg',
    xl: 'size-24 text-3xl',
  }
  const dotSizes = {
    xs: 'size-2 border',
    sm: 'size-3 border-2',
    md: 'size-3.5 border-[3px]',
    lg: 'size-4 border-[3px]',
    xl: 'size-6 border-4',
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative flex shrink-0 select-none items-center justify-center rounded-full bg-gradient-to-br font-bold text-white',
        gradientFor(seed),
        sizes[size],
        className,
      )}
    >
      {photo ? (
        // Foto profil publik kecil dari Worker; fallback inisial bila gagal.
        <img
          src={photo}
          alt=""
          className="absolute inset-0 size-full rounded-full object-cover"
          loading="lazy"
          onError={() => setPhotoFailed(true)}
        />
      ) : (
        initials(displayName)
      )}
      {showPresence && online ? (
        <span
          className={cn(
            'absolute bottom-0 right-0 rounded-full border-black bg-[#31a24c]',
            dotSizes[size],
          )}
        />
      ) : null}
    </span>
  )
}

export function IconButton({
  label,
  children,
  onClick,
  className,
  disabled,
  pressed,
  autoFocus,
}: {
  label: string
  children: React.ReactNode
  onClick?: () => void
  className?: string
  disabled?: boolean
  pressed?: boolean
  autoFocus?: boolean
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      disabled={disabled}
      autoFocus={autoFocus}
      onClick={onClick}
      className={cn(
        'vox-press flex size-11 shrink-0 items-center justify-center rounded-full text-[#2d88ff] hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0084ff] disabled:cursor-not-allowed disabled:opacity-35',
        className,
      )}
    >
      {children}
    </button>
  )
}

export function TypingDots() {
  return (
    <span className="flex items-center gap-1" role="status" aria-label="Sedang mengetik">
      {[0, 1, 2].map((index) => (
        <span
          key={index}
          className="vox-typing-dot size-2 rounded-full bg-white/70"
          style={{ animationDelay: `${index * 140}ms` }}
        />
      ))}
    </span>
  )
}
