'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, MagnifyingGlass } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { AccountPicker } from '@/components/crm/AccountPicker'
import { useCrmInspector } from '@/components/crm/useCrmInspector'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { SortHeaderCell } from '@/components/crm/SortHeaderCell'
import { useCrmListSort } from '@/components/crm/useCrmListSort'
import { CrmSavedViewsMenu } from '@/components/crm/CrmSavedViewsMenu'
import { pickViewFilters } from '@/lib/crm/savedViews'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'
import { useCrmAccounts } from '@/lib/hooks/useCrmAccounts'
import { useCrmContacts, CRM_CONTACTS_MAX_ROWS } from '@/lib/hooks/useCrmContacts'
import { useCrmOwners } from '@/lib/hooks/useCrmOwners'
import { useCrmServerSearch } from '@/lib/hooks/useCrmServerSearch'
import { useDebouncedValue } from '@/lib/hooks/useDebouncedValue'
import { ServerSearchStatus } from '@/components/crm/ServerSearchStatus'
import { CsvExportButton } from '@/components/crm/CsvExportButton'
import { CrmBulkBar, CrmSelectModeButton } from '@/components/crm/CrmBulkBar'
import { useCrmSelection } from '@/components/crm/useCrmSelection'
import { CRM_SEARCH_DEBOUNCE_MS, isServerSearchQuery, matchingAccountIds, overlayLocalRows } from '@/lib/crm/serverSearch'
import type { OwnerFilter } from '@/lib/crm/accountSearch'
import { filterContacts, kanaOf } from '@/lib/crm/contactSearch'
import { formatMonthDayJst } from '@/lib/crm/time'
import { formatSort, sortRows, timeSortKey } from '@/lib/crm/listSort'
import type { CrmContact } from '@/types/database'

interface ContactsClientProps {
  orgId: string
  spaceId: string
}

const ROW_HEIGHT = 44
const SKELETON_ROWS = 8
const NOT_SELECTABLE_TITLE = '検索で見つけた行はまとめて変えられません'
// 列の幅（ヘッダーと行で同じにする）。列の並びは Portal の責任者の一覧（名前 → フリガナ → 取引先 → 役職 → 電話 → メール）に合わせ、
// そのあとに 担当・更新。右に Inspector（400px）が開くと本体が狭くなるので、広い画面（2xl）だけ全列を出し、
// md〜は 名前・取引先・電話・担当、スマホは 名前・担当 に絞る
const GRID =
  'grid grid-cols-[minmax(0,1fr)_72px] md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_120px_72px] 2xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.2fr)_96px_120px_minmax(0,1.4fr)_72px_56px] items-center gap-3 px-4'
// 見出しを押して並べられる列（URL の ?sort=name / ?sort=-updated）
const SORT_KEYS = ['name', 'kana', 'account', 'title', 'phone', 'email', 'owner', 'updated'] as const
const MD_ONLY = 'hidden md:block 2xl:block'
const WIDE_ONLY = 'hidden 2xl:block'

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function ContactRowView({
  contact,
  kana,
  accountName,
  ownerName,
  selected,
  selectMode,
  checked,
  selectable,
  onSelect,
  onToggle,
  top,
}: {
  contact: CrmContact
  kana: string
  accountName: string
  ownerName: string
  selected: boolean
  selectMode: boolean
  checked: boolean
  selectable: boolean
  onSelect: (id: string) => void
  onToggle: (id: string) => void
  top: number
}) {
  const activate = () => (selectMode ? (selectable ? onToggle(contact.id) : undefined) : onSelect(contact.id))
  return (
    <div
      {...(selectMode
        ? {
            role: 'checkbox',
            'aria-checked': checked,
            'aria-label': contact.name,
            ...(selectable ? {} : { 'aria-disabled': true, title: NOT_SELECTABLE_TITLE }),
          }
        : { role: 'button', 'aria-pressed': selected })}
      tabIndex={0}
      data-testid={`crm-contact-row-${contact.id}`}
      onClick={activate}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          activate()
        }
      }}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW_HEIGHT, transform: `translateY(${top}px)` }}
      className={`${GRID} border-b border-gray-100 cursor-pointer text-sm text-gray-900 transition-colors ${
        selectMode && checked ? 'bg-indigo-50' : selected && !selectMode ? 'bg-gray-100' : 'hover:bg-gray-50'
      }`}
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
        <span className="truncate">{contact.name}</span>
      </span>
      <span className={`text-gray-500 truncate ${WIDE_ONLY}`}>{kana}</span>
      <span className={`text-gray-500 truncate ${MD_ONLY}`}>{accountName}</span>
      <span className={`text-gray-500 truncate ${WIDE_ONLY}`}>{contact.title ?? ''}</span>
      <span className={`text-gray-500 truncate ${MD_ONLY}`}>{contact.phone ?? contact.mobile_phone ?? ''}</span>
      <span className={`text-gray-500 truncate ${WIDE_ONLY}`}>{contact.email ?? ''}</span>
      <span className="text-gray-500 truncate">{ownerName}</span>
      <span className={`text-gray-400 text-xs tabular-nums ${WIDE_ONLY}`}>{formatMonthDayJst(contact.updated_at)}</span>
    </div>
  )
}

