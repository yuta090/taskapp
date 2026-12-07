'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, CircleDashed, MagnifyingGlass } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { useCrmInspector } from '@/components/crm/useCrmInspector'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { SortHeaderCell } from '@/components/crm/SortHeaderCell'
import { useCrmListSort } from '@/components/crm/useCrmListSort'
import { CrmSavedViewsMenu } from '@/components/crm/CrmSavedViewsMenu'
import { pickViewFilters } from '@/lib/crm/savedViews'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'
import { useCrmLeads, CRM_LEADS_MAX_ROWS } from '@/lib/hooks/useCrmLeads'
import { useCrmLeadStatuses } from '@/lib/hooks/useCrmLeadStatuses'
import { useCrmOwners } from '@/lib/hooks/useCrmOwners'
import { useCrmServerSearch } from '@/lib/hooks/useCrmServerSearch'
import { useDebouncedValue } from '@/lib/hooks/useDebouncedValue'
import { ServerSearchStatus } from '@/components/crm/ServerSearchStatus'
import { CsvExportButton } from '@/components/crm/CsvExportButton'
import { CrmBulkBar, CrmSelectModeButton } from '@/components/crm/CrmBulkBar'
import { useCrmSelection } from '@/components/crm/useCrmSelection'
import { CRM_SEARCH_DEBOUNCE_MS, isServerSearchQuery, overlayLocalRows } from '@/lib/crm/serverSearch'
import type { OwnerFilter } from '@/lib/crm/accountSearch'
import { isLeadUntouched, LEAD_UNTOUCHED_LABEL } from '@/lib/crm/followUp'
import { filterLeads, filterLeadsByQuery, LEAD_STATUS_VIEWS, type LeadStatusView } from '@/lib/crm/leadSearch'
import { formatMonthDayJst } from '@/lib/crm/time'
import { formatSort, sortRows, timeSortKey } from '@/lib/crm/listSort'
import type { CrmLead } from '@/types/database'

interface LeadsClientProps {
  orgId: string
  spaceId: string
}

const ROW_HEIGHT = 44
const SKELETON_ROWS = 8
const NOT_SELECTABLE_TITLE = '検索で見つけた行はまとめて変えられません'
// 列の幅（ヘッダーと行で同じにする）。列は 氏名 → 会社名 → 電話 → 状況 → 担当 → 作成日 → 注意。
// 右に Inspector（400px）が開くと本体が狭くなるので、広い画面（2xl）だけ全列を出し、
// md〜は 氏名・会社名・状況・注意、スマホは 氏名・状況 に絞る
const GRID =
  'grid grid-cols-[minmax(0,1fr)_88px] md:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_88px_104px] 2xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1.2fr)_120px_88px_72px_56px_104px] items-center gap-3 px-4'
// 見出しを押して並べられる列（URL の ?sort=name / ?sort=-created）
const SORT_KEYS = ['name', 'company', 'phone', 'status', 'owner', 'created'] as const
const MD_ONLY = 'hidden md:block 2xl:block'
const WIDE_ONLY = 'hidden 2xl:block'

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function LeadRowView({
  lead,
  statusLabel,
  ownerName,
  untouched,
  selected,
  selectMode,
  checked,
  selectable,
  onSelect,
  onToggle,
  top,
}: {
  lead: CrmLead
  statusLabel: string
  ownerName: string
  untouched: boolean
  selected: boolean
  selectMode: boolean
  checked: boolean
  selectable: boolean
  onSelect: (id: string) => void
  onToggle: (id: string) => void
  top: number
}) {
  const activate = () => (selectMode ? (selectable ? onToggle(lead.id) : undefined) : onSelect(lead.id))
  return (
    <div
      {...(selectMode
        ? {
            role: 'checkbox',
            'aria-checked': checked,
            'aria-label': lead.name,
            ...(selectable ? {} : { 'aria-disabled': true, title: NOT_SELECTABLE_TITLE }),
          }
        : { role: 'button', 'aria-pressed': selected })}
      tabIndex={0}
      data-testid={`crm-lead-row-${lead.id}`}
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
        <span className="truncate">{lead.name}</span>
      </span>
      <span className={`text-gray-500 truncate ${MD_ONLY}`}>{lead.company}</span>
      <span className={`text-gray-500 truncate ${WIDE_ONLY}`}>{lead.phone ?? lead.mobile_phone ?? ''}</span>
      <span className="text-gray-500 truncate">{statusLabel}</span>
      <span className={`text-gray-500 truncate ${WIDE_ONLY}`}>{ownerName}</span>
      <span className={`text-gray-400 text-xs tabular-nums ${WIDE_ONLY}`}>{formatMonthDayJst(lead.created_at)}</span>
      <span className={`min-w-0 ${MD_ONLY}`}>
        {untouched && (
          // 色だけに頼らず、アイコンと文言を併記する
          <span
            title={LEAD_UNTOUCHED_LABEL}
            className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-orange-100 bg-orange-50 px-2 py-0.5 text-2xs font-medium text-orange-ink"
          >
            <CircleDashed aria-hidden />
            {LEAD_UNTOUCHED_LABEL}
          </span>
        )}
      </span>
    </div>
  )
}

