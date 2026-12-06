/**
 * ToDo を完了にしたあと、「次の ToDo を作る」を出すかどうかの判定。手元に読み込んだ ToDo に対する純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 同じ関連先（商談・取引先・リード）に、完了した ToDo のほかに未完了の ToDo が無いときだけ出す。
 */
import type { CrmActivity } from '@/types/database'

/** 次の ToDo を作るとき、件名が決まるまでの仮の件名（作ったあと詳細で直す） */
export const NEXT_TODO_SUBJECT = '次の ToDo'

/** 判定に使う活動の列 */
export interface NextTodoRow {
  id: string
  sobject: 'Task' | 'Event'
  is_closed: boolean
  what_opportunity_id: string | null
  what_account_id: string | null
  /** DB が決めた取引先（取引先・商談・責任者から）。同じ取引先かどうかはこちらで比べる */
  account_id: string | null
  who_contact_id: string | null
  who_lead_id: string | null
}

/** 次の ToDo に引き継ぐ関連先と相手 */
export type NextTodoRelation = Partial<
  Pick<CrmActivity, 'what_opportunity_id' | 'what_account_id' | 'who_contact_id' | 'who_lead_id'>
>

// 取引先は what_account_id でなく account_id で比べる（責任者経由で取引先に紐づく ToDo も同じ取引先として数えるため）
const RELATED_KEYS = ['what_opportunity_id', 'account_id', 'who_lead_id'] as const
const CARRIED_KEYS = ['what_opportunity_id', 'what_account_id', 'who_contact_id', 'who_lead_id'] as const

/**
 * 完了した ToDo から、次の ToDo に引き継ぐ値を返す。出さないときは null。
 * - 完了した ToDo でない（行動・未完了）、商談・取引先・リードのどれも付いていない: null
 * - 同じ商談・取引先・リードに、ほかの未完了の ToDo が 1 件でもある: null
 * - 商談・取引先・責任者・リードの値が何も無く account_id だけある: what_account_id に account_id を入れる
 * @param all 手元の ToDo（未完了の一覧でよい）。完了した ToDo 自身が入っていても数えない
 */
export function nextTodoSuggestion(completed: NextTodoRow, all: readonly NextTodoRow[]): NextTodoRelation | null {
  if (completed.sobject !== 'Task' || !completed.is_closed) return null
  const related = RELATED_KEYS.filter((k) => completed[k] != null)
  if (related.length === 0) return null
  const hasOtherOpen = all.some(
    (a) => a.id !== completed.id && a.sobject === 'Task' && !a.is_closed && related.some((k) => a[k] === completed[k])
  )
  if (hasOtherOpen) return null
  const relation: NextTodoRelation = {}
  for (const k of CARRIED_KEYS) {
    const v = completed[k]
    if (v != null) relation[k] = v
  }
  // 何も引き継げないとき（責任者を消した直後など、取引先が account_id にだけ残っている）は、取引先を関連先にする。
  // 商談があるときは what_account_id を渡さない（制約 crm_activities_one_what）
  if (Object.keys(relation).length === 0 && completed.account_id != null) relation.what_account_id = completed.account_id
  return relation
}
