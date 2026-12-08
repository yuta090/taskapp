/**
 * 「基準時刻（epoch）以後に始まった取得の成功」だけを確認として認めるための道具。
 * epoch は、開いた・フォーカス復帰・復元完了・読み直し・対象の組み合わせが変わった、のどれでも進める（通し番号の値）。
 * 手元の値が新しくても、別の画面（LeftNav など）が先に始めた取得は、epoch より前の状態を読んでいる。
 * 取得の開始と終了を QueryCache から見て、epoch より後に始まった取得かを調べる。
 * - きっかけより前に始まった取得が進行中なら、取り消して取り直す
 * - きっかけより後に始まった取得が進行中なら、新しく送らず、その結果を待つ（同じ取得を 2 回送らない）
 * 番号は、queryFn が実際に実行された時点で振る（fetchStatus が fetching になった時点）。
 * オフラインで止まっている（paused）間は番号なし。再接続で動き出したときに振る
 * （オフラインの間は queryFn が実行されないので、オフラインになったあとに振られた番号は必ず再接続後の通信）。
 * React に依存しない（QueryClient だけに依存する）。
 */
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isCancelledError, type QueryClient, type QueryKey, type QueryObserverResult, type RefetchOptions } from '@tanstack/react-query'

/** 最後に終わった取得（成功・失敗）。取り消された取得・setQueryData・復元は入らない */
export interface SettledFetch {
  /** その取得が始まったときの通し番号 */
  start: number
  ok: boolean
  /** 成功した時点の値（失敗なら undefined） */
  data: unknown
}

export interface FetchTracker {
  /** いまの通し番号（取得が始まるたびに 1 増える）。基準時刻（epoch）はこの値を読んで決める */
  seq(): number
  /** この query の最後の取得が、epoch より後に始まったか（見ていない取得は「前」とみなす） */
  startedAfter(queryHash: string, epoch: number): boolean
  /** この query で最後に終わった取得。epoch より後に始まったものだけを確認として使う */
  settled(queryHash: string): SettledFetch | undefined
  /** 取得が終わるたびに呼ばれる（React の購読用） */
  subscribe(listener: () => void): () => void
}

/**
 * 追跡するのは、確認に使う権限（mine）・プロジェクト情報（crossSpaces）・LeftNav が読む対応表（組織・プロジェクトごと）のキーだけ
 * （ほかの query の結果は持たない）
 */
function isTrackedKey(queryKey: QueryKey): boolean {
  return (
    queryKey[0] === 'crm' &&
    ((queryKey[1] === 'access' && queryKey[2] === 'mine') ||
      queryKey[1] === crmQueryKeys.crossSpacesAll[1] ||
      queryKey[1] === crmQueryKeys.accountProjectsByOrg('')[1])
  )
}

const trackers = new WeakMap<QueryClient, FetchTracker>()

/** QueryClient ごとに 1 つ。最初に呼んだときから、取得の開始と終了を見る */
export function getFetchTracker(queryClient: QueryClient): FetchTracker {
  const found = trackers.get(queryClient)
  if (found) return found
  let seq = 0
  const startedAt = new Map<string, number>()
  const settled = new Map<string, SettledFetch>()
  const listeners = new Set<() => void>()
  queryClient.getQueryCache().subscribe((event) => {
    // キャッシュから消えた query（clear・gc）は、開始番号も結果も捨てる
    if (event.type === 'removed') {
      const hash = event.query.queryHash
      startedAt.delete(hash)
      if (settled.delete(hash)) listeners.forEach((l) => l())
      return
    }
    if (event.type !== 'updated' || !isTrackedKey(event.query.queryKey)) return
    const hash = event.query.queryHash
    const action = event.action
    if (action.type === 'fetch') {
      // オフラインで始めた取得は paused から始まる。まだ queryFn は動いていないので番号を振らず、前の番号も捨てる
      if (event.query.state.fetchStatus === 'fetching') startedAt.set(hash, ++seq)
      else startedAt.delete(hash)
      return
    }
    // 止まっていた取得が再開した（queryFn が実行される）
    if (action.type === 'continue') {
      startedAt.set(hash, ++seq)
      return
    }
    // 取得は 1 つの query で重ならない。終わった取得は、直前に始まったもの
    if (action.type === 'success' && !action.manual) settled.set(hash, { start: startedAt.get(hash) ?? 0, ok: true, data: event.query.state.data })
    // 取り消し（revert）は error の形で届く。取り消された取得の結果は確認にも失敗にも数えない
    else if (action.type === 'error' && !isCancelledError(action.error)) settled.set(hash, { start: startedAt.get(hash) ?? 0, ok: false, data: undefined })
    else return
    listeners.forEach((l) => l())
  })
  const tracker: FetchTracker = {
    seq: () => seq,
    startedAfter: (queryHash, epoch) => (startedAt.get(queryHash) ?? 0) > epoch,
    settled: (queryHash) => settled.get(queryHash),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  trackers.set(queryClient, tracker)
  return tracker
}

/**
 * epoch より後に始まった取得を起こす。
 * 進行中の取得が epoch より前に始まったものなら取り消してから取り直す。後に始まったものなら、新しく送らずそれに相乗りする。
 * 止まっていて、epoch より後に始まった取得の結果（成功・失敗）がすでにあるなら、何も送らない（undefined を返す）。
 */
export async function refetchAfter<T = unknown>(
  queryClient: QueryClient,
  queryKey: QueryKey,
  epoch: number,
  refetch: (options: RefetchOptions) => Promise<QueryObserverResult<T>>
): Promise<QueryObserverResult<T> | undefined> {
  const query = queryClient.getQueryCache().find({ queryKey, exact: true })
  // 止まっていて、epoch より後に始まった取得がもう終わっている（成功・失敗どちらでも）なら、その結果を判定に使い、再送しない
  // （再接続の直後に LeftNav などが始めた取得が、横断画面の effect より先に終わることがある）
  if (query && query.state.fetchStatus === 'idle') {
    const done = getFetchTracker(queryClient).settled(query.queryHash)
    if (done && done.start > epoch) return undefined
  }
  if (query && query.state.fetchStatus !== 'idle') {
    // オフラインで止まっている取得は、まだ queryFn が動いていない（再開後に最新の状態を読む）ので、取り消さずに相乗りする
    if (query.state.fetchStatus === 'paused') return refetch({ cancelRefetch: false })
    if (getFetchTracker(queryClient).startedAfter(query.queryHash, epoch)) return refetch({ cancelRefetch: false })
    // 手元の値が無い取得は cancelRefetch では取り消せないので、先に取り消す
    await queryClient.cancelQueries({ queryKey, exact: true })
  }
  return refetch({ cancelRefetch: true })
}
