'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, MagnifyingGlass } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { AccountPicker } from '@/components/crm/AccountPicker'
import { FollowUpBadges } from '@/components/crm/FollowUpBadges'
import { useCrmInspector } from '@/components/crm/useCrmInspector'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { SortHeaderCell } from '@/components/crm/SortHeaderCell'
import { useCrmListSort } from '@/components/crm/useCrmListSort'
import { CrmSavedViewsMenu } from '@/components/crm/CrmSavedViewsMenu'
import { pickViewFilters } from '@/lib/crm/savedViews'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'
import { useCrmAccounts } from '@/lib/hooks/useCrmAccounts'
import { useCrmActivities, CRM_OPEN_ACTIVITIES_MAX_ROWS } from '@/lib/hooks/useCrmActivities'
import { useCrmOpportunities, CRM_OPPORTUNITIES_MAX_ROWS } from '@/lib/hooks/useCrmOpportunities'
import { useCrmOpportunityStages } from '@/lib/hooks/useCrmOpportunityStages'
import { useCrmOwners } from '@/lib/hooks/useCrmOwners'
import { useCrmServerSearch } from '@/lib/hooks/useCrmServerSearch'
import { useDebouncedValue } from '@/lib/hooks/useDebouncedValue'
import { ServerSearchStatus } from '@/components/crm/ServerSearchStatus'
import { CsvExportButton } from '@/components/crm/CsvExportButton'
import { CrmBulkBar, CrmSelectModeButton } from '@/components/crm/CrmBulkBar'
import { useCrmSelection } from '@/components/crm/useCrmSelection'
import { CRM_SEARCH_DEBOUNCE_MS, isServerSearchQuery, matchingAccountIds, overlayLocalRows } from '@/lib/crm/serverSearch'
import type { OwnerFilter } from '@/lib/crm/accountSearch'
import {
  FOLLOW_UP_ISSUES,
  FOLLOW_UP_TILE_LABEL,
  countFollowUps,
  followUpIssuesByOpportunity,
  type FollowUpIssue,
} from '@/lib/crm/followUp'
import { formatAmountYen, sortedStages } from '@/lib/crm/opportunityFields'
import {
  OPPORTUNITY_STATUS_VIEWS,
  countByStatusView,
  filterOpportunities,
  type OpportunityStatusView,
} from '@/lib/crm/opportunitySearch'
import { formatMonthDayJst } from '@/lib/crm/time'
import { formatSort, sortRows, timeSortKey } from '@/lib/crm/listSort'
import type { CrmOpportunity } from '@/types/database'

interface OpportunitiesClientProps {
  orgId: string
  spaceId: string
}

const ROW_HEIGHT = 44
const SKELETON_ROWS = 8
const NOT_SELECTABLE_TITLE = '検索で見つけた行はまとめて変えられません'
// 列の幅（ヘッダーと行で同じにする）。列の並びは Portal の商談の一覧（商談名 → 取引先 → フェーズ → 完了予定日 → 金額 → 担当）に合わせ、
// そのあとに 更新。右に Inspector（400px）が開くと本体が狭くなるので、広い画面（2xl）だけ全列を出し、
// md〜は 商談名・取引先・フェーズ・金額・担当、スマホは 商談名・担当 に絞る
const GRID =
  'grid grid-cols-[minmax(0,1fr)_72px] md:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_96px_104px_72px] 2xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_96px_96px_104px_72px_56px] items-center gap-3 px-4'
// 見出しを押して並べられる列（URL の ?sort=amount / ?sort=-close）
const SORT_KEYS = ['name', 'account', 'stage', 'close', 'amount', 'owner', 'updated'] as const
const MD_ONLY = 'hidden md:block 2xl:block'
const WIDE_ONLY = 'hidden 2xl:block'

const VIEW_IDS = new Set<string>(OPPORTUNITY_STATUS_VIEWS.map((v) => v.id))
// 抜け漏れのタイルを出す見方（進行中のもの。受注・失注の見方では出さない。Portal と同じ）
const FOLLOW_UP_VIEWS = new Set<OpportunityStatusView>(['open_all', 'pre_win', 'post_win'])
const NO_ISSUES: readonly FollowUpIssue[] = []

