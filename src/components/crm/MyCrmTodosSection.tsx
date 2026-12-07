'use client'

import Link from 'next/link'
import { CaretDown, CaretRight, Handshake } from '@phosphor-icons/react'
import { formatDueMonthDay } from '@/lib/crm/activityFields'
import { crmTodoHref, type MyCrmTodoGroup } from '@/lib/crm/myTodos'

interface MyCrmTodosSectionProps {
  orgId: string
  groups: MyCrmTodoGroup[]
  spaceNameById: ReadonlyMap<string, string>
  collapsed: boolean
  onToggle: () => void
}

/**
 * マイタスクの「営業の ToDo」の欄（PR16）。自分が担当の未完了の ToDo を期日で分けて出す。
 * 行を押すと、その space の営業の ToDo の画面でその ToDo を開く（完了などはそちらでする）。
 * タスクとは別の表（crm_activities）なので、タスクの行（TaskRow）とは混ぜずに欄を分ける。
 */
export function MyCrmTodosSection({ orgId, groups, spaceNameById, collapsed, onToggle }: MyCrmTodosSectionProps) {
  const total = groups.reduce((n, g) => n + g.rows.length, 0)
  if (total === 0) return null

  return (
    <section data-testid="my-crm-todos" aria-label="営業の ToDo">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className="w-full flex items-center gap-1.5 px-2 py-2 bg-gray-100 rounded-sm text-left"
      >
        <span className="w-3 flex justify-center text-gray-400">
          {collapsed ? <CaretRight weight="bold" className="text-[10px]" /> : <CaretDown weight="bold" className="text-[10px]" />}
        </span>
        <Handshake weight="fill" className="text-gray-500 text-sm" aria-hidden />
        <span className="text-[13px] font-bold text-gray-800">営業の ToDo</span>
        <span data-testid="my-crm-todos-count" className="text-xs text-gray-500 tabular-nums">
          {total}件
        </span>
      </button>

      {!collapsed && (
        <div className="space-y-3 py-2">
          {groups.map((group) => (
            <div key={group.id}>
              <div className="flex items-center gap-1.5 px-4 py-1.5 mx-2 bg-gray-50 rounded">
                <span className={`text-[13px] font-semibold ${group.id === 'overdue' ? 'text-red-500' : 'text-gray-700'}`}>
                  {group.label}
                </span>
                <span className="text-xs text-gray-400 tabular-nums">({group.rows.length})</span>
              </div>
              <ul className="pl-3 mt-1">
                {group.rows.map((todo) => (
                  <li key={todo.id}>
                    <Link
                      href={crmTodoHref(orgId, todo.space_id, todo.id)}
                      data-testid="my-crm-todo-row"
                      className="row-h flex items-center gap-3 px-4 hover:bg-gray-50 transition-colors"
                    >
                      <span className="min-w-0 flex-1 truncate text-sm text-gray-900">{todo.subject}</span>
                      {spaceNameById.get(todo.space_id) && (
                        <span className="min-w-0 max-w-[6rem] md:max-w-[10rem] truncate text-[11px] text-gray-500">
                          {spaceNameById.get(todo.space_id)}
                        </span>
                      )}
                      {todo.activity_date && (
                        <span
                          className={`flex-shrink-0 text-xs tabular-nums ${group.id === 'overdue' ? 'text-red-500' : 'text-gray-500'}`}
                        >
                          {formatDueMonthDay(todo.activity_date)}
                        </span>
                      )}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
