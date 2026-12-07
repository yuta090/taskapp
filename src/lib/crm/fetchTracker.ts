/**
 * 「確認のきっかけ（画面を開いた・フォーカス復帰・復元完了）より後に始まった取得」だけを確認として認めるための道具。
 * 手元の値が新しくても、別の画面（LeftNav など）が先に始めた取得は、きっかけより前の状態を読んでいる。
 * 取得の開始を QueryCache から見て、きっかけの時点の通し番号（stamp）より後に始まったかを調べる。
 * - きっかけより前に始まった取得が進行中なら、取り消して取り直す
 * - きっかけより後に始まった取得が進行中なら、新しく送らず、その結果を待つ（同じ取得を 2 回送らない）
 * React に依存しない（QueryClient だけに依存する）。
 */
import type { QueryClient, QueryKey, QueryObserverResult, RefetchOptions } from '@tanstack/react-query'

export interface FetchTracker {
  /** いまの通し番号（取得が始まるたびに 1 増える）。きっかけの時点で読み、stamp にする */
  seq(): number
  /** この query の最後の取得が、stamp より後に始まったか（見ていない取得は「前」とみなす） */
  startedAfter(queryHash: string, stamp: number): boolean
}

const trackers = new WeakMap<QueryClient, FetchTracker>()

/** QueryClient ごとに 1 つ。最初に呼んだときから、取得の開始を見る */
export function getFetchTracker(queryClient: QueryClient): FetchTracker {
  const found = trackers.get(queryClient)
  if (found) return found
  let seq = 0
  const startedAt = new Map<string, number>()
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type === 'updated' && event.action.type === 'fetch') startedAt.set(event.query.queryHash, ++seq)
  })
  const tracker: FetchTracker = {
    seq: () => seq,
    startedAfter: (queryHash, stamp) => (startedAt.get(queryHash) ?? 0) > stamp,
  }
  trackers.set(queryClient, tracker)
  return tracker
}

/**
 * きっかけ（stamp）より後に始まった取得の結果を返す。
 * 進行中の取得が stamp より前に始まったものなら取り消してから取り直す。後に始まったものなら、それを待つ。
 */
export async function refetchAfter<T = unknown>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  stamp: number,
  refetch: (options: RefetchOptions) => Promise<QueryObserverResult<T>>
): Promise<QueryObserverResult<T>> {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true })
  if (query?.state.fetchStatus === 'fetching') {
    if (getFetchTracker(queryClient).startedAfter(query.queryHash, stamp)) return refetch({ cancelRefetch: false })
    // 手元の値が無い取得は cancelRefetch では取り消せないので、先に取り消す
    await queryClient.cancelQueries({ queryKey, exact: true })
  }
  return refetch({ cancelRefetch: true })
}
