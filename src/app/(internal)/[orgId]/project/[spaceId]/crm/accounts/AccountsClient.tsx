'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useSearchParams } from 'next/navigation'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, MagnifyingGlass } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { useCrmInspector } from '@/components/crm/useCrmInspector'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { readUrlParam, subscribeUrlSearch } from '@/components/crm/urlSearchStore'
import { SortHeaderCell } from '@/components/crm/SortHeaderCell'
import { useCrmListSort } from '@/components/crm/useCrmListSort'
import { CrmSavedViewsMenu } from '@/components/crm/CrmSavedViewsMenu'
import { pickViewFilters } from '@/lib/crm/savedViews'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'
import { useCrmAccounts, CRM_ACCOUNTS_MAX_ROWS } from '@/lib/hooks/useCrmAccounts'
import { useCrmOwners } from '@/lib/hooks/useCrmOwners'
import { useCrmServerSearch } from '@/lib/hooks/useCrmServerSearch'
import { useDebouncedValue } from '@/lib/hooks/useDebouncedValue'
import { ServerSearchStatus } from '@/components/crm/ServerSearchStatus'
import { CsvExportButton } from '@/components/crm/CsvExportButton'
import { CrmBulkBar, CrmSelectModeButton } from '@/components/crm/CrmBulkBar'
import { useCrmSelection } from '@/components/crm/useCrmSelection'
import { CRM_SEARCH_DEBOUNCE_MS, isServerSearchQuery, overlayLocalRows } from '@/lib/crm/serverSearch'
import { filterAccounts, findSimilarAccounts, type OwnerFilter } from '@/lib/crm/accountSearch'
import { formatMonthDayJst } from '@/lib/crm/time'
import { formatSort, sortRows, timeSortKey } from '@/lib/crm/listSort'
import type { CrmAccount } from '@/types/database'

interface AccountsClientProps {
  orgId: string
  spaceId: string
}

const ROW_HEIGHT = 44
const SKELETON_ROWS = 8
const NOT_SELECTABLE_TITLE = '検索で見つけた行はまとめて変えられません'
// 見出しを押して並べられる列（URL の ?sort=name / ?sort=-updated）
const SORT_KEYS = ['name', 'number', 'phone', 'owner', 'updated'] as const
// 列の幅（ヘッダーと行で同じにする）。モバイルでは番号・電話・更新を隠す
const GRID = 'grid grid-cols-[minmax(0,1fr)_72px] md:grid-cols-[minmax(0,1fr)_72px_132px_96px_56px] items-center gap-3 px-4'

