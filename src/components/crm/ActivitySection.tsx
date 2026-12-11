'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { CalendarBlank, CheckSquare, Plus } from '@phosphor-icons/react'
import { INPUT_CLASS } from '@/components/crm/InspectorField'
import { formatDueMonthDay, formatEventStart, splitActivityTimeline } from '@/lib/crm/activityFields'
import { todayJstYmd } from '@/lib/crm/followUp'
import type { CrmActivity } from '@/types/database'

/** Inspector の `activitySection` に渡す、活動の節の中身（渡さなければ節を出さない） */
export interface ActivitySectionData {
  /** この取引先・責任者・商談の活動（ToDo と行動。手元の全件から、呼び出し側が絞って渡す。ここからは取りに行かない） */
  activities: readonly CrmActivity[]
  /** 状況の api_name → 表示名。無ければ api_name のまま出す */
  statusLabels: ReadonlyMap<string, string>
  /** 行を押したとき（活動の Inspector を開く） */
  onOpen: (activityId: string) => void
  /** 件名を入れて ToDo を作る（関連先は呼び出し側が付ける） */
  onCreate: (subject: string) => Promise<void> | void
  /** 件名を入れて行動を作る（開始・終了の既定と関連先は呼び出し側が付ける） */
  onCreateEvent: (subject: string) => Promise<void> | void
  /** 活動の一覧をまだ一度も読めていない（読み込み中）。「活動はまだありません」の代わりに読み込み中と出す */
  loading?: boolean
  /** 活動の一覧を読めなかった */
  loadError?: boolean
}

interface ActivitySectionProps extends ActivitySectionData {
  /** 編集できる人（「活動を記録」を出す） */
  canEdit: boolean
}

type NewKind = 'todo' | 'event'

const NEW_KINDS: ReadonlyArray<{ kind: NewKind; label: string }> = [
  { kind: 'todo', label: 'ToDo' },
  { kind: 'event', label: '行動' },
]

/**
 * Inspector に出す「活動」の節。ToDo と行動を 1 つの時系列にして、
 * 「今後の予定と期限切れ」（日付の近い順）と「過去の活動」（新しい順）に分けて出す。
 * 「＋」で ToDo / 行動を選び、件名を入れて Enter を押すと作れる（保存ボタンは無い）。
 */
export function ActivitySection({ activities, statusLabels, canEdit, onOpen, onCreate, onCreateEvent, loading = false, loadError = false }: ActivitySectionProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [adding, setAdding] = useState<NewKind | null>(null)
  const [draft, setDraft] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)

  const { upcoming, past } = useMemo(() => splitActivityTimeline(activities), [activities])
  const today = todayJstYmd()

  // メニューの外を押したら閉じる
  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [menuOpen])

  const submit = () => {
    const subject = draft.trim()
    if (subject === '' || adding == null) return
    const kind = adding
    setDraft('')
    setAdding(null)
    void (kind === 'event' ? onCreateEvent(subject) : onCreate(subject))
  }

  const renderRow = (a: CrmActivity) => {
    const isEvent = a.sobject === 'Event'
    const overdue = !isEvent && !a.is_closed && a.activity_date != null && a.activity_date < today
    const Icon = isEvent ? CalendarBlank : CheckSquare
    return (
      <li key={a.id}>
        <button
          type="button"
          data-testid={`crm-activity-row-${a.id}`}
          onClick={() => onOpen(a.id)}
          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left text-sm hover:bg-gray-50 transition-colors"
        >
          <Icon data-kind={isEvent ? 'event' : 'task'} aria-hidden="true" className="flex-shrink-0 text-gray-400" />
          <span className={`truncate min-w-0 ${a.is_closed ? 'text-gray-400 line-through' : 'text-gray-900'}`}>{a.subject}</span>
          {isEvent ? (
            <span data-start className="ml-auto flex-shrink-0 text-xs tabular-nums text-gray-500">
              {formatEventStart(a.start_at, a.is_all_day)}
            </span>
          ) : (
            <>
              <span
                data-due
                className={`ml-auto flex-shrink-0 text-xs tabular-nums ${overdue ? 'text-red-600 font-medium' : 'text-gray-500'}`}
              >
                {formatDueMonthDay(a.activity_date)}
              </span>
              <span className="flex-shrink-0 text-2xs text-gray-600 border border-gray-200 rounded px-1.5 py-0.5 whitespace-nowrap">
                {a.status ? (statusLabels.get(a.status) ?? a.status) : ''}
              </span>
            </>
          )}
        </button>
      </li>
    )
  }

  const renderGroup = (label: string, rows: readonly CrmActivity[]) =>
    rows.length === 0 ? null : (
      <section aria-label={label} className="space-y-1">
        <h4 className="text-2xs font-medium text-gray-500">{label}</h4>
        <ul className="-mx-2">{rows.map(renderRow)}</ul>
      </section>
    )

  return (
    <section aria-label="活動" className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="text-xs font-semibold text-gray-700">{`活動 (${activities.length})`}</h3>
        {canEdit && (
          <div ref={menuRef} className="ml-auto relative">
            <button
              type="button"
              aria-label="活動を記録"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
              className="p-1 rounded text-gray-500 hover:text-gray-900 hover:bg-gray-100 transition-colors"
            >
              <Plus />
            </button>
            {menuOpen && (
              <div
                role="menu"
                aria-label="活動の種類"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault()
                    setMenuOpen(false)
                  }
                }}
                className="absolute right-0 top-full mt-1 z-10 min-w-24 py-1 bg-surface border border-gray-200 rounded-md shadow-sm"
              >
                {NEW_KINDS.map(({ kind, label }) => (
                  <button
                    key={kind}
                    type="button"
                    role="menuitem"
                    autoFocus={kind === 'todo'}
                    onClick={() => {
                      setMenuOpen(false)
                      setAdding(kind)
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-sm text-gray-900 hover:bg-gray-50 transition-colors"
                  >
                    {kind === 'event' ? <CalendarBlank aria-hidden="true" className="text-gray-400" /> : <CheckSquare aria-hidden="true" className="text-gray-400" />}
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      {adding && (
        <input
          type="text"
          autoFocus
          aria-label={adding === 'event' ? '行動の件名' : 'ToDo の件名'}
          placeholder={adding === 'event' ? '行動の件名を入力して Enter' : 'ToDo の件名を入力して Enter'}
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
              setAdding(null)
              setDraft('')
            }
          }}
          className={`${INPUT_CLASS} border-dashed`}
        />
      )}
      {activities.length === 0 && loadError ? (
        <p className="text-xs text-gray-500">活動を読み込めませんでした</p>
      ) : activities.length === 0 && loading ? (
        <p className="text-xs text-gray-400">読み込み中…</p>
      ) : activities.length === 0 ? (
        <p className="text-xs text-gray-400">活動はまだありません</p>
      ) : (
        <div className="space-y-3">
          {renderGroup('今後の予定と期限切れ', upcoming)}
          {renderGroup('過去の活動', past)}
        </div>
      )}
    </section>
  )
}
