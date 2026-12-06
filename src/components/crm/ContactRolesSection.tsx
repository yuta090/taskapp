'use client'

import { useMemo, useState } from 'react'
import { Plus, X as XIcon } from '@phosphor-icons/react'
import { INPUT_CLASS } from '@/components/crm/InspectorField'
import { CONTACT_ROLES, contactRoleLabel, sortContactRoles } from '@/lib/crm/contactRoles'
import type { CrmContact, CrmOpportunityContactRole } from '@/types/database'

/** Inspector の `contactRolesSection` に渡す、責任者の節の中身（渡さなければ節を出さない） */
export interface ContactRolesSectionData {
  /** この商談の責任者（呼び出し側が開いた商談の分だけ読んで渡す。ここからは取りに行かない） */
  roles: readonly CrmOpportunityContactRole[]
  /** 名前の表示と、追加の候補に使う責任者の名簿（space の全件。候補は同じ取引先の人だけに絞る） */
  contacts: ReadonlyArray<Pick<CrmContact, 'id' | 'name' | 'account_id'>>
  /** 責任者（取引先の担当者）を商談に付ける。役割はあとから選ぶ */
  onAdd: (contactId: string) => Promise<void> | void
  /** 役割を直す。空文字は未設定 */
  onSetRole: (id: string, role: string) => Promise<void> | void
  /** 主を付ける・外す */
  onSetPrimary: (id: string, isPrimary: boolean) => Promise<void> | void
  onRemove: (id: string) => Promise<void> | void
  /** 名前を押したとき（責任者の Inspector を開く） */
  onOpenContact: (contactId: string) => void
  /** 読み込み中（まだ 1 回も届いていない）。この間は件数を出さず「読み込み中」と出す（0 人に見せない） */
  isPending?: boolean
}

interface ContactRolesSectionProps extends ContactRolesSectionData {
  /** 商談の取引先。候補はこの取引先の責任者から選ぶ（無ければ選べない） */
  accountId: string | null
  /** 編集できる人（追加・役割・主・外すを出す） */
  canEdit: boolean
}

const UNKNOWN_NAME = '（確認できない人）'

/**
 * 商談の Inspector に出す「責任者」の節（SF の OpportunityContactRole）。行は「氏名 [役割] 主」。
 * 役割・主・外すはその場で直す（保存ボタンは無い）。「＋」で同じ取引先の責任者から選ぶと、すぐ付く。
 */
export function ContactRolesSection({
  roles,
  contacts,
  accountId,
  canEdit,
  onAdd,
  onSetRole,
  onSetPrimary,
  onRemove,
  onOpenContact,
  isPending = false,
}: ContactRolesSectionProps) {
  const [adding, setAdding] = useState(false)

  const rows = useMemo(() => sortContactRoles(roles), [roles])
  const nameOf = (contactId: string) => contacts.find((c) => c.id === contactId)?.name ?? UNKNOWN_NAME
  const candidates = useMemo(() => {
    if (accountId == null) return []
    const taken = new Set(roles.map((r) => r.contact_id))
    return contacts.filter((c) => c.account_id === accountId && !taken.has(c.id))
  }, [contacts, roles, accountId])

  return (
    <section aria-label="責任者" className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="text-xs font-semibold text-gray-700">{isPending ? '責任者' : `責任者 (${roles.length})`}</h3>
        {canEdit && (
          <button
            type="button"
            aria-label="責任者を追加"
            aria-expanded={adding}
            onClick={() => setAdding((v) => !v)}
            className="ml-auto p-1 rounded text-gray-500 hover:text-gray-900 hover:bg-gray-100 transition-colors"
          >
            <Plus />
          </button>
        )}
      </div>
      {adding &&
        (accountId == null ? (
          <p className="text-xs text-gray-500">取引先を決めると、その取引先の責任者から選べます</p>
        ) : candidates.length === 0 ? (
          <p className="text-xs text-gray-500">追加できる責任者がいません（取引先の責任者から選びます）</p>
        ) : (
          <select
            aria-label="追加する責任者"
            autoFocus
            value=""
            onChange={(e) => {
              if (e.target.value === '') return
              setAdding(false)
              void onAdd(e.target.value)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                setAdding(false)
              }
            }}
            className={`${INPUT_CLASS} border-dashed`}
          >
            <option value="">選んでください</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        ))}
      {isPending ? (
        <p className="text-xs text-gray-400">読み込み中…</p>
      ) : rows.length === 0 ? (
        <p className="text-xs text-gray-400">責任者はまだいません</p>
      ) : (
        <ul className="space-y-1">
          {rows.map((r) => {
            const name = nameOf(r.contact_id)
            const known = r.role == null || r.role === '' || CONTACT_ROLES.some((x) => x.value === r.role)
            return (
              <li key={r.id} data-testid={`crm-contact-role-row-${r.id}`} className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  onClick={() => onOpenContact(r.contact_id)}
                  className="min-w-0 truncate text-sm text-indigo-ink hover:underline underline-offset-2 text-left"
                >
                  {name}
                </button>
                {canEdit ? (
                  <select
                    aria-label={`${name}の役割`}
                    value={r.role ?? ''}
                    onChange={(e) => void onSetRole(r.id, e.target.value)}
                    className="ml-auto h-7 max-w-[9rem] flex-shrink-0 rounded-md border border-gray-200 bg-surface px-1.5 text-xs text-gray-700 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  >
                    <option value="">役割なし</option>
                    {CONTACT_ROLES.map((x) => (
                      <option key={x.value} value={x.value}>
                        {x.label}
                      </option>
                    ))}
                    {!known && <option value={r.role as string}>{contactRoleLabel(r.role)}</option>}
                  </select>
                ) : (
                  <span className="ml-auto flex-shrink-0 text-xs text-gray-600">{contactRoleLabel(r.role)}</span>
                )}
                {canEdit ? (
                  <button
                    type="button"
                    aria-pressed={r.is_primary}
                    aria-label={r.is_primary ? `${name}の主を外す` : `${name}を主にする`}
                    onClick={() => void onSetPrimary(r.id, !r.is_primary)}
                    className={`h-6 px-1.5 flex-shrink-0 text-2xs font-medium rounded border transition-colors ${
                      r.is_primary
                        ? 'bg-indigo-600 text-white border-indigo-600'
                        : 'bg-surface text-gray-400 border-gray-200 hover:text-gray-700 hover:bg-gray-50'
                    }`}
                  >
                    主
                  </button>
                ) : (
                  r.is_primary && (
                    <span className="h-6 px-1.5 inline-flex items-center flex-shrink-0 text-2xs font-medium rounded bg-indigo-600 text-white">
                      主
                    </span>
                  )
                )}
                {canEdit && (
                  <button
                    type="button"
                    aria-label={`${name}を外す`}
                    onClick={() => void onRemove(r.id)}
                    className="p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors flex-shrink-0"
                  >
                    <XIcon />
                  </button>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
