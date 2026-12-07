'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useVirtualizer } from '@tanstack/react-virtual'
import { Check, Circle, CheckCircle } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { useCrmInspector } from '@/components/crm/useCrmInspector'
import { CsvExportButton } from '@/components/crm/CsvExportButton'
import { CrmBulkBar, CrmSelectModeButton } from '@/components/crm/CrmBulkBar'
import { useCrmSelection } from '@/components/crm/useCrmSelection'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { SortHeaderCell } from '@/components/crm/SortHeaderCell'
import { useCrmListSort } from '@/components/crm/useCrmListSort'
import { CrmSavedViewsMenu } from '@/components/crm/CrmSavedViewsMenu'
import { pickViewFilters } from '@/lib/crm/savedViews'
import { offerNextTodo } from '@/components/crm/offerNextTodo'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'
import { useCrmAccounts } from '@/lib/hooks/useCrmAccounts'
import { useCrmActivities, CRM_ACTIVITIES_MAX_ROWS, CRM_OPEN_ACTIVITIES_MAX_ROWS } from '@/lib/hooks/useCrmActivities'
import { useCrmContacts } from '@/lib/hooks/useCrmContacts'
import { useCrmOpportunities } from '@/lib/hooks/useCrmOpportunities'
import { useCrmLeads } from '@/lib/hooks/useCrmLeads'
import { useCrmOwners } from '@/lib/hooks/useCrmOwners'
import { useCrmTaskStatuses } from '@/lib/hooks/useCrmTaskStatuses'
import type { OwnerFilter } from '@/lib/crm/accountSearch'
import { TODO_GROUPS, formatDueMonthDay, groupTodosByDue } from '@/lib/crm/activityFields'
import { todayJstYmd } from '@/lib/crm/followUp'
import { NEXT_TODO_SUBJECT } from '@/lib/crm/nextTodo'
import { formatSort, sortRows } from '@/lib/crm/listSort'
import type { CrmActivity } from '@/types/database'

interface TodosClientProps {
  orgId: string
  spaceId: string
}

const ROW_HEIGHT = 44
const HEADER_HEIGHT = 40
const SKELETON_ROWS = 8
const DONE_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

// 列の並びは Portal の ToDo（件名 → 期日 → 状況 → 関連 → 名前 → 担当）に合わせる。
// 右に Inspector（400px）が開くと本体が狭くなるので、広い画面（2xl）だけ全列、md〜は 件名・期日・状況・担当、スマホは 件名・期日
const GRID =
  'grid grid-cols-[minmax(0,1fr)_56px] md:grid-cols-[minmax(0,1fr)_56px_80px_72px] 2xl:grid-cols-[minmax(0,1.4fr)_56px_80px_minmax(0,1fr)_minmax(0,0.8fr)_72px] items-center gap-3 pr-4'
// 見出しを押して並べられる列（URL の ?sort=due / ?sort=-subject）。並べ替えは期日などのグループの中で効く
const SORT_KEYS = ['subject', 'due', 'status', 'related', 'who', 'owner'] as const
const MD_ONLY = 'hidden md:block'
const WIDE_ONLY = 'hidden 2xl:block'
const CHECK_COL = 'w-12 flex-shrink-0 flex items-center justify-center'

type StatusView = 'open' | 'done'
const STATUS_VIEWS: ReadonlyArray<{ id: StatusView; label: string }> = [
  { id: 'open', label: '未完了' },
  { id: 'done', label: `完了（${DONE_DAYS}日）` },
]

type Item =
  | { kind: 'header'; id: string; label: string; count: number }
  | { kind: 'empty'; id: string }
  | { kind: 'row'; id: string; activity: CrmActivity }

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