type Attention = 'all' | 'only'
const ATTENTIONS: ReadonlyArray<{ id: Attention; label: string }> = [
  { id: 'all', label: 'すべて' },
  { id: 'only', label: '要対応のみ' },
]

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function OpportunityRowView({
  opportunity,
  accountName,
  stageLabel,
  ownerName,
  issues,
  selected,
  selectMode,
  checked,
  selectable,
  onSelect,
  onToggle,
  top,
}: {
  opportunity: CrmOpportunity
  accountName: string
  stageLabel: string
  ownerName: string
  issues: readonly FollowUpIssue[]
  selected: boolean
  selectMode: boolean
  checked: boolean
  selectable: boolean
  onSelect: (id: string) => void
  onToggle: (id: string) => void
  top: number
}) {
  const activate = () => (selectMode ? (selectable ? onToggle(opportunity.id) : undefined) : onSelect(opportunity.id))
  return (
    <div
      {...(selectMode
        ? {
            role: 'checkbox',
            'aria-checked': checked,
            'aria-label': opportunity.name,
            ...(selectable ? {} : { 'aria-disabled': true, title: NOT_SELECTABLE_TITLE }),
          }
        : { role: 'button', 'aria-pressed': selected })}
      tabIndex={0}
      data-testid={`crm-opportunity-row-${opportunity.id}`}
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
      <span className="flex min-w-0 items-center gap-2">
        {selectMode && (
          <span
            aria-hidden
            className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border ${selectable ? '' : 'opacity-40'} ${checked ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-gray-300 bg-surface'}`}
          >
            {checked && <Check weight="bold" className="text-2xs" />}
          </span>
        )}
        <span className="truncate font-medium">{opportunity.name}</span>
        {/* 行の幅が足りないスマホでは出さない（「要対応のみ」の絞り込みで見つける） */}
        {issues.length > 0 && (
          <span className="hidden min-w-0 md:block">
            <FollowUpBadges issues={issues} />
          </span>
        )}
      </span>
      <span className={`text-gray-500 truncate ${MD_ONLY}`}>{accountName}</span>
      <span className={`text-gray-700 truncate ${MD_ONLY}`}>{stageLabel}</span>
      <span className={`text-gray-500 tabular-nums truncate ${WIDE_ONLY}`}>{opportunity.close_date.replaceAll('-', '/')}</span>
      <span className={`text-gray-700 tabular-nums text-right truncate ${MD_ONLY}`}>{formatAmountYen(opportunity.amount)}</span>
      <span className="text-gray-500 truncate">{ownerName}</span>
      <span className={`text-gray-400 text-xs tabular-nums ${WIDE_ONLY}`}>{formatMonthDayJst(opportunity.updated_at)}</span>
    </div>
  )
}

export function OpportunitiesClient({ orgId, spaceId }: OpportunitiesClientProps) {
  const searchParams = useSearchParams()

  // 商談の読み込みは自分のチェックの確認を待たない（権限が無ければ RLS が 0 件を返す）。同じ階層で並べて始める
  const { meId } = useCrmPermissions(orgId, spaceId)
  const { rows: mineRows } = useCrmAccessMine(orgId)
  const { canWrite } = selectMyAccess(mineRows, spaceId)
  // フェーズを先に読む（商談を作るときの既定のフェーズと、見方の判定に使う）
  const { stages } = useCrmOpportunityStages({ spaceId })
  const { opportunities, isPending, isLoadingError, truncated, createOpportunity, updateOpportunity } = useCrmOpportunities({ spaceId, orgId, meId })
  // 抜け漏れの判定に使う ToDo は、未完了の Task だけを別に読んだ一覧（全件は作った新しい順 10,000 件までで、
  // 古い未完了の ToDo が落ちるため使わない）。読み込みが終わるまでは判定しない（全部「ToDo なし」と誤って出さないため）
  const {
    openActivities,
    openPending,
    openLoadingError,
    openTruncated,
  } = useCrmActivities({ spaceId, orgId, meId, withOpen: true })
  // 取引先の名前の表示・検索・作成の取引先の選択に使う（キャッシュがあればすぐ出る）
  const { accounts, isPending: accountsPending } = useCrmAccounts({ spaceId, orgId, meId })
  const { owners, ownerNameById } = useCrmOwners({ spaceId, orgId, meId })

  const accountNameById = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts])
  const accountNameOf = useCallback(
    (accountId: string | null) => (accountId ? (accountNameById.get(accountId) ?? '') : ''),
    [accountNameById]
  )
  const stageLabelByName = useMemo(() => new Map(stages.map((s) => [s.api_name, s.label])), [stages])

  // 絞り込みと選択（URL に残す。入口の既定は「未完了すべて」「全員」）
  const initialOwner = searchParams.get('owner')
  const initialView = searchParams.get('view')
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>(initialOwner && initialOwner !== '' ? initialOwner : 'all')
  const [view, setView] = useState<OpportunityStatusView>(
    initialView && VIEW_IDS.has(initialView) ? (initialView as OpportunityStatusView) : 'open_all'
  )
  const [attention, setAttention] = useState<Attention>(searchParams.get('attention') === 'only' ? 'only' : 'all')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(searchParams.get('opportunity'))
  const { sort, onSort } = useCrmListSort(SORT_KEYS)

  const [draftName, setDraftName] = useState('')
  const [draftAccountId, setDraftAccountId] = useState<string | null>(null)
  const [needAccount, setNeedAccount] = useState(false)
  const pickerRef = useRef<HTMLInputElement>(null)

  const changeOwnerFilter = useCallback((next: OwnerFilter) => {
    setOwnerFilter(next)
    replaceQuery('owner', next === 'all' ? null : next)
  }, [])

  const changeView = useCallback((next: OpportunityStatusView) => {
    setView(next)
    replaceQuery('view', next === 'open_all' ? null : next)
  }, [])

  const changeAttention = useCallback((next: Attention) => {
    setAttention(next)
    replaceQuery('attention', next === 'all' ? null : next)
  }, [])

  // 一覧が今表示に使っている条件（見方の保存・今の見方の判定に使う）
  const viewFilters = useMemo(() => pickViewFilters('Opportunity', { owner: ownerFilter, view, attention, sort: formatSort(sort) }), [ownerFilter, view, attention, sort])

  // 保存した見方を当てる（並べ方は CrmSavedViewsMenu が URL に書く）
  const applyView = useCallback(
    (patch: Record<string, string | null>) => {
      changeOwnerFilter(patch.owner ?? 'all')
      changeView(patch.view && VIEW_IDS.has(patch.view) ? (patch.view as OpportunityStatusView) : 'open_all')
      changeAttention(patch.attention === 'only' ? 'only' : 'all')
    },
    [changeOwnerFilter, changeView, changeAttention]
  )

  const select = useCallback((id: string | null) => {
    setSelectedId(id)
    replaceQuery('opportunity', id)
  }, [])

  // 受注・失注の「直近 90 日」の基準になる今日。描画のたびに変えると手元の絞り込みが毎回やり直しになるので、開いた時点で固定する
  const [now] = useState(() => new Date())
  // 読み込みの上限を超えた space で 2 文字以上を打ったときだけ、サーバーに問い合わせる（上限内は手元で絞る）。
  // 送るのは打鍵が落ち着いてから。待っている間と結果が来るまでは、手元の全件を出しておく
  const settledQuery = useDebouncedValue(truncated ? query : '', CRM_SEARCH_DEBOUNCE_MS)
  const searchEnabled = truncated && isServerSearchQuery(settledQuery)
  const useServerSearch = truncated && isServerSearchQuery(query)
  // 手元の検索は取引先名にも当たるので、取引先名が当たった取引先の商談も探す
  const searchAccountIds = useMemo(
    () => (searchEnabled ? matchingAccountIds(accounts, settledQuery) : []),
    [searchEnabled, accounts, settledQuery]
  )
  const search = useCrmServerSearch('opportunities', spaceId, settledQuery, {
    enabled: searchEnabled,
    accountIds: searchAccountIds,
  })
  const searchRows = useServerSearch ? search.data : undefined
  // サーバーの行も、手元で直した最新の値に差し替える
  const sourceRows = useMemo(
    () => (searchRows ? overlayLocalRows(searchRows, opportunities) : opportunities),
    [searchRows, opportunities]
  )
  const searchSettled = settledQuery === query
  const searching = useServerSearch && (!searchSettled || !searchRows || search.isFetching)

  const filterBase = useMemo(
    () => ({ stages, now, ownerFilter, meId, query, accountNameOf }),
    [stages, now, ownerFilter, meId, query, accountNameOf]
  )
  // サーバーの結果にも、見方・担当などの絞り込みを手元で同じようにかける
  const inView = useMemo(() => filterOpportunities(sourceRows, { ...filterBase, view }), [sourceRows, filterBase, view])
  // 未完了の ToDo が上限で打ち切られたら、足りない分で「ToDo なし」と誤って出しうるので判定しない
  const followUpReady = !openPending && !openLoadingError && !openTruncated
  const issuesById = useMemo(
    () => (followUpReady ? followUpIssuesByOpportunity(sourceRows, openActivities, stages, now) : new Map<string, FollowUpIssue[]>()),
    [followUpReady, sourceRows, openActivities, stages, now]
  )
  // タイルの件数は「要対応のみ」で絞る前の、いま見ている商談の分
  const followUpCounts = useMemo(
    () => countFollowUps(new Map(inView.map((o) => [o.id, issuesById.get(o.id) ?? NO_ISSUES]))),
    [inView, issuesById]
  )
  const filtered = useMemo(
    // 判定できない間（読み込み中・失敗・打ち切り）は絞らない（全部が「抜け漏れなし」で空になるのを避ける）
    () => (attention === 'only' && followUpReady ? inView.filter((o) => (issuesById.get(o.id)?.length ?? 0) > 0) : inView),
    [inView, issuesById, attention, followUpReady]
  )
  // 見出しで選んだ列で並べる（フェーズは選択肢の並び順。ラベルの五十音ではない）。
  // stages は DB の sort_order, api_name の順で届くので、その位置を使う（sort_order が同じでも設定画面と同じ順になる）
  const visible = useMemo(() => {
    const stageOrder = new Map(stages.map((s, i) => [s.api_name, i]))
    return sortRows(filtered, sort, (o) => {
      switch (sort?.key) {
        case 'name':
          return o.name
        case 'account':
          return accountNameOf(o.account_id)
        case 'stage':
          return stageOrder.get(o.stage_name)
        case 'close':
          return o.close_date
        case 'amount':
          return o.amount
        case 'owner':
          return o.owner_id ? ownerNameById.get(o.owner_id) : null
        case 'updated':
          return timeSortKey(o.updated_at)
        default:
          return null
      }
    })
  }, [filtered, sort, stages, accountNameOf, ownerNameById])
  const counts = useMemo(() => countByStatusView(sourceRows, filterBase), [sourceRows, filterBase])
  // 合計は並べ替える前の行から足す（足す順で小数の端数が変わり、並べ替えで合計がずれないように）
  const totalAmount = useMemo(() => filtered.reduce((sum, o) => sum + (o.amount ?? 0), 0), [filtered])

  // まとめて変えられるのは、手元の一覧にある行だけ（サーバー検索で見つけた行は更新関数が書けない）
  const localIds = useMemo(() => new Set(opportunities.map((r) => r.id)), [opportunities])
  const selectableIds = useMemo(() => visible.filter((r) => localIds.has(r.id)).map((r) => r.id), [visible, localIds])
  const selection = useCrmSelection(selectableIds, { enabled: canWrite })
  // まとめて変えるフェーズの候補。有効なフェーズだけを、設定の並び順で
  const stageOptions = useMemo(
    () => sortedStages(stages.filter((s) => s.is_active)).map((s) => ({ value: s.api_name, label: s.label })),
    [stages]
  )

  // 右の Inspector（商談 ⇄ 取引先の行き来もここで持つ）
  useCrmInspector({
    orgId,
    spaceId,
    // 選択モードの間は詳細を閉じる（まとめて変更と詳細での変更が、同じ行で重ならないように）
    selection: selectedId && !selection.selectMode ? { kind: 'opportunity', id: selectedId } : null,
    onClose: () => select(null),
  })

  const submitCreate = useCallback(() => {
    const name = draftName.trim()
    if (name === '' || !canWrite) return
    if (!draftAccountId) {
      // 取引先は必ず付ける（商談は取引先の下に置く）。選んでもらうために、取引先の欄へ進める
      setNeedAccount(true)
      pickerRef.current?.focus()
      return
    }
    const accountId = draftAccountId
    setDraftName('')
    setDraftAccountId(null)
    setNeedAccount(false)
    createOpportunity({ name, account_id: accountId, owner_id: meId })
      .then((created) => select(created.id))
      .catch((err) => {
        // 失敗したら、打った内容を入力欄へ戻す
        setDraftName((current) => (current === '' ? name : current))
        setDraftAccountId((current) => current ?? accountId)
        toast.error(errorText(err, '商談を作れませんでした'))
      })
  }, [draftName, draftAccountId, canWrite, createOpportunity, meId, select])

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

  const showSkeleton = isPending && opportunities.length === 0
  const noAccountsYet = !accountsPending && accounts.length === 0
  const showFollowUpTiles = followUpReady && FOLLOW_UP_VIEWS.has(view)

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-surface">
      {/* 見方（5 つ） */}
      <div role="group" aria-label="商談の見方" className="flex flex-wrap items-center gap-2 px-4 pt-2">
        {OPPORTUNITY_STATUS_VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            aria-pressed={view === v.id}
            onClick={() => changeView(v.id)}
            className={toggleClass(view === v.id)}
          >
            {v.label}{' '}
            <span className={`ml-0.5 tabular-nums ${view === v.id ? 'text-white' : 'text-gray-400'}`}>{counts[v.id]}</span>
          </button>
        ))}
      </div>

      {/* 絞り込み */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-gray-100">
        <CrmSavedViewsMenu spaceId={spaceId} orgId={orgId} meId={meId} sobject="Opportunity" current={viewFilters} onApply={applyView} />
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
        <span className="ml-2 text-xs text-gray-500">表示</span>
        {ATTENTIONS.map((a) => (
          <button key={a.id} type="button" aria-pressed={attention === a.id} onClick={() => changeAttention(a.id)} className={toggleClass(attention === a.id)}>
            {a.label}
          </button>
        ))}
        <div className="relative ml-auto w-full md:w-64">
          <MagnifyingGlass className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-sm" aria-hidden />
          <input
            type="search"
            aria-label="商談を絞り込む"
            placeholder="商談名・取引先・次のステップで絞る"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full h-7 pl-7 pr-2 text-xs text-gray-900 bg-surface border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
          />
        </div>
      </div>

      {/* 未完了の ToDo が多すぎて判定できないとき（足りない分で「ToDo なし」と誤って出さない） */}
      {openTruncated && FOLLOW_UP_VIEWS.has(view) && (
        <p role="status" className="px-4 py-2 border-b border-gray-100 text-xs text-gray-500">
          {`未完了の ToDo が ${CRM_OPEN_ACTIVITIES_MAX_ROWS.toLocaleString('ja-JP')} 件を超えているため、対応が必要な商談は判定できません。`}
        </p>
      )}

      {/* 対応が必要な商談の件数（Portal と同じ 3 つ） */}
      {showFollowUpTiles && (
        <section aria-label="対応が必要な商談の件数" className="grid gap-2 px-4 py-2 border-b border-gray-100 sm:grid-cols-3">
          {FOLLOW_UP_ISSUES.map((issue) => (
            <div key={issue} className="rounded-md border border-gray-200 bg-surface px-3 py-2">
              <p className="text-2xs text-gray-500">{FOLLOW_UP_TILE_LABEL[issue]}</p>
              <p className="text-lg font-semibold text-gray-900 tabular-nums">
                {followUpCounts[issue]}
                <span className="ml-1 text-xs font-normal text-gray-500">件</span>
              </p>
            </div>
          ))}
        </section>
      )}

      <div className="flex items-center gap-4 px-4 py-1.5 border-b border-gray-100 text-xs text-gray-500">
        <span className="tabular-nums">{`${visible.length} 件 / 合計 ${formatAmountYen(totalAmount) || '¥0'}`}</span>
        <div className="ml-auto flex items-center gap-2">
          {canWrite && <CrmSelectModeButton active={selection.selectMode} onClick={selection.toggleMode} />}
          <CsvExportButton spaceId={spaceId} sobject="Opportunity" rows={visible} getLookups={() => ({ accountNameById })} />
        </div>
      </div>

      {useServerSearch && (
        <ServerSearchStatus searching={searching} hasMore={search.hasMore && !search.isPlaceholderData && searchSettled} />
      )}

      {/* 作成の 1 行（編集できる人だけ）: 商談名 + 取引先を選んで Enter */}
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
              aria-label="商談名を入力"
              placeholder="商談名を入力"
              value={draftName}
              onChange={(e) => setDraftName(e.target.value)}
              className="w-full md:w-64 h-8 px-3 text-sm text-gray-900 bg-surface border border-dashed border-gray-300 rounded-md hover:border-gray-400 focus:outline-none focus:border-solid focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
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
            <p className="mt-1.5 text-2xs text-gray-500">商談は取引先につけて作ります。先に「取引先」タブで取引先を作ってください。</p>
          )}
        </div>
      )}

      {/* 一覧のヘッダー */}
      <div
        data-testid="crm-opportunities-header"
        className={`${GRID} h-8 border-b border-gray-200 bg-gray-50 text-2xs font-medium text-gray-500`}
      >
        <SortHeaderCell label="商談名" sortKey="name" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="取引先" sortKey="account" defaultDir="asc" sort={sort} onSort={onSort} className={MD_ONLY} />
        <SortHeaderCell label="フェーズ" sortKey="stage" defaultDir="asc" sort={sort} onSort={onSort} className={MD_ONLY} />
        <SortHeaderCell label="完了予定日" sortKey="close" defaultDir="asc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <SortHeaderCell label="金額" sortKey="amount" defaultDir="desc" sort={sort} onSort={onSort} className={`${MD_ONLY} text-right`} alignRight />
        <SortHeaderCell label="担当" sortKey="owner" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="更新" sortKey="updated" defaultDir="desc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
      </div>

      {/* 一覧（仮想化。10,000 件でも描くのは見える分だけ） */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
        {showSkeleton ? (
          <div data-testid="crm-opportunities-skeleton" aria-hidden>
            {Array.from({ length: SKELETON_ROWS }, (_, i) => (
              <div key={i} className="h-11 border-b border-gray-100 px-4 flex items-center">
                <div className="h-3 w-48 rounded bg-gray-100" />
              </div>
            ))}
          </div>
        ) : isLoadingError && opportunities.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">商談を読み込めませんでした。画面を開き直してください。</p>
        ) : opportunities.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">
            商談がまだありません。{canWrite && '上の欄に商談名を入れて取引先を選び、Enter を押すと作れます。'}
          </p>
        ) : visible.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">条件に合う商談はありません</p>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vItem) => {
              const opportunity = visible[vItem.index]
              if (!opportunity) return null
              return (
                <OpportunityRowView
                  key={opportunity.id}
                  opportunity={opportunity}
                  accountName={accountNameOf(opportunity.account_id)}
                  stageLabel={stageLabelByName.get(opportunity.stage_name) ?? opportunity.stage_name}
                  ownerName={opportunity.owner_id ? (ownerNameById.get(opportunity.owner_id) ?? '') : ''}
                  issues={issuesById.get(opportunity.id) ?? NO_ISSUES}
                  selected={opportunity.id === selectedId}
                  selectMode={selection.selectMode}
                  checked={selection.isChecked(opportunity.id)}
                  selectable={localIds.has(opportunity.id)}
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
            更新の新しい {CRM_OPPORTUNITIES_MAX_ROWS.toLocaleString('ja-JP')} 件までを表示しています。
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
          updateOwner={(id, ownerId, options) => updateOpportunity(id, { owner_id: ownerId }, options)}
          stages={stageOptions}
          updateStage={(id, stageName, options) => updateOpportunity(id, { stage_name: stageName }, options)}
        />
      )}
    </div>
  )
}
