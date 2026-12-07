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
  /**
   * この query の最後に成功した取得（setQueryData・復元は含まない）が、stamp より後に始まったか。
   * 手元の値が「きっかけのあとにサーバーから取れた値」かどうかを決める
   */
  succeededAfter(queryHash: string, stamp: number): boolean
}

const trackers = new WeakMap<QueryClient, FetchTracker>()

/** QueryClient ごとに 1 つ。最初に呼んだときから、取得の開始を見る */
export function getFetchTracker(queryClient: QueryClient): FetchTracker {
  const found = trackers.get(queryClient)
  if (found) return found
  let seq = 0
  const startedAt = new Map<string, number>()
  const succeededStartedAt = new Map<string, number>()
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return
    const hash = event.query.queryHash
    if (event.action.type === 'fetch') startedAt.set(hash, ++seq)
    // 取得は 1 つの query で重ならない。成功は、直前に始まった取得のもの（manual は setQueryData の書き込み）
    else if (event.action.type === 'success' && !event.action.manual) succeededStartedAt.set(hash, startedAt.get(hash) ?? 0)
  })
  const tracker: FetchTracker = {
    seq: () => seq,
    startedAfter: (queryHash, stamp) => (startedAt.get(queryHash) ?? 0) > stamp,
    succeededAfter: (queryHash, stamp) => (succeededStartedAt.get(queryHash) ?? 0) > stamp,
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