export function LeadsClient({ orgId, spaceId }: LeadsClientProps) {
  const searchParams = useSearchParams()

  // 絞り込みと選択（URL に残す。入口の既定は「全員」・状況は「すべて」・取引開始済みは出さない）
  const initialOwner = searchParams.get('owner')
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>(initialOwner && initialOwner !== '' ? initialOwner : 'all')
  const [statusView, setStatusView] = useState<LeadStatusView>('all')
  const [includeConverted, setIncludeConverted] = useState(searchParams.get('converted') === '1')
  // 検索欄は、読み込みの上限を超えた space にだけ出す（上限内は今までどおり、検索欄なし）
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(searchParams.get('lead'))
  const { sort, onSort } = useCrmListSort(SORT_KEYS)

  // リードの読み込みは自分のチェックの確認を待たない（権限が無ければ RLS が 0 件を返す）。同じ階層で並べて始める
  const { meId } = useCrmPermissions(orgId, spaceId)
  const { rows: mineRows } = useCrmAccessMine(orgId)
  const { canWrite } = selectMyAccess(mineRows, spaceId)
  const { leads, convertedLeads, isPending, isLoadingError, truncated, createLead, updateLead } = useCrmLeads({
    spaceId,
    orgId,
    meId,
    includeConverted,
  })
  const { statuses, defaultStatus, statusLabels } = useCrmLeadStatuses({ spaceId })
  const { ownerNameById, owners } = useCrmOwners({ spaceId, orgId, meId })
  const defaultStatusName = defaultStatus?.api_name ?? null

  const [draftLastName, setDraftLastName] = useState('')
  const [draftCompany, setDraftCompany] = useState('')
  const lastNameRef = useRef<HTMLInputElement>(null)
  const companyRef = useRef<HTMLInputElement>(null)

  const changeOwnerFilter = useCallback((next: OwnerFilter) => {
    setOwnerFilter(next)
    replaceQuery('owner', next === 'all' ? null : next)
  }, [])

  const changeIncludeConverted = useCallback((next: boolean) => {
    setIncludeConverted(next)
    replaceQuery('converted', next ? '1' : null)
  }, [])

  // 一覧が今表示に使っている条件（見方の保存・今の見方の判定に使う）
  const viewFilters = useMemo(() => pickViewFilters('Lead', { owner: ownerFilter, status: statusView, converted: includeConverted ? '1' : null, sort: formatSort(sort) }), [ownerFilter, statusView, includeConverted, sort])

  // 保存した見方を当てる（並べ方は CrmSavedViewsMenu が URL に書く）
  const applyView = useCallback(
    (patch: Record<string, string | null>) => {
      changeOwnerFilter(patch.owner ?? 'all')
      setStatusView(LEAD_STATUS_VIEWS.find((v) => v.id === patch.status)?.id ?? 'all')
      changeIncludeConverted(patch.converted === '1')
    },
    [changeOwnerFilter, changeIncludeConverted]
  )

  const select = useCallback((id: string | null) => {
    setSelectedId(id)
    replaceQuery('lead', id)
  }, [])

  // 未変換 + （チェックを付けたとき）取引開始済み。変換の直後は同じ行が両方に入りうるので、id で 1 件にして更新の新しい順に並べる
  const rows = useMemo(() => {
    if (!includeConverted) return leads
    const seen = new Set<string>()
    const merged: CrmLead[] = []
    for (const lead of [...leads, ...convertedLeads]) {
      if (seen.has(lead.id)) continue
      seen.add(lead.id)
      merged.push(lead)
    }
    return merged.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
  }, [leads, convertedLeads, includeConverted])

  // 上限を超えた space で 2 文字以上を打ったときだけ、サーバーに問い合わせる。
  // 送るのは打鍵が落ち着いてから。待っている間と結果が来るまでは、手元の全件を出しておく
  const activeQuery = truncated ? query : ''
  const settledQuery = useDebouncedValue(activeQuery, CRM_SEARCH_DEBOUNCE_MS)
  const useServerSearch = truncated && isServerSearchQuery(activeQuery)
  const search = useCrmServerSearch('leads', spaceId, settledQuery, {
    enabled: truncated && isServerSearchQuery(settledQuery),
    includeConverted,
  })
  const searchRows = useServerSearch ? search.data : undefined
  // サーバーの行も、手元で直した最新の値に差し替える
  const sourceRows = useMemo(() => (searchRows ? overlayLocalRows(searchRows, rows) : rows), [searchRows, rows])
  const searchSettled = settledQuery === activeQuery
  const searching = useServerSearch && (!searchSettled || !searchRows || search.isFetching)

  // サーバーの結果にも、担当・状況などの絞り込みを手元で同じようにかける
  const filtered = useMemo(
    () =>
      filterLeads(activeQuery === '' ? sourceRows : filterLeadsByQuery(sourceRows, activeQuery), {
        ownerFilter,
        meId,
        statusView,
        includeConverted,
        defaultStatus: defaultStatusName,
      }),
    [sourceRows, activeQuery, ownerFilter, meId, statusView, includeConverted, defaultStatusName]
  )
  // 見出しで選んだ列で並べる（状況は選択肢の並び順。ラベルの五十音ではない）
  const visible = useMemo(() => {
    const statusOrder = new Map(statuses.map((s, i) => [s.api_name, i]))
    return sortRows(filtered, sort, (l) => {
      switch (sort?.key) {
        case 'name':
          return l.name
        case 'company':
          return l.company
        case 'phone':
          return l.phone ?? l.mobile_phone
        case 'status':
          return statusOrder.get(l.status)
        case 'owner':
          return l.owner_id ? ownerNameById.get(l.owner_id) : null
        case 'created':
          return timeSortKey(l.created_at)
        default:
          return null
      }
    })
  }, [filtered, sort, statuses, ownerNameById])
  // まとめて変えられるのは、手元の一覧にある行だけ（サーバー検索で見つけた行は更新関数が書けない）
  const localIds = useMemo(() => new Set(leads.map((r) => r.id)), [leads])
  const selectableIds = useMemo(() => visible.filter((r) => localIds.has(r.id)).map((r) => r.id), [visible, localIds])
  const selection = useCrmSelection(selectableIds, { enabled: canWrite && !includeConverted })

  // 書き出すのは未変換のリードだけ（取引開始済みは取り込むと、ふつうのリードに戻ってしまうため）
  const exportRows = useMemo(() => visible.filter((l) => !l.is_converted), [visible])

  // 右の Inspector（取引の開始のパネルもここ）
  useCrmInspector({
    orgId,
    spaceId,
    // 選択モードの間は詳細を閉じる（まとめて変更と詳細での変更が、同じ行で重ならないように）
    selection: selectedId && !selection.selectMode ? { kind: 'lead', id: selectedId } : null,
    onClose: () => select(null),
    includeConvertedLeads: includeConverted,
  })

  const submitCreate = useCallback(() => {
    if (!canWrite) return
    const lastName = draftLastName.trim()
    const company = draftCompany.trim()
    // 姓と会社名はどちらも要る。足りない方の欄へ進める
    if (lastName === '') {
      lastNameRef.current?.focus()
      return
    }
    if (company === '') {
      companyRef.current?.focus()
      return
    }
    setDraftLastName('')
    setDraftCompany('')
    createLead({ last_name: lastName, company, owner_id: meId })
      .then((created) => select(created.id))
      .catch((err) => {
        // 失敗したら、打った内容を入力欄へ戻す
        setDraftLastName((current) => (current === '' ? lastName : current))
        setDraftCompany((current) => (current === '' ? company : current))
        toast.error(errorText(err, 'リードを作れませんでした'))
      })
  }, [draftLastName, draftCompany, canWrite, createLead, meId, select])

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
  const createInputClass =
    'w-full h-8 px-3 text-sm text-gray-900 bg-surface border border-dashed border-gray-300 rounded-md hover:border-gray-400 focus:outline-none focus:border-solid focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500'

  const showSkeleton = isPending && rows.length === 0
  const now = new Date()

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-surface">
      {/* 絞り込み */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-gray-100">
        <CrmSavedViewsMenu spaceId={spaceId} orgId={orgId} meId={meId} sobject="Lead" current={viewFilters} onApply={applyView} />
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

        <span className="ml-2 text-xs text-gray-500">状況</span>
        {LEAD_STATUS_VIEWS.map((view) => (
          <button
            key={view.id}
            type="button"
            aria-pressed={statusView === view.id}
            onClick={() => setStatusView(view.id)}
            className={toggleClass(statusView === view.id)}
          >
            {view.label}
          </button>
        ))}

        <label className="ml-2 flex items-center gap-1.5 text-xs text-gray-700">
          <input type="checkbox" checked={includeConverted} onChange={(e) => changeIncludeConverted(e.target.checked)} />
          取引開始済みも
        </label>

        {truncated && (
          <div className="relative ml-auto w-full md:w-64">
            <MagnifyingGlass className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-sm" aria-hidden />
            <input
              type="search"
              aria-label="リードを絞り込む"
              placeholder="氏名・会社名・メール・電話で絞る"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="w-full h-7 pl-7 pr-2 text-xs text-gray-900 bg-surface border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
            />
          </div>
        )}
      </div>

      <div className="flex items-center gap-4 px-4 py-1.5 border-b border-gray-100 text-xs text-gray-500">
        <span className="tabular-nums">{visible.length} 件</span>
        <div className="ml-auto flex items-center gap-2">
          {canWrite && !includeConverted && (
            <CrmSelectModeButton active={selection.selectMode} onClick={selection.toggleMode} />
          )}
          {includeConverted && <span className="text-[11px] text-gray-400">取引開始済みのリードは書き出しません</span>}
          <CsvExportButton spaceId={spaceId} sobject="Lead" rows={exportRows} />
        </div>
      </div>

      {useServerSearch && (
        <ServerSearchStatus searching={searching} hasMore={search.hasMore && !search.isPlaceholderData && searchSettled} />
      )}

      {/* 作成の 1 行（編集できる人だけ）: 姓 + 会社名を打って Enter */}
      {canWrite && (
        <div
          className="flex flex-col gap-2 px-4 py-2 border-b border-gray-100 md:flex-row"
          onKeyDown={(e) => {
            // 日本語の変換を確定する Enter では作らない
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              submitCreate()
            }
          }}
        >
          <input
            ref={lastNameRef}
            type="text"
            aria-label="姓を入力"
            placeholder="姓を入力"
            value={draftLastName}
            onChange={(e) => setDraftLastName(e.target.value)}
            className={`md:w-48 ${createInputClass}`}
          />
          <input
            ref={companyRef}
            type="text"
            aria-label="会社名を入力"
            placeholder="会社名を入力して Enter"
            value={draftCompany}
            onChange={(e) => setDraftCompany(e.target.value)}
            className={`flex-1 min-w-0 ${createInputClass}`}
          />
        </div>
      )}

      {/* 一覧のヘッダー */}
      <div
        data-testid="crm-leads-header"
        className={`${GRID} h-8 border-b border-gray-200 bg-gray-50 text-2xs font-medium text-gray-500`}
      >
        <SortHeaderCell label="氏名" sortKey="name" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="会社名" sortKey="company" defaultDir="asc" sort={sort} onSort={onSort} className={MD_ONLY} />
        <SortHeaderCell label="電話" sortKey="phone" defaultDir="asc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <SortHeaderCell label="状況" sortKey="status" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="担当" sortKey="owner" defaultDir="asc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <SortHeaderCell label="作成日" sortKey="created" defaultDir="desc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <span className={MD_ONLY}>注意</span>
      </div>

      {/* 一覧（仮想化。5,000 件でも描くのは見える分だけ） */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
        {showSkeleton ? (
          <div data-testid="crm-leads-skeleton" aria-hidden>
            {Array.from({ length: SKELETON_ROWS }, (_, i) => (
              <div key={i} className="h-11 border-b border-gray-100 px-4 flex items-center">
                <div className="h-3 w-48 rounded bg-gray-100" />
              </div>
            ))}
          </div>
        ) : isLoadingError && rows.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">リードを読み込めませんでした。画面を開き直してください。</p>
        ) : rows.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">
            リードがまだありません。{canWrite && '上の欄に姓と会社名を入れ、Enter を押すと作れます。'}
          </p>
        ) : visible.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">条件に合うリードはありません</p>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vItem) => {
              const lead = visible[vItem.index]
              if (!lead) return null
              return (
                <LeadRowView
                  key={lead.id}
                  lead={lead}
                  statusLabel={statusLabels.get(lead.status) ?? lead.status}
                  ownerName={lead.owner_id ? (ownerNameById.get(lead.owner_id) ?? '') : ''}
                  untouched={isLeadUntouched(lead, defaultStatusName, now)}
                  selected={lead.id === selectedId}
                  selectMode={selection.selectMode}
                  checked={selection.isChecked(lead.id)}
                  selectable={localIds.has(lead.id)}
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
            更新の新しい {CRM_LEADS_MAX_ROWS.toLocaleString('ja-JP')} 件までを表示しています。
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
          updateOwner={(id, ownerId, options) => updateLead(id, { owner_id: ownerId }, options)}
        />
      )}
    </div>
  )
}
