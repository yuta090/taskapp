import type { QueryClient } from '@tanstack/react-query'
import type { SettledFetch } from '@/lib/crm/fetchTracker'
import type { CrmAccountProject } from '@/types/database'

/**
 * 取引先とプロジェクトの結びつきで、フックのインスタンスをまたいで持つ状態（QueryClient ごと）。
 * 別の CRM ページへ行ってフックが作り直されても消えない。React には依存しない（useSyncExternalStore から読む）
 */

type Listener = () => void

/** 応答待ちの結び付け: 結びつきの id → 結ぶプロジェクトの id */
export type PendingLinks = ReadonlyMap<string, string>
const NO_PENDING: PendingLinks = new Map()

/** 応答待ちの行（楽観行）: 結びつきの id → 行。取得結果とは別に持ち、画面は取得結果に足して出す */
export type PendingRows = ReadonlyMap<string, CrmAccountProject>
const NO_PENDING_ROWS: PendingRows = new Map()

interface Store {
  listeners: Set<Listener>
  /** 取引先（space と取引先の組）ごとの、INSERT の応答をまだ処理し終えていない結び付け */
  pending: Map<string, PendingLinks>
  /** 取引先ごとの、応答待ちの行（pending と同じ組。行を渡された結び付けだけ） */
  pendingRows: Map<string, PendingRows>
  /** 取引先（space と取引先の組）× プロジェクトごとの、応答待ちの INSERT の結果（成功で解決・失敗で拒否）。同じ組の 2 本目の呼び出しは、これを待って同じ結果を返す */
  pendingResults: Map<string, Map<string, Promise<void>>>
  /** 作ったかどうか分からない失敗のあと、候補の確認が済んでいない userId */
  checking: Set<string>
  /** 確認の取得（fetchQuery）が通信中の userId */
  running: Set<string>
  /** 確認の取得が失敗して止まっている userId（確認は残っている。やり直す操作を出す） */
  failed: Set<string>
  /** userId ごとの確認の回（beginCandidateCheck のたびに増える）。確認の開始後に始まった取得かを見分ける */
  checkEpoch: Map<string, number>
  /** 候補の取得（query hash）が始まったときの確認の回。確認中に始まったものだけ入る */
  fetchStartEpoch: Map<string, number>
  /** 候補の取得の監視を始めたか */
  watching: boolean
  /** userId ごとの確認の世代（確認を始めるたびに増える）。古い世代の取得の終わりでは解除しない */
  generation: Map<string, number>
  /** 進行中の作成（userId × 営業 space × 取引先）。応答を処理し終えるまで残る */
  creating: Map<string, Promise<unknown>>
  /** 作れたが結べなかったプロジェクト（userId × 営業 space × 取引先）。結び直しに成功するまで残る */
  unlinked: Map<string, UnlinkedProject>
  /** 自分の権限を変えた space（営業 space の id）。確認し直しが成功するまで LeftNav は取引先の行を伏せる。変わるたびに別の Map */
  selfAccess: ReadonlyMap<string, SelfAccessHold>
}

/** 作れたが結べなかったプロジェクト（結び直しの元） */
export interface UnlinkedProject {
  id: string
  name: string
}

/** pending: 変更の応答待ちの数。epoch: 変更が終わった時点の取得の通し番号（これより後に始まった成功の取得で確認し直せたことになる） */
export interface SelfAccessHold {
  pending: number
  epoch: number
}
const NO_HOLDS: ReadonlyMap<string, SelfAccessHold> = new Map()

const stores = new WeakMap<QueryClient, Store>()