function TodoLine({
  activity,
  statusLabel,
  relatedName,
  whoName,
  ownerName,
  overdue,
  selected,
  canWrite,
  selectMode,
  checked,
  onSelect,
  onToggle,
  onToggleChecked,
  top,
}: {
  activity: CrmActivity
  statusLabel: string
  relatedName: string
  whoName: string
  ownerName: string
  overdue: boolean
  selected: boolean
  canWrite: boolean
  selectMode: boolean
  checked: boolean
  onSelect: (id: string) => void
  onToggle: (activity: CrmActivity) => void
  onToggleChecked: (id: string) => void
  top: number
}) {
  const done = activity.is_closed
  const activate = () => (selectMode ? onToggleChecked(activity.id) : onSelect(activity.id))
  return (
    <div
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: ROW_HEIGHT, transform: `translateY(${top}px)` }}
      className={`flex items-center border-b border-gray-100 transition-colors ${
        selectMode && checked ? 'bg-indigo-50' : selected && !selectMode ? 'bg-gray-100' : 'hover:bg-gray-50'
      }`}
    >
      {/* 左の四角: その場で完了（完了の一覧では未完了に戻す）。行の選択とは別。
          選択モード中は完了の四角を隠し、選ぶ四角だけにする（行の四角は 1 つだけ） */}
      {selectMode ? (
        <div className={CHECK_COL} onClick={() => onToggleChecked(activity.id)}>
          <span
            aria-hidden
            className={`flex h-4 w-4 flex-shrink-0 items-center justify-center rounded border ${checked ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-gray-300 bg-surface'}`}
          >
            {checked && <Check weight="bold" className="text-2xs" />}
          </span>
        </div>
      ) : (
        <div className={CHECK_COL}>
          <button
            type="button"
            disabled={!canWrite}
            aria-label={done ? `「${activity.subject}」を未完了に戻す` : `「${activity.subject}」を完了にする`}
            onClick={() => onToggle(activity)}
            className="p-1 rounded-full text-gray-400 hover:text-indigo-ink disabled:opacity-40 disabled:hover:text-gray-400 transition-colors"
          >
            {done ? <CheckCircle weight="fill" className="text-lg text-green-600" /> : <Circle className="text-lg" />}
          </button>
        </div>
      )}
      <div
        {...(selectMode
          ? { role: 'checkbox', 'aria-checked': checked, 'aria-label': activity.subject }
          : { role: 'button', 'aria-pressed': selected })}
        tabIndex={0}
        data-testid={`crm-todo-row-${activity.id}`}
        onClick={activate}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            activate()
          }
        }}
        className={`${GRID} h-full flex-1 min-w-0 cursor-pointer text-sm text-gray-900`}
      >
        <span className={`truncate font-medium ${done ? 'text-gray-400 line-through' : ''}`}>{activity.subject}</span>
        <span className={`text-xs tabular-nums ${overdue ? 'text-red-600 font-medium' : 'text-gray-500'}`}>
          {formatDueMonthDay(activity.activity_date)}
        </span>
        <span className={`text-gray-700 truncate ${MD_ONLY}`}>{statusLabel}</span>
        <span className={`text-gray-500 truncate ${WIDE_ONLY}`}>{relatedName}</span>
        <span className={`text-gray-500 truncate ${WIDE_ONLY}`}>{whoName}</span>
        <span className={`text-gray-500 truncate ${MD_ONLY}`}>{ownerName}</span>
      </div>
    </div>
  )
}

