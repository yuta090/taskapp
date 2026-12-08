import type { QueryClient } from '@tanstack/react-query'

/**
 * 取引先とプロジェクトの結びつきで、フックのインスタンスをまたいで持つ状態（QueryClient ごと）。
 * 別の CRM ページへ行ってフックが作り直されても消えない。React には依存しない（useSyncExternalStore から読む）
 */

type Listener = () => void

/** 応答待ちの結び付け: 結びつきの id → 結ぶプロジェクトの id */
export type PendingLinks = ReadonlyMap<string, string>
const NO_PENDING: PendingLinks = new Map()

interface Store {
  listeners: Set<Listener>
  /** 取引先（space と取引先の組）ごとの、INSERT の応答をまだ処理し終えていない結び付け */
  pending: Map<string, PendingLinks>
  /** 作ったかどうか分からない失敗のあと、候補の確認が済んでいない userId */
  checking: Set<string>
  /** 確認の取得（fetchQuery）が通信中の userId */
  running: Set<string>
}

const stores = new WeakMap<QueryClient, Store>()

function storeOf(queryClient: QueryClient): Store {
  let store = stores.get(queryClient)
  if (!store) {
    store = { listeners: new Set(), pending: new Map(), checking: new Set(), running: new Set() }
    stores.set(queryClient, store)
  }
  return store
}

function emit(store: Store) {
  for (const l of [...store.listeners]) l()
}

export function subscribeAccountProjectsStore(queryClient: QueryClient, listener: Listener): () => void {
  const store = storeOf(queryClient)
  store.listeners.add(listener)
  return () => {
    store.listeners.delete(listener)
  }
}

const pendingKey = (spaceId: string, accountId: string) => `${spaceId}:${accountId}`

/** 取引先の応答待ちの結び付け（変わるたびに別の Map を返す。変わらない間は同じ値） */
export function getPendingLinks(queryClient: QueryClient, spaceId: string, accountId: string): PendingLinks {
  return storeOf(queryClient).pending.get(pendingKey(spaceId, accountId)) ?? NO_PENDING
}

/** 応答待ちを始める。戻り値は、応答を処理し終えたときに呼ぶ解除 */
export function beginPendingLink(queryClient: QueryClient, spaceId: string, accountId: string, linkId: string, projectSpaceId: string): () => void {
  const store = storeOf(queryClient)
  const key = pendingKey(spaceId, accountId)
  store.pending.set(key, new Map([...(store.pending.get(key) ?? NO_PENDING), [linkId, projectSpaceId]]))
  emit(store)
  return () => {
    const next = new Map(store.pending.get(key) ?? NO_PENDING)
    next.delete(linkId)
    if (next.size === 0) store.pending.delete(key)
    else store.pending.set(key, next)
    emit(store)
  }
}

/** この結びつき（id・プロジェクト）が、応答待ちの結び付けに当たるか。一覧の行の印には頼らない */
export function isPendingLink(pending: PendingLinks, linkId: string, projectSpaceId: string): boolean {
  if (pending.size === 0) return false
  if (pending.has(linkId)) return true
  for (const p of pending.values()) if (p === projectSpaceId) return true
  return false
}

/** 候補（space の一覧）の確認が済んでいないか */
export function isCheckingCandidates(queryClient: QueryClient, userId: string | null | undefined): boolean {
  return !!userId && storeOf(queryClient).checking.has(userId)
}

/** 確認を始める（確認の取得が通信中の扱いにもする） */
export function beginCandidateCheck(queryClient: QueryClient, userId: string): void {
  const store = storeOf(queryClient)
  store.running.add(userId)
  if (!store.checking.has(userId)) {
    store.checking.add(userId)
    emit(store)
  }
}

/** 確認の取得を始めてよいか（通信中でなければ true）。true を返したら通信中の扱いにする */
export function claimCandidateFetch(queryClient: QueryClient, userId: string): boolean {
  const store = storeOf(queryClient)
  if (store.running.has(userId)) return false
  store.running.add(userId)
  return true
}

/** 確認の取得が終わった（成功なら確認も済み。失敗なら確認は残る） */
export function endCandidateFetch(queryClient: QueryClient, userId: string, succeeded: boolean): void {
  const store = storeOf(queryClient)
  store.running.delete(userId)
  if (succeeded && store.checking.delete(userId)) emit(store)
}
