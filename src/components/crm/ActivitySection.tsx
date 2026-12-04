'use client'

import { useMemo, useState } from 'react'
import { Plus } from '@phosphor-icons/react'
import { INPUT_CLASS } from '@/components/crm/InspectorField'
import { formatDueMonthDay, sortOpenTodos } from '@/lib/crm/activityFields'
import { todayJstYmd } from '@/lib/crm/followUp'
import type { CrmActivity } from '@/types/database'

/** Inspector の `activitySection` に渡す、活動の節の中身（渡さなければ節を出さない） */
export interface ActivitySectionData {
  /** この取引先・責任者・商談の活動（手元の全件から、呼び出し側が絞って渡す。ここからは取りに行かない） */
  activities: readonly CrmActivity[]
  /** 状況の api_name → 表示名。無ければ api_name のまま出す */
  statusLabels: ReadonlyMap<string, string>
  /** 行を押したとき（活動の Inspector を開く） */
  onOpen: (activityId: string) => void
  /** 件名を入れて ToDo を作る（関連先は呼び出し側が付ける） */
  onCreate: (subject: string) => Promise<void> | void
}

interface ActivitySectionProps extends ActivitySectionData {
  /** 編集できる人（「活動を記録」を出す） */
  canEdit: boolean
}

/**
 * Inspector に出す「活動」の節。未完了を期日の近い順に、完了済みは後ろに出す。
 * 「＋」で件名を入れて Enter を押すと ToDo ができる（保存ボタンは無い）。
 */
export function ActivitySection({ activities, statusLabels, canEdit, onOpen, onCreate }: ActivitySectionProps) {
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')

  const rows = useMemo(() => {
    const open = sortOpenTodos(activities.filter((a) => !a.is_closed))
    const done = activities.filter((a) => a.is_closed).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
    return [...open, ...done]
  }, [activities])
  const today = todayJstYmd()

  const submit = () => {
    const subject = draft.trim()
    if (subject === '') return
    setDraft('')
    setAdding(false)
    void onCreate(subject)
  }

  return (
    <section aria-label="活動" className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="text-xs font-semibold text-gray-700">{`活動 (${activities.length})`}</h3>
        {canEdit && (
          <button
            type="button"
            aria-label="活動を記録"
            onClick={() => setAdding(true)}
            className="ml-auto p-1 rounded text-gray-500 hover:text-gray-900 hover:bg-gray-100 transition-colors"
          >
            <Plus />
          </button>
        )}
      </div>
      {adding && (
        <input
          type="text"
          autoFocus
          aria-label="ToDo の件名"
          placeholder="ToDo の件名を入力して Enter"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // 日本語の変換を確定する Enter では作らない
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              submit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setAdding(false)
              setDraft('')
            }
          }}
          className={`${INPUT_CLASS} border-dashed`}
        />
      )}
      {rows.length === 0 ? (
        <p className="text-xs text-gray-400">活動はまだありません</p>
      ) : (
        <ul className="-mx-2">
          {rows.map((a) => {
            const overdue = !a.is_closed && a.activity_date != null && a.activity_date < today
            return (
              <li key={a.id}>
                <button
                  type="button"
                  data-testid={`crm-activity-row-${a.id}`}
                  onClick={() => onOpen(a.id)}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left text-sm hover:bg-gray-50 transition-colors"
                >
                  <span className={`truncate min-w-0 ${a.is_closed ? 'text-gray-400 line-through' : 'text-gray-900'}`}>{a.subject}</span>
                  <span
                    data-due
                    className={`ml-auto flex-shrink-0 text-xs tabular-nums ${overdue ? 'text-red-600 font-medium' : 'text-gray-500'}`}
                  >
                    {formatDueMonthDay(a.activity_date)}
                  </span>
                  <span className="flex-shrink-0 text-2xs text-gray-600 border border-gray-200 rounded px-1.5 py-0.5 whitespace-nowrap">
                    {a.status ? (statusLabels.get(a.status) ?? a.status) : ''}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