const readAccountParam = () => readUrlParam('account')

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function AccountRowView({
  account,
  ownerName,
  selected,
  selectMode,
  checked,
  selectable,
  onSelect,
  onToggle,
  top,
}: {
  account: CrmAccount
  ownerName: string
  selected: boolean
  selectMode: boolean
  checked: boolean
  selectable: boolean
  onSelect: (id: string) => void
  onToggle: (id: string) => void
  top: number
}) {
  const activate = () => (selectMode ? (selectable ? onToggle(account.id) : undefined) : onSelect(account.id))
  return (
    <div
      {...(selectMode
        ? {
            role: 'checkbox',
            'aria-checked': checked,
            'aria-label': account.name,
            ...(selectable ? {} : { 'aria-disabled': true, title: NOT_SELECTABLE_TITLE }),
          }
        : { role: 'button', 'aria-pressed': selected })}
      tabIndex={0}
      data-testid={`crm-account-row-${account.id}`}
      onClick={activate}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          activate()
        }
      }}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW_HEIGHT, transform: `translateY(${top}px)` }}
      className={`${GRID} border-b border-gray-100 cursor-pointer text-sm transition-colors ${
        selectMode && checked ? 'bg-indigo-50' : selected && !selectMode ? 'bg-gray-100' : 'hover:bg-gray-50'
      } ${account.archived_at ? 'text-gray-400' : 'text-gray-900'}`}
    >
      <span className="flex min-w-0 items-center gap-2 font-medium">
        {selectMode && (
          <span
            aria-hidden
            className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border ${selectable ? '' : 'opacity-40'} ${checked ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-gray-300 bg-surface'}`}
          >
            {checked && <Check weight="bold" className="text-2xs" />}
          </span>
        )}
        <span className="truncate">
          {account.name}
          {account.archived_at && <span className="ml-2 text-[11px] font-normal text-gray-400">アーカイブ済み</span>}
        </span>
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

  // 取引先の読み込みは自分のチェックの確認を待たない（権限が無ければ RLS が 0 件を返す）。同じ階層で並べて始める
  const { meId } = useCrmPermissions(orgId, spaceId)
  const { rows: mineRows } = useCrmAccessMine(orgId)
  const { canWrite } = selectMyAccess(mineRows, spaceId)
  const { accounts, isPending, isLoadingError, truncated, createAccount, updateAccount } = useCrmAccounts({ spaceId, orgId, meId })
  // 担当にできる人 = 営業のチェックがある人（名前は space のメンバー一覧から）
  const { owners, ownerNameById } = useCrmOwners({ spaceId, orgId, meId })

  // 絞り込みと選択（URL に残す。入口の既定は「全員」）
  const initialOwner = searchParams.get('owner')
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>(initialOwner && initialOwner !== '' ? initialOwner : 'all')
  const [query, setQuery] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(searchParams.get('account'))
  const { sort, onSort } = useCrmListSort(SORT_KEYS)

  const [draftName, setDraftName] = useState('')

  const changeOwnerFilter = useCallback((next: OwnerFilter) => {
    setOwnerFilter(next)
    replaceQuery('owner', next === 'all' ? null : next)
  }, [])

  // 一覧が今表示に使っている条件（見方の保存・今の見方の判定に使う）
  const viewFilters = useMemo(() => pickViewFilters('Account', { owner: ownerFilter, archived: showArchived ? '1' : null, sort: formatSort(sort) }), [ownerFilter, showArchived, sort])

  // 保存した見方を当てる（並べ方は CrmSavedViewsMenu が URL に書く）
  const applyView = useCallback(
    (patch: Record<string, string | null>) => {
      changeOwnerFilter(patch.owner ?? 'all')
      setShowArchived(patch.archived === '1')
    },
    [changeOwnerFilter]
  )

  // URL の ?account= が変わったら選択に反映する（一覧を開いたまま LeftNav のリンクで別の取引先へ・ブラウザの戻る）。
  // 自分で選んだ・閉じたときも URL を同じ値に書くので、変わったときだけ追う（初回は初期値で足りる）。
  // 読むのはブラウザの URL（urlSearchStore）。閉じる処理の replaceQuery は Next.js に伝わらず、useSearchParams は
  // 開いていたときの値のままなので、閉じた直後に同じ取引先のリンクを押しても変化に見えない。
  // サーバーでの描画と、その直後の hydration だけは Next.js の値を使う
  const accountParam = useSyncExternalStore(subscribeUrlSearch, readAccountParam, () => searchParams.get('account'))
  const prevAccountParam = useRef(accountParam)
  useEffect(() => {
    if (prevAccountParam.current === accountParam) return
    prevAccountParam.current = accountParam
    setSelectedId(accountParam === '' ? null : accountParam)
  }, [accountParam])

  const select = useCallback((id: string | null) => {
    setSelectedId(id)
    replaceQuery('account', id)
  }, [])

  // 読み込みの上限を超えた space で 2 文字以上を打ったときだけ、サーバーに問い合わせる（上限内は手元で絞る）。
  // 送るのは打鍵が落ち着いてから。待っている間と結果が来るまでは、手元の全件を出しておく
  const settledQuery = useDebouncedValue(truncated ? query : '', CRM_SEARCH_DEBOUNCE_MS)
  const useServerSearch = truncated && isServerSearchQuery(query)
  const search = useCrmServerSearch('accounts', spaceId, settledQuery, {
    enabled: truncated && isServerSearchQuery(settledQuery),
  })
  const searchRows = useServerSearch ? search.data : undefined
  // サーバーの行も、手元で直した最新の値に差し替える
  const sourceRows = useMemo(() => (searchRows ? overlayLocalRows(searchRows, accounts) : accounts), [searchRows, accounts])
  const searchSettled = settledQuery === query
  const searching = useServerSearch && (!searchSettled || !searchRows || search.isFetching)

  // サーバーの結果にも、担当などの絞り込みを手元で同じようにかける
  const filtered = useMemo(
    () => filterAccounts(sourceRows, { ownerFilter, meId, query, showArchived }),
    [sourceRows, ownerFilter, meId, query, showArchived]
  )
  // 見出しで選んだ列で並べる
  const visible = useMemo(
    () =>
      sortRows(filtered, sort, (a) => {
        switch (sort?.key) {
          case 'name':
            return a.name
          case 'number':
            return a.account_number
          case 'phone':
            return a.phone
          case 'owner':
            return a.owner_id ? ownerNameById.get(a.owner_id) : null
          case 'updated':
            return timeSortKey(a.updated_at)
          default:
            return null
        }
      }),
    [filtered, sort, ownerNameById]
  )

  // まとめて変えられるのは、手元の一覧にある行だけ（サーバー検索で見つけた行は更新関数が書けない）
  const localIds = useMemo(() => new Set(accounts.map((a) => a.id)), [accounts])
  const selectableIds = useMemo(() => visible.filter((r) => localIds.has(r.id)).map((r) => r.id), [visible, localIds])
  const selection = useCrmSelection(selectableIds, { enabled: canWrite })

  const similar = useMemo(
    () => (draftName.trim() === '' ? [] : findSimilarAccounts(accounts, { name: draftName })),
    [accounts, draftName]
  )

  // 右の Inspector（取引先 ⇄ 責任者の行き来もここで持つ）
  useCrmInspector({
    orgId,
    spaceId,
    // 選択モードの間は詳細を閉じる（まとめて変更と詳細での変更が、同じ行で重ならないように）
    selection: selectedId && !selection.selectMode ? { kind: 'account', id: selectedId } : null,
    onClose: () => select(null),
  })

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
        <CrmSavedViewsMenu spaceId={spaceId} orgId={orgId} meId={meId} sobject="Account" current={viewFilters} onApply={applyView} />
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
        <div className="ml-auto flex items-center gap-4">
          {canWrite && <CrmSelectModeButton active={selection.selectMode} onClick={selection.toggleMode} />}
          <CsvExportButton
            spaceId={spaceId}
            sobject="Account"
            rows={visible}
            getLookups={() => ({ accountNameById: new Map(accounts.map((a) => [a.id, a.name])) })}
          />
          <label className="flex items-center gap-1.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
              className="h-3.5 w-3.5 rounded border-gray-300 accent-indigo-600"
            />
            アーカイブも表示
          </label>
        </div>
      </div>

      {useServerSearch && (
        <ServerSearchStatus searching={searching} hasMore={search.hasMore && !search.isPlaceholderData && searchSettled} />
      )}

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
            className="w-full h-8 px-3 text-sm text-gray-900 bg-surface border border-dashed border-gray-300 rounded-md hover:border-gray-400 focus:outline-none focus:border-solid focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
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
        <SortHeaderCell label="取引先名" sortKey="name" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="番号" sortKey="number" defaultDir="asc" sort={sort} onSort={onSort} className="hidden md:block" />
        <SortHeaderCell label="電話" sortKey="phone" defaultDir="asc" sort={sort} onSort={onSort} className="hidden md:block" />
        <SortHeaderCell label="担当" sortKey="owner" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="更新" sortKey="updated" defaultDir="desc" sort={sort} onSort={onSort} className="hidden md:block" />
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
                  selectMode={selection.selectMode}
                  checked={selection.isChecked(account.id)}
                  selectable={localIds.has(account.id)}
                  onSelect={select}
                  onToggle={selection.toggle}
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

      {selection.selectMode && (
        <CrmBulkBar
          selectedIds={selection.selectedIds}
          visibleCount={selectableIds.length}
          allChecked={selection.allChecked}
          onToggleAll={selection.toggleAll}
          onExit={selection.exit}
          onDeselect={selection.deselect}
          onBusyChange={selection.setLocked}
          owners={owners}
          updateOwner={(id, ownerId, options) => updateAccount(id, { owner_id: ownerId }, options)}
        />
      )}
    </div>
  )
}
