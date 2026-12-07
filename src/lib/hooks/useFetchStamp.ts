'use client'

import { useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { getFetchTracker } from '@/lib/crm/fetchTracker'

/**
 * 確認のきっかけの通し番号（stamp）。triggerKey が変わった最初の描画で読み直す（null の間は読み直さない）。
 * 描画の時点で読むので、そのあと同じ画面の副作用（LeftNav など）で始まる取得は「きっかけより後」になる
 */
export function useFetchStamp(queryClient: QueryClient, triggerKey: string | null): number {
  const tracker = getFetchTracker(queryClient)
  const [state, setState] = useState<{ key: string | null; stamp: number }>(() => ({ key: triggerKey, stamp: tracker.seq() }))
  if (state.key !== triggerKey) setState({ key: triggerKey, stamp: tracker.seq() })
  return state.stamp
}
