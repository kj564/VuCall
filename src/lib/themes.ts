'use client'

/** Tema percakapan personal (pola Messenger, palet VuCall sendiri). */
export type ConversationThemeId =
  | 'blue'
  | 'purple'
  | 'pink'
  | 'green'
  | 'orange'
  | 'teal'
  | 'red'
  | 'mono'

export type ConversationTheme = {
  id: ConversationThemeId
  label: string
  /** Gradien bubble pesan sendiri. */
  bubble: string
  /** Warna aksen ikon/emoji cepat. */
  accent: string
  /** Swatch untuk pemilih tema. */
  swatch: string
}

export const CONVERSATION_THEMES: ConversationTheme[] = [
  {
    id: 'blue',
    label: 'Biru',
    bubble: 'linear-gradient(135deg, #0084ff, #0066d6)',
    accent: '#2d88ff',
    swatch: 'linear-gradient(135deg, #0084ff, #7b2ff7)',
  },
  {
    id: 'purple',
    label: 'Ungu',
    bubble: 'linear-gradient(135deg, #7b2ff7, #5b21b6)',
    accent: '#a970ff',
    swatch: 'linear-gradient(135deg, #7b2ff7, #f107a3)',
  },
  {
    id: 'pink',
    label: 'Merah muda',
    bubble: 'linear-gradient(135deg, #f107a3, #c2187a)',
    accent: '#ff5cb8',
    swatch: 'linear-gradient(135deg, #f107a3, #ff8a5c)',
  },
  {
    id: 'green',
    label: 'Hijau',
    bubble: 'linear-gradient(135deg, #0f9d58, #087f45)',
    accent: '#31c77a',
    swatch: 'linear-gradient(135deg, #00d084, #0f9d58)',
  },
  {
    id: 'orange',
    label: 'Oranye',
    bubble: 'linear-gradient(135deg, #f59e0b, #ea580c)',
    accent: '#ffb020',
    swatch: 'linear-gradient(135deg, #f59e0b, #ef4444)',
  },
  {
    id: 'teal',
    label: 'Toska',
    bubble: 'linear-gradient(135deg, #06b6d4, #0284c7)',
    accent: '#22d3ee',
    swatch: 'linear-gradient(135deg, #06b6d4, #3b82f6)',
  },
  {
    id: 'red',
    label: 'Merah',
    bubble: 'linear-gradient(135deg, #f02849, #c81e3a)',
    accent: '#ff5c7a',
    swatch: 'linear-gradient(135deg, #f02849, #f5533d)',
  },
  {
    id: 'mono',
    label: 'Mono',
    bubble: 'linear-gradient(135deg, #4e4f50, #3a3b3c)',
    accent: '#e4e6eb',
    swatch: 'linear-gradient(135deg, #65676b, #242526)',
  },
]

export function themeById(id: string | null | undefined): ConversationTheme {
  return CONVERSATION_THEMES.find((theme) => theme.id === id) ?? CONVERSATION_THEMES[0]
}

export const QUICK_EMOJI_CHOICES = ['👍', '❤️', '🥰', '😂', '🔥', '🎉', '🙏', '😮']
