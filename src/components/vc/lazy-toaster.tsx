'use client'

import * as React from 'react'

const Toaster = React.lazy(() =>
  import('@/hooks/use-toast').then((module) => ({ default: module.Toaster })),
)

export function LazyToaster() {
  return (
    <React.Suspense fallback={null}>
      <Toaster />
    </React.Suspense>
  )
}
