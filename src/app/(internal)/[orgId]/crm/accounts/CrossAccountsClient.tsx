'use client'

import { useCallback, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useVirtualizer } from '@tanstack/react-virtual'
import { CaretDown, CaretRight, Handshake, MagnifyingGlass } from '@phosphor-icons/react'
import { AnnouncementBell } from '@/components/announcement/AnnouncementBell'
import { useCrmCrossAccounts, useCrmCompanyDetails } from '@/lib/hooks/useCrmCrossAccounts'
import { filterCompanies, pickNextTodo, pickOpenOpportunities, type CrossCompany } from '@/lib/crm/crossAccounts'
import { formatAmountYen } from '@/lib/crm/opportunityFields'

interface CrossAccountsClientProps {
  orgId: string
}

const NO_ACCESS_MESSAGE = '権限がありません（組織の管理者に依頼してください）'
const CHECKING_MESSAGE = '権限を確認しています…'
const WAITING_MESSAGE = '接続を待っています'
const TRUNCATED_MESSAGE = '一部のプロジェクトで件数の上限に達したため、すべては表示していません'
/** 上限に達した space では、見つからなくても「なし」とは言えない */
const OUT_OF_RANGE = '取得範囲内にはありません'
const SKELETON_ROWS = 6
const ROW_HEIGHT = 44

/** 商談・ToDo の片方だけ失敗したときの表示（もう片方は出したまま） */
function DetailError({ onRetry }: { onRetry: () => void }) {
  return (
    <span className="text-gray-500">
      読み込めませんでした
      <button type="button" onClick={onRetry} className="ml-2 text-indigo-ink hover:underline">
        再試行
      </button>
    </span>
  )
}