export function TodosClient({ orgId, spaceId }: TodosClientProps) {
  const searchParams = useSearchParams()

  const { meId } = useCrmPermissions(orgId, spaceId)
  const { rows: mineRows } = useCrmAccessMine(orgId)
  const { canWrite } = selectMyAccess(mineRows, spaceId)
  // 「未完了」は未完了の Task だけを別に読んだ一覧から出す（全件は作った新しい順 10,000 件までで、古い未完了が落ちるため）。
  // 「完了（30 日）」は全件から出す（直近に完了したものは、全件の新しい側にある）
  const {
    activities,
    isPending,
    isLoadingError,
    truncated,
    openActivities,
    openPending,
    openLoadingError,
    openTruncated,
    createTodo,
    updateActivity,
  } = useCrmActivities({ spaceId, orgId, meId, withOpen: true })
  const { statuses, statusLabels, defaultStatus, closedStatus } = useCrmTaskStatuses({ spaceId })
  // 関連（商談・取引先）と名前（責任者）の表示に使う（キャッシュがあればすぐ出る）
  const { accounts } = useCrmAccounts({ spaceId, orgId, meId })
  const { contacts } = useCrmContacts({ spaceId, orgId, meId })
  const { opportunities } = useCrmOpportunities({ spaceId, orgId, meId })
  const { owners, ownerNameById } = useCrmOwners({ spaceId, orgId, meId })
  // リードのメールは書き出しだけに使う。手元のキャッシュ（リードのパネルや一覧で読んだ分）を読むだけで、ここでは取りに行かない
  const { leads } = useCrmLeads({ spaceId, orgId, meId, enabled: false })

  const accountNameById = useMemo(() => new Map(accounts.map((a) => [a.id, a.name])), [accounts])
  const contactNameById = useMemo(() => new Map(contacts.map((c) => [c.id, c.name])), [contacts])
  const opportunityNameById = useMemo(() => new Map(opportunities.map((o) => [o.id, o.name])), [opportunities])

  // 絞り込みと選択（URL に残す。入口の既定は「自分」の「未完了」。Portal の ToDo と同じ）
  const initialOwner = searchParams.get('owner')
  const [ownerFilter, setOwnerFilter] = useState<OwnerFilter>(initialOwner && initialOwner !== '' ? initialOwner : 'me')
  const [statusView, setStatusView] = useState<StatusView>(searchParams.get('status') === 'done' ? 'done' : 'open')
  const [selectedId, setSelectedId] = useState<string | null>(searchParams.get('todo'))
  const [draftSubject, setDraftSubject] = useState('')
  const { sort, onSort } = useCrmListSort(SORT_KEYS)

  const changeOwnerFilter = useCallback((next: OwnerFilter) => {
    setOwnerFilter(next)
    replaceQuery('owner', next === 'me' ? null : next)
  }, [])
  const changeStatusView = useCallback((next: StatusView) => {
    setStatusView(next)
    replaceQuery('status', next === 'open' ? null : next)
  }, [])
  // 一覧が今表示に使っている条件（見方の保存・今の見方の判定に使う）
  const viewFilters = useMemo(() => pickViewFilters('Task', { owner: ownerFilter, status: statusView, sort: formatSort(sort) }), [ownerFilter, statusView, sort])

  // 保存した見方を当てる（並べ方は CrmSavedViewsMenu が URL に書く）
  const applyView = useCallback(
    (patch: Record<string, string | null>) => {
      changeOwnerFilter(patch.owner ?? 'me')
      changeStatusView(patch.status === 'done' ? 'done' : 'open')
    },
    [changeOwnerFilter, changeStatusView]
  )

  const select = useCallback((id: string | null) => {
    setSelectedId(id)
    replaceQuery('todo', id)
  }, [])

  // 「今日」「直近 30 日」の基準。描画のたびに変えると並びが毎回やり直しになるので、開いた時点で固定する
  const [now] = useState(() => new Date())
  const today = todayJstYmd(now)

  const source = statusView === 'open' ? openActivities : activities
  const mine = useMemo(
    () =>
      source.filter((a) => {
        if (a.sobject !== 'Task') return false
        if (ownerFilter === 'all') return true
        return a.owner_id === (ownerFilter === 'me' ? meId : ownerFilter)
      }),
    [source, ownerFilter, meId]
  )

  // 関連（商談があれば商談名、なければ取引先名）
  const relatedNameOf = useCallback(
    (a: CrmActivity) =>
      a.what_opportunity_id
        ? (opportunityNameById.get(a.what_opportunity_id) ?? '')
        : a.what_account_id
          ? (accountNameById.get(a.what_account_id) ?? '')
          : '',
    [opportunityNameById, accountNameById]
  )

  // 見出しで選んだ列で並べる（グループの中で並べる。状況は選択肢の並び順。ラベルの五十音ではない）
  const sortGroup = useCallback(
    (rows: CrmActivity[]) => {
      if (!sort) return rows
      const statusOrder = new Map(statuses.map((s, i) => [s.api_name, i]))
      return sortRows(rows, sort, (a) => {
        switch (sort.key) {
          case 'subject':
            return a.subject
          case 'due':
            return a.activity_date
          case 'status':
            return a.status ? statusOrder.get(a.status) : null
          case 'related':
            return relatedNameOf(a)
          case 'who':
            return a.who_contact_id ? contactNameById.get(a.who_contact_id) : null
          case 'owner':
            return a.owner_id ? ownerNameById.get(a.owner_id) : null
          default:
            return null
        }
      })
    },
    [sort, statuses, relatedNameOf, contactNameById, ownerNameById]
  )

  const items = useMemo<Item[]>(() => {
    const out: Item[] = []
    if (statusView === 'open') {
      const groups = groupTodosByDue(mine, now)
      for (const g of TODO_GROUPS) {
        const rows = sortGroup(groups[g.id])
        out.push({ kind: 'header', id: `h-${g.id}`, label: g.label, count: rows.length })
        if (rows.length === 0) out.push({ kind: 'empty', id: `e-${g.id}` })
        for (const activity of rows) out.push({ kind: 'row', id: activity.id, activity })
      }
      return out
    }
    const since = now.getTime() - DONE_DAYS * DAY_MS
    const done = sortGroup(
      mine
        .filter((a) => a.is_closed && a.completed_at != null && new Date(a.completed_at).getTime() >= since)
        .sort((a, b) => (a.completed_at! < b.completed_at! ? 1 : a.completed_at! > b.completed_at! ? -1 : 0))
    )
    out.push({ kind: 'header', id: 'h-done', label: '完了した ToDo', count: done.length })
    if (done.length === 0) out.push({ kind: 'empty', id: 'e-done' })
    for (const activity of done) out.push({ kind: 'row', id: activity.id, activity })
    return out
  }, [mine, statusView, now, sortGroup])

  // 「CSV で書き出す」の対象。いま見ている行の全件（仮想化で画面外の行も含む）
  const exportRows = useMemo(() => items.flatMap((item) => (item.kind === 'row' ? [item.activity] : [])), [items])

  const visibleIds = useMemo(() => exportRows.map((r) => r.id), [exportRows])
  const selection = useCrmSelection(visibleIds, { enabled: canWrite })

  // 右の Inspector（ToDo ⇄ 関連先の行き来もここで持つ）
  useCrmInspector({
    orgId,
    spaceId,
    // 選択モードの間は詳細を閉じる（まとめて変更と詳細での変更が、同じ行で重ならないように）
    selection: selectedId && !selection.selectMode ? { kind: 'activity', id: selectedId } : null,
    onClose: () => select(null),
  })

  const toggleDone = useCallback(
    (activity: CrmActivity) => {
      const target = activity.is_closed ? defaultStatus : closedStatus
      if (!target || !canWrite) return
      updateActivity(activity.id, { status: target.api_name })
        .then(() => {
          // 未完了 → 完了にしたときだけ、次の ToDo を提案する（押すまでは作らない）
          if (activity.is_closed || !target.is_closed) return
          offerNextTodo({
            completed: { ...activity, is_closed: true },
            open: openActivities,
            openReady: !openPending && !openLoadingError && !openTruncated,
            onCreate: (relation) => {
              createTodo({ subject: NEXT_TODO_SUBJECT, owner_id: meId, ...relation })
                .then((created) => select(created.id))
                .catch((err) => toast.error(errorText(err, 'ToDo を作れませんでした')))
            },
          })
        })
        .catch((err) => {
          toast.error(errorText(err, '状況を変えられませんでした'))
        })
    },
    [defaultStatus, closedStatus, canWrite, updateActivity, openActivities, openPending, openLoadingError, openTruncated, createTodo, meId, select]
  )

  const submitCreate = useCallback(() => {
    const subject = draftSubject.trim()
    if (subject === '' || !canWrite) return
    setDraftSubject('')
    createTodo({ subject, owner_id: meId })
      .then((created) => select(created.id))
      .catch((err) => {
        // 失敗したら、打った内容を入力欄へ戻す
        setDraftSubject((current) => (current === '' ? subject : current))
        toast.error(errorText(err, 'ToDo を作れませんでした'))
      })
  }, [draftSubject, canWrite, createTodo, meId, select])

  const scrollRef = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (items[index]?.kind === 'row' ? ROW_HEIGHT : HEADER_HEIGHT),
    overscan: 12,
    getItemKey: (index) => items[index]?.id ?? index,
  })

  const ownerSelectValue = ownerFilter === 'me' || ownerFilter === 'all' ? '' : ownerFilter
  const toggleClass = (active: boolean) =>
    `h-7 px-2.5 text-xs font-medium rounded-md border transition-colors ${
      active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-surface text-gray-700 border-gray-200 hover:bg-gray-50'
    }`

  // 見ている方の一覧の読み込みの状態（未完了は未完了の一覧、完了は全件）
  const viewPending = statusView === 'open' ? openPending : isPending
  const viewError = statusView === 'open' ? openLoadingError : isLoadingError
  const showSkeleton = viewPending && source.length === 0

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-surface">
      {/* 絞り込み */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-gray-100">
        <CrmSavedViewsMenu spaceId={spaceId} orgId={orgId} meId={meId} sobject="Task" current={viewFilters} onApply={applyView} />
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
          onChange={(e) => changeOwnerFilter(e.target.value === '' ? 'me' : e.target.value)}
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
        {STATUS_VIEWS.map((v) => (
          <button key={v.id} type="button" aria-pressed={statusView === v.id} onClick={() => changeStatusView(v.id)} className={toggleClass(statusView === v.id)}>
            {v.label}
          </button>
        ))}
        <div className="ml-auto flex items-center gap-2">
          {canWrite && <CrmSelectModeButton active={selection.selectMode} onClick={selection.toggleMode} />}
          <CsvExportButton
            spaceId={spaceId}
            sobject="Task"
            rows={exportRows}
            getLookups={() => ({
              accountNameById,
              opportunityNameById,
              contactEmailById: new Map(contacts.flatMap((c) => (c.email ? [[c.id, c.email] as const] : []))),
              leadEmailById: new Map(leads.flatMap((l) => (l.email ? [[l.id, l.email] as const] : []))),
            })}
          />
        </div>
      </div>

      {/* 作成の 1 行（編集できる人だけ）: 件名を打って Enter。関連先は作ったあとの Inspector で付ける */}
      {canWrite && (
        <div className="px-4 py-2 border-b border-gray-100">
          <input
            type="text"
            aria-label="ToDo の件名を入力"
            placeholder="ToDo の件名を入力して Enter"
            value={draftSubject}
            onChange={(e) => setDraftSubject(e.target.value)}
            onKeyDown={(e) => {
              // 日本語の変換を確定する Enter では作らない
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submitCreate()
              }
            }}
            className="w-full md:w-96 h-8 px-3 text-sm text-gray-900 bg-surface border border-dashed border-gray-300 rounded-md hover:border-gray-400 focus:outline-none focus:border-solid focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
          />
        </div>
      )}

      {/* 一覧のヘッダー */}
      <div
        data-testid="crm-todos-header"
        className={`${GRID} h-8 pl-12 border-b border-gray-200 bg-gray-50 text-2xs font-medium text-gray-500`}
      >
        <SortHeaderCell label="件名" sortKey="subject" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="期日" sortKey="due" defaultDir="asc" sort={sort} onSort={onSort} />
        <SortHeaderCell label="状況" sortKey="status" defaultDir="asc" sort={sort} onSort={onSort} className={MD_ONLY} />
        <SortHeaderCell label="関連" sortKey="related" defaultDir="asc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <SortHeaderCell label="名前" sortKey="who" defaultDir="asc" sort={sort} onSort={onSort} className={WIDE_ONLY} />
        <SortHeaderCell label="担当" sortKey="owner" defaultDir="asc" sort={sort} onSort={onSort} className={MD_ONLY} />
      </div>

      {/* 一覧（仮想化。10,000 件でも描くのは見える分だけ） */}
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
        {showSkeleton ? (
          <div data-testid="crm-todos-skeleton" aria-hidden>
            {Array.from({ length: SKELETON_ROWS }, (_, i) => (
              <div key={i} className="h-11 border-b border-gray-100 px-4 flex items-center">
                <div className="h-3 w-48 rounded bg-gray-100" />
              </div>
            ))}
          </div>
        ) : viewError && source.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">ToDo を読み込めませんでした。画面を開き直してください。</p>
        ) : activities.length === 0 && openActivities.length === 0 ? (
          <p className="px-4 py-8 text-sm text-gray-500">
            ToDo がまだありません。{canWrite && '上の欄に件名を入れて Enter を押すと作れます。商談・取引先・責任者の画面からも記録できます。'}
          </p>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((vItem) => {
              const item = items[vItem.index]
              if (!item) return null
              if (item.kind === 'header') {
                return (
                  <div
                    key={item.id}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: HEADER_HEIGHT, transform: `translateY(${vItem.start}px)` }}
                    className="flex items-end px-4 pb-1"
                  >
                    <h2 className="text-sm font-semibold text-gray-900">{`${item.label}（${item.count} 件）`}</h2>
                  </div>
                )
              }
              if (item.kind === 'empty') {
                return (
                  <p
                    key={item.id}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: HEADER_HEIGHT, transform: `translateY(${vItem.start}px)` }}
                    className="px-4 flex items-center text-xs text-gray-400"
                  >
                    ありません。
                  </p>
                )
              }
              const a = item.activity
              return (
                <TodoLine
                  key={item.id}
                  activity={a}
                  statusLabel={a.status ? (statusLabels.get(a.status) ?? a.status) : ''}
                  relatedName={relatedNameOf(a)}
                  whoName={a.who_contact_id ? (contactNameById.get(a.who_contact_id) ?? '') : ''}
                  ownerName={a.owner_id ? (ownerNameById.get(a.owner_id) ?? '') : ''}
                  overdue={!a.is_closed && a.activity_date != null && a.activity_date < today}
                  selected={a.id === selectedId}
                  canWrite={canWrite}
                  selectMode={selection.selectMode}
                  checked={selection.isChecked(a.id)}
                  onSelect={select}
                  onToggle={toggleDone}
                  onToggleChecked={selection.toggle}
                  top={vItem.start}
                />
              )
            })}
          </div>
        )}
        {statusView === 'open' && openTruncated && (
          <p className="px-4 py-3 text-xs text-gray-500">
            未完了の ToDo は、期日の早い {CRM_OPEN_ACTIVITIES_MAX_ROWS.toLocaleString('ja-JP')} 件までを表示しています。
          </p>
        )}
        {statusView === 'done' && truncated && (
          <p className="px-4 py-3 text-xs text-gray-500">
            作った新しい {CRM_ACTIVITIES_MAX_ROWS.toLocaleString('ja-JP')} 件までを表示しています。
          </p>
        )}
      </div>
      {selection.selectMode && (
        <CrmBulkBar
          selectedIds={selection.selectedIds}
          visibleCount={visibleIds.length}
          allChecked={selection.allChecked}
          onToggleAll={selection.toggleAll}
          onExit={selection.exit}
          onDeselect={selection.deselect}
          onBusyChange={selection.setLocked}
          owners={owners}
          updateOwner={(id, ownerId, options) => updateActivity(id, { owner_id: ownerId }, options)}
        />
      )}
    </div>
  )
}
