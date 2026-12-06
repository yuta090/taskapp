import { toast } from 'sonner'
import { nextTodoSuggestion, type NextTodoRelation, type NextTodoRow } from '@/lib/crm/nextTodo'

const OFFER_DURATION_MS = 8000

/**
 * ToDo を完了にした直後に、「次の ToDo を作る」をトーストで出す（モーダルにしない・自動では作らない）。
 * 同じ関連先に未完了の ToDo がほかにあるとき、未完了の一覧が読めていないとき（読み込み中・取得失敗・上限で切れている）は出さない。
 * @param completed 完了にした ToDo（is_closed は true にした値）
 * @param open 手元の未完了の ToDo（完了した ToDo 自身が入っていても数えない）
 * @param openReady 未完了の一覧が読めていて、上限で切れてもいない。false なら判定できないので出さない
 * @param onCreate 押したときに、引き継ぐ関連先と相手で新しい ToDo を作って開く
 */
export function offerNextTodo({
  completed,
  open,
  openReady,
  onCreate,
}: {
  completed: NextTodoRow
  open: readonly NextTodoRow[]
  openReady: boolean
  onCreate: (relation: NextTodoRelation) => void
}): void {
  if (!openReady) return
  const relation = nextTodoSuggestion(completed, open)
  if (!relation) return
  toast('ToDo を完了にしました', {
    duration: OFFER_DURATION_MS,
    action: { label: '次の ToDo を作る', onClick: () => onCreate(relation) },
  })
}