function CompanyDetail({ orgId, company }: { orgId: string; company: CrossCompany }) {
  const spaceIds = useMemo(() => Array.from(new Set(company.entries.map((e) => e.spaceId))), [company])
  const details = useCrmCompanyDetails(spaceIds, true)

  return (
    <ul className="border-t border-gray-100 bg-gray-50 divide-y divide-gray-100">
      {company.entries.map((entry) => {
        const detail = details.get(entry.spaceId)
        const opportunities = detail ? pickOpenOpportunities(detail.opportunities, entry.accountId) : []
        const nextTodo = detail ? pickNextTodo(detail.openActivities, entry.accountId) : null
        return (
          <li key={`${entry.spaceId}:${entry.accountId}`} className="px-4 py-2 pl-10 text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="text-gray-500">{entry.spaceName}</span>
              <Link
                href={`/${orgId}/project/${entry.spaceId}/crm/accounts?account=${entry.accountId}`}
                className="font-medium text-gray-900 hover:underline"
              >
                {entry.name || '（名前なし）'}
              </Link>
              {entry.archived && <span className="text-[11px] text-gray-400">アーカイブ済み</span>}
            </div>
            {!detail ? (
              <p className="mt-1 text-gray-400">読み込み中...</p>
            ) : (
              <dl className="mt-1 grid grid-cols-[72px_minmax(0,1fr)] gap-x-3 gap-y-1 text-gray-700">
                <dt className="text-gray-500">未完了の商談</dt>
                <dd>
                  {detail.opportunitiesError ? (
                    <DetailError onRetry={() => detail.retry('opportunities')} />
                  ) : detail.opportunitiesRetrying ? (
                    <span className="text-gray-400">{detail.opportunitiesPaused ? WAITING_MESSAGE : '読み込み中...'}</span>
                  ) : opportunities.length === 0 ? (
                    <span className="text-gray-400">
                      {detail.opportunitiesPending
                        ? detail.opportunitiesPaused
                          ? WAITING_MESSAGE
                          : '読み込み中...'
                        : detail.opportunitiesTruncated
                          ? OUT_OF_RANGE
                          : 'なし'}
                    </span>
                  ) : (
                    <ul>
                      {opportunities.map((o) => (
                        <li key={o.id} className="truncate">
                          {o.name}
                          <span className="ml-2 tabular-nums text-gray-500">{formatAmountYen(o.amount)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </dd>
                <dt className="text-gray-500">次の ToDo</dt>
                <dd className="truncate">
                  {detail.todosError ? (
                    <DetailError onRetry={() => detail.retry('todos')} />
                  ) : detail.todosRetrying ? (
                    <span className="text-gray-400">{detail.todosPaused ? WAITING_MESSAGE : '読み込み中...'}</span>
                  ) : nextTodo ? (
                    <>
                      {nextTodo.subject}
                      {nextTodo.activity_date && <span className="ml-2 tabular-nums text-gray-500">{nextTodo.activity_date}</span>}
                    </>
                  ) : (
                    <span className="text-gray-400">
                      {detail.todosPending
                        ? detail.todosPaused
                          ? WAITING_MESSAGE
                          : '読み込み中...'
                        : detail.openActivitiesTruncated
                          ? OUT_OF_RANGE
                          : 'なし'}
                    </span>
                  )}
                </dd>
              </dl>
            )}
          </li>
        )
      })}
    </ul>
  )
}

function CompanyRow({
  orgId,
  company,
  index,
  top,
  open,
  onToggle,
  measureElement,
}: {
  orgId: string
  company: CrossCompany
  index: number
  top: number
  open: boolean
  onToggle: (key: string) => void
  measureElement: (el: HTMLElement | null) => void
}) {
  return (
    <li
      data-testid="crm-cross-company"
      data-index={index}
      ref={measureElement}
      style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${top}px)` }}
      className="border-b border-gray-100"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(company.key)}
        className="w-full flex items-center gap-2 px-4 h-11 text-left text-sm hover:bg-gray-50 transition-colors"
      >
        {open ? <CaretDown className="text-gray-400 flex-shrink-0" aria-hidden /> : <CaretRight className="text-gray-400 flex-shrink-0" aria-hidden />}
        <span className="font-medium text-gray-900 truncate">{company.name}</span>
        {company.sameNameWarning && (
          <span
            title="法人番号が入っていないため、名前だけで寄せています。別の会社が同じ名前のことがあります"
            className="flex-shrink-0 rounded border border-gray-200 bg-gray-100 px-1.5 text-[11px] text-gray-600"
          >
            名前が同じ
          </span>
        )}
        <span className="ml-auto flex-shrink-0 text-xs tabular-nums text-gray-500">{company.entries.length} 件</span>
      </button>
      {open && <CompanyDetail orgId={orgId} company={company} />}
    </li>
  )
}

export function CrossAccountsClient({ orgId }: CrossAccountsClientProps) {
  const { status, companies, hasError, isLoadingMore, truncated, mineStatus, spacesPaused, retry } = useCrmCrossAccounts(orgId)
  const [query, setQuery] = useState('')
  const visible = useMemo(() => filterCompanies(companies, query), [companies, query])

  // 開いている会社は親で持つ（仮想化で行が画面の外に出ても閉じない）
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = useCallback((key: string) => {
    setOpenKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  // 行を開くと高さが変わるので、描いた行の高さを measureElement で測る
  const scrollRef = useRef<HTMLDivElement>(null)
  // 毎レンダー新しい関数を渡すと、仮想化が全行のキーを引き直す。visible が変わるときだけ作り直す
  const getItemKey = useCallback((index: number) => visible[index]?.key ?? index, [visible])
  const virtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 12,
    getItemKey,
  })

  const denied = status === 'disabled' || status === 'noAccess'
  const deniedMessage = mineStatus === 'checking' ? CHECKING_MESSAGE : mineStatus === 'paused' ? WAITING_MESSAGE : mineStatus === 'failed' ? null : NO_ACCESS_MESSAGE
  // 前回の権限確認がチェック 0 件（noAccess）でも、再確認に失敗したら案内と読み直すを出す
  // （初回の確認の失敗は status が error で、読み直すも出るので、ここでは重ねない）
  const recheckNotice = mineStatus === 'failed' && status !== 'error' ? (
    <div role="alert" className="flex items-center gap-3 px-4 py-2 border-b border-gray-100 text-xs text-gray-600">
      <span>
        {status === 'noAccess'
          ? '最新の権限を確認できませんでした。読み直すと、追加されたプロジェクトが表示される場合があります。'
          : '最新の権限を確認できませんでした。表示は直前に確認できた内容です。'}
      </span>
      <button type="button" onClick={() => void retry()} className="text-indigo-ink hover:underline">
        読み直す
      </button>
    </div>
  ) : null

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-surface">
      <header className="h-12 border-b border-gray-100 flex items-center px-5 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Handshake className="text-lg text-gray-500 flex-shrink-0" aria-hidden />
          <h1 className="text-sm font-medium text-gray-900">顧客（横断）</h1>
        </div>
        {/* お知らせベルはヘッダーの右端（data-header-bell があると AppShell のベルだけの 1 行が消える） */}
        <div data-header-bell className="ml-auto hidden md:block">
          <AnnouncementBell />
        </div>
      </header>

      {denied ? (
        <>
          {recheckNotice}
          <div className="flex-1 flex items-center justify-center px-6">
            {/* 「権限がありません」は、確認が成功してチェック 0 件のときだけ（確認中・失敗の間は出さない） */}
            {deniedMessage && <p className="text-sm text-gray-500">{deniedMessage}</p>}
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 px-4 py-2 border-b border-gray-100">
            <p className="text-xs text-gray-500">自分に営業のチェックがあるプロジェクトの取引先を、会社ごとにまとめて表示します（読むだけ）</p>
            <div className="relative ml-auto w-full md:w-64">
              <MagnifyingGlass className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400 text-sm" aria-hidden />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="会社名で絞り込み"
                aria-label="会社名で絞り込み"
                className="w-full h-7 pl-7 pr-2 text-xs text-gray-900 bg-surface border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
              />
            </div>
          </div>

          {status === 'ready' && (
            <div className="flex items-center gap-4 px-4 py-1.5 border-b border-gray-100 text-xs text-gray-500">
              <span className="tabular-nums">
                {visible.length} 社{truncated ? '以上' : ''}
              </span>
              {isLoadingMore && <span className="text-gray-400">ほかのプロジェクトを読み込み中...</span>}
            </div>
          )}

          {truncated && status === 'ready' && (
            <div className="px-4 py-2 border-b border-gray-100 text-xs text-gray-600">{TRUNCATED_MESSAGE}</div>
          )}

          {recheckNotice}

          {hasError && status === 'ready' && companies.length > 0 && (
            <div role="alert" className="flex items-center gap-3 px-4 py-2 border-b border-gray-100 text-xs text-gray-600">
              <span>一部のプロジェクトを読み込めませんでした。</span>
              <button type="button" onClick={() => void retry()} className="text-indigo-ink hover:underline">
                読み直す
              </button>
            </div>
          )}

          <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto">
            {status === 'loading' ? (
              <div aria-busy="true">
                {(mineStatus === 'paused' || spacesPaused) && <p className="px-4 py-2 text-xs text-gray-500">{WAITING_MESSAGE}</p>}
                {Array.from({ length: SKELETON_ROWS }).map((_, i) => (
                  <div key={i} className="h-11 border-b border-gray-100 px-4 flex items-center">
                    <div className="h-3 w-48 rounded bg-gray-100" />
                  </div>
                ))}
              </div>
            ) : status === 'error' || (hasError && companies.length === 0) ? (
              // 失敗が残る 0 社は「取引先はまだありません」と言わない（空とは確定していない）
              <div className="px-4 py-8 text-sm text-gray-500">
                <p>顧客を読み込めませんでした。</p>
                <button type="button" onClick={() => void retry()} className="mt-2 text-indigo-ink hover:underline">
                  読み直す
                </button>
              </div>
            ) : companies.length === 0 ? (
              <p className="px-4 py-8 text-sm text-gray-500">取引先はまだありません</p>
            ) : visible.length === 0 ? (
              <p className="px-4 py-8 text-sm text-gray-500">条件に合う会社はありません</p>
            ) : (
              <ul style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                {virtualizer.getVirtualItems().map((vItem) => {
                  const company = visible[vItem.index]
                  if (!company) return null
                  return (
                    <CompanyRow
                      key={company.key}
                      orgId={orgId}
                      company={company}
                      index={vItem.index}
                      top={vItem.start}
                      open={openKeys.has(company.key)}
                      onToggle={toggle}
                      measureElement={virtualizer.measureElement}
                    />
                  )
                })}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  )
}
