'use client'

import * as React from 'react'

/**
 * Router mungil VuCall: aplikasi ini satu halaman statis dengan query
 * (?room=, ?chat=). Memakai history API langsung membuang kode
 * next/navigation dari initial load tanpa mengubah perilaku back/forward.
 */
export function navigate(url: string) {
  const basePath = process.env.NEXT_PUBLIC_BASE_PATH || ''
  const target =
    url.startsWith('/') && basePath && url !== basePath && !url.startsWith(`${basePath}/`)
      ? `${basePath}${url}`
      : url
  window.history.pushState(null, '', target)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function useSearchParamsState(startEmpty = false): URLSearchParams {
  const [search, setSearch] = React.useState(() =>
    startEmpty || typeof window === 'undefined' ? '' : window.location.search,
  )
  React.useEffect(() => {
    const update = () => setSearch(window.location.search)
    update()
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [])
  return React.useMemo(() => new URLSearchParams(search), [search])
}