function storeOf(queryClient: QueryClient): Store {
  let store = stores.get(queryClient)
  if (!store) {
    store = {
      listeners: new Set(),
      pending: new Map(),
      pendingRows: new Map(),
      pendingResults: new Map(),
      checking: new Set(),
      running: new Set(),
      failed: new Set(),
      checkEpoch: new Map(),
      fetchStartEpoch: new Map(),
      watching: false,
      generation: new Map(),
      creating: new Map(),
      unlinked: new Map(),
      selfAccess: NO_HOLDS,
    }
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

/** 取引先の応答待ちの行（変わるたびに別の Map を返す。変わらない間は同じ値） */
export function getPendingRows(queryClient: QueryClient, spaceId: string, accountId: string): PendingRows {
  return storeOf(queryClient).pendingRows.get(pendingKey(spaceId, accountId)) ?? NO_PENDING_ROWS
}

/** 応答待ちを始める。row（楽観行）を渡すと、取得結果とは別に持つ。戻り値は、応答を処理し終えたときに呼ぶ解除 */
export function beginPendingLink(
  queryClient: QueryClient,
  spaceId: string,
  accountId: string,
  linkId: string,
  projectSpaceId: string,
  row?: CrmAccountProject
): () => void {
  const store = storeOf(queryClient)
  const key = pendingKey(spaceId, accountId)
  store.pending.set(key, new Map([...(store.pending.get(key) ?? NO_PENDING), [linkId, projectSpaceId]]))
  if (row) store.pendingRows.set(key, new Map([...(store.pendingRows.get(key) ?? NO_PENDING_ROWS), [linkId, row]]))
  emit(store)
  return () => {
    const next = new Map(store.pending.get(key) ?? NO_PENDING)
    next.delete(linkId)
    if (next.size === 0) store.pending.delete(key)
    else store.pending.set(key, next)
    const nextRows = new Map(store.pendingRows.get(key) ?? NO_PENDING_ROWS)
    if (nextRows.delete(linkId)) {
      if (nextRows.size === 0) store.pendingRows.delete(key)
      else store.pendingRows.set(key, nextRows)
    }
    emit(store)
  }
}

/** この組（取引先 × プロジェクト）の応答待ちの INSERT の結果。無ければ null */
export function getPendingLinkResult(queryClient: QueryClient, spaceId: string, accountId: string, projectSpaceId: string): Promise<void> | null {
  return storeOf(queryClient).pendingResults.get(pendingKey(spaceId, accountId))?.get(projectSpaceId) ?? null
}

/** この組の応答待ちの INSERT の結果を置く。戻り値は、応答を処理し終えたときに呼ぶ解除（置いた結果と同じものだけ外す） */
export function setPendingLinkResult(queryClient: QueryClient, spaceId: string, accountId: string, projectSpaceId: string, result: Promise<void>): () => void {
  const store = storeOf(queryClient)
  const key = pendingKey(spaceId, accountId)
  const byProject = store.pendingResults.get(key) ?? new Map<string, Promise<void>>()
  byProject.set(projectSpaceId, result)
  store.pendingResults.set(key, byProject)
  return () => {
    const current = store.pendingResults.get(key)
    if (!current || current.get(projectSpaceId) !== result) return
    current.delete(projectSpaceId)
    if (current.size === 0) store.pendingResults.delete(key)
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

function nextGeneration(store: Store, userId: string): number {
  const gen = (store.generation.get(userId) ?? 0) + 1
  store.generation.set(userId, gen)
  return gen
}

/** 確認の取得が失敗して止まっているか（確認は残っている。やり直す操作を出す） */
export function isCandidatesCheckFailed(queryClient: QueryClient, userId: string | null | undefined): boolean {
  return !!userId && storeOf(queryClient).failed.has(userId)
}

/**
 * 候補の取得（['userSpaces', userId, true]）を見て、確認の開始後に始まった取得が成功したら確認を解除する
 * （確認の取得が失敗したあとも、同じキーの別の取得が成功すれば、開き直さずに解ける）。
 * 手で書き込んだ値（setQueryData・manual な success）・取り消し・確認の開始より前に始まった取得は数えない
 */
function watchCandidateFetches(queryClient: QueryClient, store: Store): void {
  if (store.watching) return
  store.watching = true
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return
    const key = event.query.queryKey
    if (key[0] !== 'userSpaces' || key[2] !== true || typeof key[1] !== 'string') return
    const userId = key[1]
    const hash = event.query.queryHash
    const action = event.action
    // 取得が実際に動き出した時点で、そのときの確認の回を控える（オフラインで止まっている間は、再開したとき）
    if ((action.type === 'fetch' && event.query.state.fetchStatus === 'fetching') || action.type === 'continue') {
      if (store.checking.has(userId)) store.fetchStartEpoch.set(hash, store.checkEpoch.get(userId) ?? 0)
      else store.fetchStartEpoch.delete(hash)
      return
    }
    if (action.type === 'fetch') {
      store.fetchStartEpoch.delete(hash)
      return
    }
    if (action.type !== 'success' || action.manual) return
    const started = store.fetchStartEpoch.get(hash)
    store.fetchStartEpoch.delete(hash)
    if (started === undefined || started !== store.checkEpoch.get(userId) || !store.checking.has(userId)) return
    store.checking.delete(userId)
    store.failed.delete(userId)
    emit(store)
  })
}

/** 確認を始める（確認の取得が通信中の扱いにもする）。戻り値は、この確認の世代 */
export function beginCandidateCheck(queryClient: QueryClient, userId: string): number {
  const store = storeOf(queryClient)
  watchCandidateFetches(queryClient, store)
  store.running.add(userId)
  store.checkEpoch.set(userId, (store.checkEpoch.get(userId) ?? 0) + 1)
  const gen = nextGeneration(store, userId)
  const wasFailed = store.failed.delete(userId)
  if (!store.checking.has(userId)) {
    store.checking.add(userId)
    emit(store)
  } else if (wasFailed) emit(store)
  return gen
}

/** 確認の取得を始めてよいか。通信中なら null。始めてよいときは通信中の扱いにして、新しい世代を返す */
export function claimCandidateFetch(queryClient: QueryClient, userId: string): number | null {
  const store = storeOf(queryClient)
  if (store.running.has(userId)) return null
  watchCandidateFetches(queryClient, store)
  store.running.add(userId)
  if (store.failed.delete(userId)) emit(store)
  return nextGeneration(store, userId)
}

/**
 * 確認の取得が終わった（成功なら確認も済み。失敗なら確認は残り、やり直す操作を出す）。
 * 自分の世代が最新でないなら、あとから始まった確認が引き継いでいるので何もしない（取り消された取得の終わりで解除しない）
 */
export function endCandidateFetch(queryClient: QueryClient, userId: string, generation: number, succeeded: boolean): void {
  const store = storeOf(queryClient)
  if (store.generation.get(userId) !== generation) return
  store.running.delete(userId)
  if (succeeded) {
    const cleared = store.checking.delete(userId)
    const wasFailed = store.failed.delete(userId)
    if (cleared || wasFailed) emit(store)
    return
  }
  if (store.checking.has(userId) && !store.failed.has(userId)) {
    store.failed.add(userId)
    emit(store)
  }
}

const creatingKey = (userId: string, spaceId: string, accountId: string) => `${userId}:${spaceId}:${accountId}`

/** 進行中の作成（無ければ undefined）。フックを作り直しても同じものが返る */
export function getCreatingProject<T>(queryClient: QueryClient, userId: string, spaceId: string, accountId: string): Promise<T> | undefined {
  return storeOf(queryClient).creating.get(creatingKey(userId, spaceId, accountId)) as Promise<T> | undefined
}

/** 作成を進行中として置く。promise が終わったら（成功・失敗とも）外す */
export function trackCreatingProject<T>(queryClient: QueryClient, userId: string, spaceId: string, accountId: string, promise: Promise<T>): Promise<T> {
  const store = storeOf(queryClient)
  const key = creatingKey(userId, spaceId, accountId)
  store.creating.set(key, promise)
  const release = () => {
    if (store.creating.get(key) === promise) store.creating.delete(key)
  }
  promise.then(release, release)
  return promise
}

/** 作れたが結べなかったプロジェクト（無ければ null）。フックを作り直しても同じ値（同じ参照）が返る */
export function getUnlinkedProject(queryClient: QueryClient, userId: string, spaceId: string, accountId: string): UnlinkedProject | null {
  return storeOf(queryClient).unlinked.get(creatingKey(userId, spaceId, accountId)) ?? null
}

/** 作れたが結べなかったプロジェクトを残す（結び直しに成功するまで、同じ取引先で「作る」を通さない） */
export function setUnlinkedProject(queryClient: QueryClient, userId: string, spaceId: string, accountId: string, project: UnlinkedProject): void {
  const store = storeOf(queryClient)
  const key = creatingKey(userId, spaceId, accountId)
  const current = store.unlinked.get(key)
  if (current && current.id === project.id && current.name === project.name) return
  store.unlinked.set(key, { id: project.id, name: project.name })
  emit(store)
}

/** 結べた（または、すでに結んであった）ので消す。別のプロジェクトのものが残っているときは消さない */
export function clearUnlinkedProject(queryClient: QueryClient, userId: string, spaceId: string, accountId: string, projectId: string): void {
  const store = storeOf(queryClient)
  const key = creatingKey(userId, spaceId, accountId)
  if (store.unlinked.get(key)?.id !== projectId) return
  store.unlinked.delete(key)
  emit(store)
}

/** 結ばずに取りやめる（作ったプロジェクトは残したまま、「結び直す」の記録を消して「作る」に戻す） */
export function discardUnlinkedProject(queryClient: QueryClient, userId: string, spaceId: string, accountId: string): void {
  const store = storeOf(queryClient)
  if (store.unlinked.delete(creatingKey(userId, spaceId, accountId))) emit(store)
}

/** 自分の権限を変えた space の一覧（変わるたびに別の Map。変わらない間は同じ値） */
export function getSelfAccessHolds(queryClient: QueryClient): ReadonlyMap<string, SelfAccessHold> {
  return storeOf(queryClient).selfAccess
}

function writeHold(store: Store, spaceId: string, hold: SelfAccessHold | null) {
  const next = new Map(store.selfAccess)
  if (hold) next.set(spaceId, hold)
  else next.delete(spaceId)
  store.selfAccess = next.size === 0 ? NO_HOLDS : next
  emit(store)
}

/** 自分の権限の変更を始める（応答が返るまで、その space の取引先の行を伏せる） */
export function beginSelfAccessChange(queryClient: QueryClient, spaceId: string): void {
  const store = storeOf(queryClient)
  const hold = store.selfAccess.get(spaceId)
  writeHold(store, spaceId, { pending: (hold?.pending ?? 0) + 1, epoch: hold?.epoch ?? 0 })
}

/** 変更の応答が返った。epoch より後に始まった権限の取得が成功するまで、伏せたままにする */
export function endSelfAccessChange(queryClient: QueryClient, spaceId: string, epoch: number): void {
  const store = storeOf(queryClient)
  const hold = store.selfAccess.get(spaceId)
  writeHold(store, spaceId, { pending: Math.max((hold?.pending ?? 1) - 1, 0), epoch: Math.max(hold?.epoch ?? 0, epoch) })
}

/** 確認し直しが成功した。そのあとに別の変更が始まっていなければ、伏せる印を外す */
export function releaseSelfAccessHold(queryClient: QueryClient, spaceId: string, epoch: number): void {
  const store = storeOf(queryClient)
  const hold = store.selfAccess.get(spaceId)
  if (hold && hold.pending === 0 && hold.epoch === epoch) writeHold(store, spaceId, null)
}

/** この space の取引先の行を伏せるか（変更の応答待ち、または、変更のあとに始まった権限の取得がまだ成功していない） */
export function isSelfAccessHeld(hold: SelfAccessHold | undefined, settled: SettledFetch | undefined): boolean {
  if (!hold) return false
  if (hold.pending > 0) return true
  return !(settled?.ok && settled.start > hold.epoch)
}
