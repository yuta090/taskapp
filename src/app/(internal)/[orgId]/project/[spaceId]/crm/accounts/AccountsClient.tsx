'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useVirtualizer } from '@tanstack/react-virtual'
import { MagnifyingGlass } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { useInspector } from '@/components/layout/AppShell'
import { AccountInspector, type AccountOwnerOption } from '@/components/crm/AccountInspector'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, useCrmSpaceAccess, selectMyAccess } from '@/lib/hooks/useCrmAccess'
import { useCrmAccounts, CRM_ACCOUNTS_MAX_ROWS } from '@/lib/hooks/useCrmAccounts'
import { useSpaceMembers } from '@/lib/hooks/useSpaceMembers'
import { filterAccounts, findSimilarAccounts, type OwnerFilter } from '@/lib/crm/accountSearch'
import { formatMonthDayJst } from '@/lib/crm/time'
import type { CrmAccount, CrmAccountUpdate } from '@/types/database'

interface AccountsClientProps {
  orgId: string
  spaceId: string
}

const ROW_HEIGHT = 44
const SKELETON_ROWS = 8
// 列の幅（ヘッダーと行で同じにする）。モバイルでは番号・電話・更新を隠す
const GRID = 'grid grid-cols-[minmax(0,1fr)_72px] md:grid-cols-[minmax(0,1fr)_72px_132px_96px_56px] items-center gap-3 px-4'

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

/** URL のクエリを書き換える（履歴は積まない。画面内の戻るは history.back() に頼らない） */
function replaceQuery(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (value == null || value === '') url.searchParams.delete(key)
  else url.searchParams.set(key, value)
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

function AccountRowView({
  account,
  ownerName,
  selected,
  onSelect,
  top,
}: {
  account: CrmAccount
  ownerName: string
  selected: boolean
  onSelect: (id: string) => void
  top: number
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      data-testid={`crm-account-row-${account.id}`}
      onClick={() => onSelect(account.id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onSelect(account.id)
        }
      }}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW_HEIGHT, transform: `translateY(${top}px)` }}
      className={`${GRID} border-b border-gray-100 cursor-pointer text-[13px] transition-colors ${
        selected ? 'bg-gray-100' : 'hover:bg-gray-50'
      } ${account.archived_at ? 'text-gray-400' : 'text-gray-900'}`}
    >
      <span className="truncate font-medium">
        {account.name}
        {account.archived_at && <span className="ml-2 text-[11px] font-normal text-gray-400">アーカイブ済み</span>}
      </span>
      <span className="text-gray-500 truncate hidden md:block">{account.account_number ?? ''}</span>
      <span className="text-gray-500 truncate hidden md:block">{account.phone ?? ''}</span>
      <span className="text-gray-500 truncate">{ownerName}</span>
      <span className="text-gray-400 text-xs tabular-nums hidden md:block">{formatMonthDayJst(account.updated_at)}</span>
    </div>
  )
}

