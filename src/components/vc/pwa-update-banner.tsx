'use client'

import '@/app/lazy.css'

/** Banner update PWA; chunk lazy, hanya dimuat saat versi baru menunggu. */
export function PwaUpdateBanner({
  onDismiss,
  onReload,
}: {
  onDismiss: () => void
  onReload: () => void
}) {
  return (
    <div
      role="status"
      className="vox-banner-in fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-[60] mx-auto flex max-w-md items-center gap-3 rounded-[24px] bg-[#242526] p-3 pl-4 text-white shadow-2xl ring-1 ring-white/10"
    >
      <p className="min-w-0 flex-1 text-sm leading-5">Versi baru VuCall tersedia.</p>
      <button
        type="button"
        onClick={onDismiss}
        className="min-h-11 shrink-0 rounded-full px-3 text-sm font-medium text-white/70 transition hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
      >
        Nanti
      </button>
      <button
        type="button"
        onClick={onReload}
        className="min-h-11 shrink-0 rounded-full bg-[#0084ff] px-4 text-sm font-semibold text-white transition hover:bg-[#0073e6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
      >
        Muat ulang
      </button>
    </div>
  )
}