export function ContactsClient({ orgId, spaceId }: ContactsClientProps) {
  const searchParams = useSearchParams()

  // 責任者の読み込みは自分のチェックの確認を待たない（権限が無ければ RLS が 0 件を返す）。同じ階層で並べて始める
  const { meId } = useCrmPermissions(orgId, spaceId)
  const { rows: mineRows } = useCrmAccessMine(orgId)
  const { canWrite } = selectMyAccess(mineRows, spaceId)
  const { contacts, isPending, isLoadingError, truncated, createContact, updateContact } = useCrmContacts({ spaceId, orgId, meId })
  // 取引先の名前の表示・検索・作成の取引先の選択に使う（キャッシュがあればすぐ出る）
  const { accounts, isPending: accountsPending } = useCrmAccounts({ spaceId, orgId, meId })
  const { owners, ownerNameById } = useCrmOwners({ spaceId, orgId, meId })

  const accountNameById = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts])
  const accountNameOf = useCallback(
    (accountId: string | null) => (accountId ? (accountNameById.get(accountId) ?? '') : ''),
    [accountNameById]
  )

  // 絞り込みと選択（URL に残す。入口の既定は「全員」）
  const initialOwner = searchParams.get('owner')
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>(initialOwner && initialOwner !== '' ? initialOwner : 'all')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(searchParams.get('contact'))
  const { sort, onSort } = useCrmListSort(SORT_KEYS)

  const [draftLastName, setDraftLastName] = useState('')
  const [draftAccountId, setDraftAccountId] = useState<string | null>(null)
  const [needAccount, setNeedAccount] = useState(false)
  const pickerRef = useRef<HTMLInputElement>(null)

  const changeOwnerFilter = useCallback((next: OwnerFilter) => {
    setOwnerFilter(next)
    replaceQuery('owner', next === 'all' ? null : next)
  }, [])

  // 一覧が今表示に使っている条件（見方の保存・今の見方の判定に使う）
  const viewFilters = useMemo(() => pickViewFilters('Contact', { owner: ownerFilter, sort: formatSort(sort) }), [ownerFilter, sort])

  // 保存した見方を当てる（並べ方は CrmSavedViewsMenu が URL に書く）
  const applyView = useCallback(
    (patch: Record<string, string | null>) => {
      changeOwnerFilter(patch.owner ?? 'all')
    },
    [changeOwnerFilter]
  )

  const select = useCallback((id: string | null) => {
    setSelectedId(id)
    replaceQuery('contact', id)
  }, [])

  // 読み込みの上限を超えた space で 2 文字以上を打ったときだけ、サーバーに問い合わせる（上限内は手元で絞る）。
  // 送るのは打鍵が落ち着いてから。待っている間と結果が来るまでは、手元の全件を出しておく
  const settledQuery = useDebouncedValue(truncated ? query : '', CRM_SEARCH_DEBOUNCE_MS)
  const searchEnabled = truncated && isServerSearchQuery(settledQuery)
  const useServerSearch = truncated && isServerSearchQuery(query)
  // 手元の検索は取引先名にも当たるので、取引先名が当たった取引先の責任者も探す
  const searchAccountIds = useMemo(
    () => (searchEnabled ? matchingAccountIds(accounts, settledQuery) : []),
    [searchEnabled, accounts, settledQuery]
  )
  const search = useCrmServerSearch('contacts', spaceId, settledQuery, {
    enabled: searchEnabled,
    accountIds: searchAccountIds,
  })
  const searchRows = useServerSearch ? search.data : undefined
  // サーバーの行も、手元で直した最新の値に差し替える
  const sourceRows = useMemo(() => (searchRows ? overlayLocalRows(searchRows, contacts) : contacts), [searchRows, contacts])
  const searchSettled = settledQuery === query
  const searching = useServerSearch && (!searchSettled || !searchRows || search.isFetching)

  // サーバーの結果にも、担当などの絞り込みを手元で同じようにかける
  const filtered = useMemo(
    () => filterContacts(sourceRows, { ownerFilter, meId, query, accountNameOf }),
    [sourceRows, ownerFilter, meId, query, accountNameOf]
  )
  // 見出しで選んだ列で並べる
  const visible = useMemo(
    () =>
      sortRows(filtered, sort, (c) => {
        switch (sort?.key) {
          case 'name':
            return c.name
          case 'kana':
            return kanaOf(c)
          case 'account':
            return accountNameOf(c.account_id)
          case 'title':
            return c.title
          case 'phone':
            return c.phone ?? c.mobile_phone
          case 'email':
            return c.email
          case 'owner':
            return c.owner_id ? ownerNameById.get(c.owner_id) : null
          case 'updated':
            return timeSortKey(c.updated_at)
          default:
            return null
        }
      }),
    [filtered, sort, accountNameOf, ownerNameById]
  )

  // まとめて変えられるのは、手元の一覧にある行だけ（サーバー検索で見つけた行は更新関数が書けない）
  const localIds = useMemo(() => new Set(contacts.map((r) => r.id)), [contacts])
  const selectableIds = useMemo(() => visible.filter((r) => localIds.has(r.id)).map((r) => r.id), [visible, localIds])
  const selection = useCrmSelection(selectableIds, { enabled: canWrite })

  // 右の Inspector（責任者 ⇄ 取引先の行き来もここで持つ）
  useCrmInspector({
    orgId,
    spaceId,
    // 選択モードの間は詳細を閉じる（まとめて変更と詳細での変更が、同じ行で重ならないように）
    selection: selectedId && !selection.selectMode ? { kind: 'contact', id: selectedId } : null,
    onClose: () => select(null),
  })

  const submitCreate = useCallback(() => {
    const lastName = draftLastName.trim()
    if (lastName === '' || !canWrite) return
    if (!draftAccountId) {
      // 取引先は必ず付ける（責任者は取引先の下に置く）。選んでもらうために、取引先の欄へ進める
      setNeedAccount(true)
      pickerRef.current?.focus()
      return
    }
    const accountId = draftAccountId
    setDraftLastName('')
    setDraftAccountId(null)
    setNeedAccount(false)
    createContact({ last_name: lastName, account_id: accountId, owner_id: meId })
      .then((created) => select(created.id))
      .catch((err) => {
        // 失敗したら、打った内容を入力欄へ戻す
        setDraftLastName((current) => (current === '' ? lastName : current))
        setDraftAccountId((current) => current ?? accountId)
        toast.error(errorText(err, '責任者を作れませんでした'))
      })
  }, [draftLastName, draftAccountId, canWrite, createContact, meId, select])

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
      active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-surface text-gray-700 border-gray-200 hover:bg-gray-50'
    }`

  const showSkeleton = isPending && contacts.length === 0
  const noAccountsYet = !accountsPending && accounts.length === 0

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-surface">
      {/* 絞り込み */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-gray-100">
        <CrmSavedViewsMenu spaceId={spaceId} orgId={orgId} meId={meId} sobject="Contact" current={viewFilters} onApply={applyView} />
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
            aria-label="責任者を絞り込む"
            placeholder="氏名・フリガナ・取引先・電話・メールで絞る"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full h-7 pl-7 pr-2 text-xs text-gray-900 bg-surface border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
          />
        </div>
      </div>

      <div className="flex items-center gap-4 px-4 py-1.5 border-b border-gray-100 text-xs text-gray-500">
        <span className="tabular-nums">{visible.length} 件</span>
        <div className="ml-auto flex items-center gap-2">
          {canWrite && <CrmSelectModeButton active={selection.selectMode} onClick={selection.toggleMode} />}
          <CsvExportButton spaceId={spaceId} sobject="Contact" rows={visible} getLookups={() => ({ accountNameById })} />
        </div>
      </div>

      {useServerSearch && (
        <ServerSearchStatus searching={searching} hasMore={search.hasMore && !search.isPlaceholderData && searchSettled} />
      )}

      {/* 作成の 1 行（編集できる人だけ）: 姓 + 取引先を選んで Enter */}
      {canWrite && (
        <div className="px-4 py-2 border-b border-gray-100">
          <div
            className="flex flex-col gap-2 md:flex-row"
            onKeyDown={(e) => {
              // 日本語の変換を確定する Enter では作らない。取引先の候補を選ぶ Enter は欄の側で止まっている
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submitCreate()
              }
            }}
          >
            <input
              type="text"
              aria-label="姓を入力"
              placeholder="姓を入力"
              value={draftLastName}
              onChange={(e) => setDraftLastName(e.target.value)}
              className="w-full md:w-48 h-8 px-3 text-sm text-gray-900 bg-surface border border-dashed border-gray-300 rounded-md hover:border-gray-400 focus:outline-none focus:border-solid focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
            />
            <AccountPicker
              ref={pickerRef}
              className="flex-1 min-w-0"
              accounts={accounts}
              value={draftAccountId}
              onChange={(id) => {
                setDraftAccountId(id)
                if (id) setNeedAccount(false)
              }}
              ariaLabel="取引先を選ぶ"
              placeholder="取引先を選んで Enter"
            />
          </div>
          {needAccount && <p className="mt-1.5 text-2xs text-red-600">取引先を選んでください</p>}
          {noAccountsYet && (
            <p className="mt-1.5 text-2xs text-gray-500">責任者は取引先につけて作ります。先に「取引先」タブで取引先を作ってください。</p>
          )}
        </div>
      )}

      {/* 一覧のヘッダー */}
      <div
        data-testid="crm-contacts-header"
        className={`${GRID} h-8 border-b border-gray-200 bg-gray-50 text-2xs font-medium text-gray-500`}
      >
        <SortHeaderCell label="名前" sortKey="name" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="フリガナ" sortKey="kana" defaultDir="asc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <SortHeaderCell label="取引先" sortKey="account" defaultDir="asc" sort={sort} onSort={onSort} className={MD_ONLY} />
        <SortHeaderCell label="役職" sortKey="title" defaultDir="asc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <SortHeaderCell label="電話" sortKey="phone" defaultDir="asc" sort={sort} onSort={onSort} className={MD_ONLY} />
        <SortHeaderCell label="メール" sortKey="email" defaultDir="asc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <SortHeaderCell label="担当" sortKey="owner" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="更新" sortKey="updated" defaultDir="desc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
      </div>

      {/* 一覧（仮想化。10,000 件でも描くのは見える分だけ） */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
        {showSkeleton ? (
          <div data-testid="crm-contacts-skeleton" aria-hidden>
            {Array.from({ length: SKELETON_ROWS }, (_, i) => (
              <div key={i} className="h-11 border-b border-gray-100 px-4 flex items-center">
                <div className="h-3 w-48 rounded bg-gray-100" />
              </div>
            ))}
          </div>
        ) : isLoadingError && contacts.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">責任者を読み込めませんでした。画面を開き直してください。</p>
        ) : contacts.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">
            責任者がまだいません。{canWrite && '上の欄に姓を入れて取引先を選び、Enter を押すと作れます。'}
          </p>
        ) : visible.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">条件に合う責任者はありません</p>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vItem) => {
              const contact = visible[vItem.index]
              if (!contact) return null
              return (
                <ContactRowView
                  key={contact.id}
                  contact={contact}
                  kana={kanaOf(contact)}
                  accountName={accountNameOf(contact.account_id)}
                  ownerName={contact.owner_id ? (ownerNameById.get(contact.owner_id) ?? '') : ''}
                  selected={contact.id === selectedId}
                  selectMode={selection.selectMode}
                  checked={selection.isChecked(contact.id)}
                  selectable={localIds.has(contact.id)}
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
            更新の新しい {CRM_CONTACTS_MAX_ROWS.toLocaleString('ja-JP')} 件までを表示しています。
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
          updateOwner={(id, ownerId, options) => updateContact(id, { owner_id: ownerId }, options)}
        />
      )}
    </div>
  )
}
