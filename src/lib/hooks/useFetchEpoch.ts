'use client'

import { useCallback, useState, useSyncExternalStore } from 'react'
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { getFetchTracker, type SettledFetch } from '@/lib/crm/fetchTracker'

/**
 * 基準時刻（epoch）。取得の通し番号（fetchTracker の seq）の値で、これより後に始まった取得の成功だけを確認として使う。
 * - triggerKey が変わった最初の描画で進める（開いた・復元完了・読み直し・対象の組み合わせが変わった）。描画の時点で読むので、
 *   そのあと同じ画面の副作用（LeftNav など）で始まる取得は「epoch より後」になる
 * - advance() でも進める（フォーカス復帰など、描画と関係ないきっかけ）
 */
export function useFetchEpoch(queryClient: QueryClient, triggerKey: string | null): { epoch: number; advance: () => void } {
  const tracker = getFetchTracker(queryClient)
  const [state, setState] = useState<{ key: string | null; epoch: number }>(() => ({ key: triggerKey, epoch: tracker.seq() }))
  if (state.key !== triggerKey) setState({ key: triggerKey, epoch: tracker.seq() })
  const advance = useCallback(() => {
    const epoch = tracker.seq()
    setState((prev) => ({ key: prev.key, epoch }))
  }, [tracker])
  return { epoch: state.epoch, advance }
}

/** この query で最後に終わった取得（成功・失敗）。終わるたびに再描画する。取り消し・setQueryData・復元は入らない */
export function useSettledFetch(queryClient: QueryClient, queryKey: QueryKey): SettledFetch | undefined {
  const tracker = getFetchTracker(queryClient)
  const hash = hashKey(queryKey)
  return useSyncExternalStore(
    tracker.subscribe,
    () => tracker.settled(hash),
    () => undefined
  )
}
