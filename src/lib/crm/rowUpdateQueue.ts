import { CrmUpdateSkipped } from '@/lib/crm/bulkUpdate'

/**
 * 同じ行への更新を、操作した順に 1 件ずつ送るための待ち列（表と行の id ごと）。
 * 並べて送ると DB で処理の順が入れ替わることがある。たとえば詳細で担当を B にした保存の返事を待つ間に、
 * まとめて変更で C にすると、C が先に確定して B が後から上書きし、画面は C・DB は B になる。
 * 一覧と右パネルなど、複数の画面が同じフックを使っても同じ列に並ぶよう、モジュールで 1 つだけ持つ。
 * 値は、その更新が通ったか（返事にエラーが無いか）。
 */
const updateQueues = new Map<string, Promise<boolean>>()

/**
 * 待ち列に残っている更新の数。0 でないあいだは、再読み込み・タブを閉じる前にブラウザの確認を出す。
 * 送る前の更新はメモリにしか無く、ページを離れると消える（画面には保存済みに見えていても DB に届かない）
 */
let pendingUpdates = 0

function handleBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault()
  e.returnValue = ''
}

function trackPending(delta: 1 | -1) {
  if (typeof window === 'undefined') return
  const before = pendingUpdates
  pendingUpdates = Math.max(0, pendingUpdates + delta)
  if (before === 0 && pendingUpdates > 0) window.addEventListener('beforeunload', handleBeforeUnload)
  if (before > 0 && pendingUpdates === 0) window.removeEventListener('beforeunload', handleBeforeUnload)
}

/** テスト用: 前のテストで返事の来ない更新が列を塞がないよう空にする */
export function resetRowUpdateQueuesForTest(): void {
  updateQueues.clear()
  if (pendingUpdates > 0 && typeof window !== 'undefined') window.removeEventListener('beforeunload', handleBeforeUnload)
  pendingUpdates = 0
}

/** 返事にエラーが入っていない（supabase はエラーでも reject しないので中を見る） */
const responseOk = (r: unknown) => !(r && typeof r === 'object' && 'error' in r && (r as { error: unknown }).error)

/** send には、同じ行の前の保存が通ったか（初めてなら true）を渡す */
export function enqueueRowUpdate<T>(key: string, send: (prevOk: boolean) => PromiseLike<T>): Promise<T> {
  const prev = updateQueues.get(key) ?? Promise.resolve(true)
  trackPending(1)
  // 前の更新が失敗しても、続く更新は送る（送るかどうかは send が決める）
  const run = prev.then((ok) => send(ok))
  const tail = run.then(
    (r) => {
      trackPending(-1)
      return responseOk(r)
    },
    () => {
      trackPending(-1)
      return false
    }
  )
  updateQueues.set(key, tail)
  void tail.then(() => {
    if (updateQueues.get(key) === tail) updateQueues.delete(key)
  })
  return run
}

/**
 * 1 行の保存を、楽観更新・待ち列・送らずにやめたときの戻しとまとめて行う。
 *
 * - 1 件ずつの保存（shouldSend なし）: すぐ手元へ入れて（押したらすぐ出す）、待ち列に並べて送る
 * - まとめて変更（shouldSend あり）: 待ち列から出て送る直前に、前の保存が通ったか・まだ対象かを確かめてから
 *   手元へ入れて送る。先に入れると、この変更で絞り込みから外れた行と、待つ間に利用者が検索で外した行を
 *   見分けられない。前の保存が失敗したときも送らない（失敗で戻った値では、もう絞り込みに合わない行を
 *   選んだかもしれず、戻した一覧が選択へ届くより先にここへ来る）
 *
 * 送らずにやめたときは CrmUpdateSkipped を投げる。返事のエラーは呼ぶ側で見て revert する。
 */
export async function sendRowUpdate<R>({
  key,
  shouldSend,
  apply,
  revert,
  send,
}: {
  key: string
  shouldSend?: () => boolean
  apply: () => void
  revert: () => void
  send: () => PromiseLike<R>
}): Promise<R> {
  if (!shouldSend) apply()
  try {
    return await enqueueRowUpdate(key, (prevOk) => {
      if (shouldSend) {
        if (!prevOk || !shouldSend()) throw new CrmUpdateSkipped()
        apply()
      }
      return send()
    })
  } catch (err) {
    revert()
    throw err
  }
}