export function AccountsClient({ orgId, spaceId }: AccountsClientProps) {
  const searchParams = useSearchParams()
  const { setInspector } = useInspector()

  // 取引先の読み込みは自分のチェックの確認を待たない（権限が無ければ RLS が 0 件を返す）。同じ階層で並べて始める
  const { meId, canManage } = useCrmPermissions(orgId, spaceId)
  const { rows: mineRows } = useCrmAccessMine(orgId)
  const { canWrite } = selectMyAccess(mineRows, spaceId)
  const { accounts, isPending, isLoadingError, truncated, createAccount, updateAccount, archiveAccount, deleteAccount } =
    useCrmAccounts({ spaceId, orgId, meId })
  const { rows: accessRows } = useCrmSpaceAccess({ spaceId, orgId, meId })
  const { members } = useSpaceMembers(spaceId)

  // 担当にできる人 = 営業のチェックがある人（名前は space のメンバー一覧から）
  const owners = useMemo<AccountOwnerOption[]>(() => {
    const nameById = new Map(members.map((m) => [m.id, m.displayName]))
    const list: AccountOwnerOption[] = []
    for (const row of accessRows) {
      const name = nameById.get(row.user_id)
      if (name) list.push({ id: row.user_id, name })
    }
    return list
  }, [accessRows, members])
  const ownerNameById = useMemo(() => new Map(owners.map((o) => [o.id, o.name])), [owners])

  // 絞り込みと選択（URL に残す。入口の既定は「全員」）
  const initialOwner = searchParams.get('owner')
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>(initialOwner && initialOwner !== '' ? initialOwner : 'all')
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(searchParams.get('account'))

  const [draftName, setDraftName] = useState('')

  const changeOwnerFilter = useCallback((next: OwnerFilter) => {
    setOwnerFilter(next)
    replaceQuery('owner', next === 'all' ? null : next)
  }, [])

  const select = useCallback((id: string | null) => {
    setSelectedId(id)
    replaceQuery('account', id)
  }, [])

  const visible = useMemo(
    () => filterAccounts(accounts, { ownerFilter, meId, query, showArchived }),
    [accounts, ownerFilter, meId, query, showArchived]
  )

  const similar = useMemo(
    () => (draftName.trim() === '' ? [] : findSimilarAccounts(accounts, { name: draftName })),
    [accounts, draftName]
  )

  const selected = useMemo(
    () => (selectedId ? (accounts.find((a) => a.id === selectedId) ?? null) : null),
    [accounts, selectedId]
  )

  // Inspector（右の 400px）。画面を離れるときは空にする
  useEffect(() => {
    if (!selected) {
      setInspector(null)
      return
    }
    const id = selected.id
    setInspector(
      <AccountInspector
        key={id}
        account={selected}
        owners={owners}
        canEdit={canWrite}
        canDelete={canWrite && canManage}
        onUpdate={async (patch: CrmAccountUpdate) => {
          try {
            await updateAccount(id, patch)
          } catch (err) {
            toast.error(errorText(err, '保存できませんでした'))
          }
        }}
        onArchive={async (archived) => {
          try {
            await archiveAccount(id, archived)
          } catch (err) {
            toast.error(errorText(err, 'アーカイブを変えられませんでした'))
          }
        }}
        onDelete={async () => {
          try {
            await deleteAccount(id)
            select(null)
          } catch (err) {
            toast.error(errorText(err, '削除できませんでした'))
          }
        }}
        onClose={() => select(null)}
      />
    )
  }, [selected, owners, canWrite, canManage, updateAccount, archiveAccount, deleteAccount, select, setInspector])

  useEffect(() => () => setInspector(null), [setInspector])

  const submitCreate = useCallback(() => {
    const name = draftName.trim()
    if (name === '' || !canWrite) return
    setDraftName('')
    createAccount({ name, owner_id: meId })
      .then((created) => select(created.id))
      .catch((err) => {
        // 失敗したら、打った名前を入力欄へ戻す
        setDraftName((current) => (current === '' ? name : current))
        toast.error(errorText(err, '取引先を作れませんでした'))
      })
  }, [draftName, canWrite, createAccount, meId, select])

  const scrollRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    getItemKey: (index) => visible[index]?.id ?? index,
  })

  const ownerSelectValue = ownerFilter === 'me' || ownerFilter === 'all' ? '' : ownerFilter
  const toggleClass = (active: boolean) =>
    `h-7 px-2.5 text-xs font-medium rounded-md border transition-colors ${
      active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-surface text-gray-600 border-gray-200 hover:bg-gray-50'
    }`

  const showSkeleton = isPending && accounts.length === 0

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-surface">
      {/* 絞り込み */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-gray-100">
        <span className="text-xs text-gray-500">担当</span>
        <button type="button" aria-pressed={ownerFilter === 'me'} onClick={() => changeOwnerFilter('me')} className={toggleClass(ownerFilter === 'me')}>
          自分
        </button>
        <button type="button" aria-pressed={ownerFilter === 'all'} onClick={() => changeOwnerFilter('all')} className={toggleClass(ownerFilter === 'all')}>
          全員
        </button>
        <select
          aria-label="担当者を選ぶ"
          value={ownerSelectValue}
          onChange={(e) => changeOwnerFilter(e.target.value === '' ? 'all' : e.target.value)}
          className="h-7 px-2 text-xs text-gray-700 bg-surface border border-gray-200 rounded-md"
        >
          <option value="">担当者</option>
          {owners.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
        <div className="relative ml-auto w-full md:w-64">
          <MagnifyingGlass className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-sm" aria-hidden />
          <input
            type="search"
            aria-label="取引先を絞り込む"
            placeholder="名前・フリガナ・番号・電話で絞る"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full h-7 pl-7 pr-2 text-xs text-gray-900 bg-surface border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
          />
        </div>
      </div>

      <div className="flex items-center gap-4 px-4 py-1.5 border-b border-gray-100 text-xs text-gray-500">
        <span className="tabular-nums">{visible.length} 件</span>
        <label className="ml-auto flex items-center gap-1.5 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
            className="h-3.5 w-3.5 rounded border-gray-300 accent-indigo-600"
          />
          アーカイブも表示
        </label>
      </div>

      {/* 作成の 1 行（編集できる人だけ） */}
      {canWrite && (
        <div className="px-4 py-2 border-b border-gray-100">
          <input
            type="text"
            aria-label="取引先名を入力"
            placeholder="取引先名を入力して Enter"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onKeyDown={(e) => {
              // 日本語の変換を確定する Enter では作らない
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submitCreate()
              }
            }}
            className="w-full h-8 px-3 text-[13px] text-gray-900 bg-surface border border-dashed border-gray-300 rounded-md hover:border-gray-400 focus:outline-none focus:border-solid focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
          />
          {similar.length > 0 && (
            <div data-testid="crm-similar-accounts" className="mt-2 rounded-md border border-gray-200 bg-gray-50">
              <p className="px-3 pt-2 text-[11px] font-medium text-gray-500">似た取引先があります（そのまま作ることもできます）</p>
              <ul className="py-1">
                {similar.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      onClick={() => select(s.id)}
                      className="w-full flex items-center gap-3 px-3 py-1 text-left text-xs hover:bg-gray-100 transition-colors"
                    >
                      <span className="text-gray-900 font-medium truncate">{s.name}</span>
                      <span className="text-gray-500 truncate">{s.name_kana ?? ''}</span>
                      <span className="ml-auto text-gray-500 flex-shrink-0">{s.phone ?? ''}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* 一覧のヘッダー */}
      <div className={`${GRID} h-8 border-b border-gray-200 bg-gray-50 text-[11px] font-medium text-gray-500`}>
        <span>取引先名</span>
        <span className="hidden md:block">番号</span>
        <span className="hidden md:block">電話</span>
        <span>担当</span>
        <span className="hidden md:block">更新</span>
      </div>

      {/* 一覧（仮想化。5,000 件でも描くのは見える分だけ） */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
        {showSkeleton ? (
          <div data-testid="crm-accounts-skeleton" aria-hidden>
            {Array.from({ length: SKELETON_ROWS }, (_, i) => (
              <div key={i} className="h-11 border-b border-gray-100 px-4 flex items-center">
                <div className="h-3 w-48 rounded bg-gray-100" />
              </div>
            ))}
          </div>
        ) : isLoadingError && accounts.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">取引先を読み込めませんでした。画面を開き直してください。</p>
        ) : accounts.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">
            取引先がまだありません。{canWrite && '上の欄に名前を入れて Enter を押すと作れます。'}
          </p>
        ) : visible.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">条件に合う取引先はありません</p>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vItem) => {
              const account = visible[vItem.index]
              if (!account) return null
              return (
                <AccountRowView
                  key={account.id}
                  account={account}
                  ownerName={account.owner_id ? (ownerNameById.get(account.owner_id) ?? '') : ''}
                  selected={account.id === selectedId}
                  onSelect={select}
                  top={vItem.start}
                />
              )
            })}
          </div>
        )}
        {truncated && (
          <p className="px-4 py-3 text-xs text-gray-500">
            更新の新しい {CRM_ACCOUNTS_MAX_ROWS.toLocaleString('ja-JP')} 件までを表示しています。
          </p>
        )}
      </div>
    </div>
  )
}
