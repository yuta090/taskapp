'use client'

import { useCallback, useMemo, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useCrmInspector, type CrmRecordRef } from '@/components/crm/useCrmInspector'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmActivities } from '@/lib/hooks/useCrmActivities'
import { useCrmOpportunities, CRM_OPPORTUNITIES_MAX_ROWS } from '@/lib/hooks/useCrmOpportunities'
import { useCrmOpportunityStages } from '@/lib/hooks/useCrmOpportunityStages'
import { useCrmLeads, CRM_LEADS_MAX_ROWS } from '@/lib/hooks/useCrmLeads'
import { useCrmLeadStatuses } from '@/lib/hooks/useCrmLeadStatuses'
import { useCrmOwners } from '@/lib/hooks/useCrmOwners'
import { formatAmountYen } from '@/lib/crm/opportunityFields'
import { FOLLOW_UP_ISSUE_LABEL } from '@/lib/crm/followUp'
import { DASHBOARD_PERIODS, summarizeDashboard, type DashboardPeriod } from '@/lib/crm/dashboard'

interface CrmDashboardClientProps {
  orgId: string
  spaceId: string
}

const PERIOD_IDS = new Set<string>(DASHBOARD_PERIODS.map((p) => p.id))
const ATTENTION_MAX = 8
const UNASSIGNED = '未割り当て'

const yen = (n: number) => formatAmountYen(Math.round(n)) || '¥0'

function Card({ title, children, action, testId }: { title: string; children: React.ReactNode; action?: React.ReactNode; testId: string }) {
  return (
    <section data-testid={testId} className="flex min-w-0 flex-col rounded-lg border border-gray-200 bg-surface">
      <header className="flex h-10 items-center justify-between border-b border-gray-100 px-4">
        <h2 className="text-sm font-medium text-gray-900">{title}</h2>
        {action}
      </header>
      <div className="min-w-0 flex-1 p-4">{children}</div>
    </section>
  )
}

function Stat({ label, value, sub, testId }: { label: string; value: string; sub?: string; testId: string }) {
  return (
    <div data-testid={testId} className="rounded-lg border border-gray-200 bg-surface px-4 py-3">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums text-gray-900">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-gray-500">{sub}</p>}
    </div>
  )
}

/**
 * 営業のダッシュボード（CRM_SPEC 3-9・PR26 の無料の 4 枚）。
 * 商談・未完了の ToDo・リードは各タブと同じ hook の全件を使い、集計は手元で行う（lib/crm/dashboard.ts）。
 * 読める行は RLS で決まるので、チェックの無い人は 0 件の集計になる。
 */
export function CrmDashboardClient({ orgId, spaceId }: CrmDashboardClientProps) {
  const searchParams = useSearchParams()
  const basePath = `/${orgId}/project/${spaceId}/crm`
  const { meId } = useCrmPermissions(orgId, spaceId)

  const { opportunities, isPending: oppPending, error: oppError, truncated: oppTruncated } = useCrmOpportunities({ spaceId, orgId, meId })
  const { openActivities, openPending, openLoadingError, openTruncated } = useCrmActivities({ spaceId, orgId, meId, withOpen: true, withAll: false })
  const { stages, isPending: stagesPending, error: stagesError } = useCrmOpportunityStages({ spaceId })
  const { leads, isPending: leadsPending, error: leadsError, truncated: leadsTruncated } = useCrmLeads({ spaceId, orgId, meId })
  const { defaultStatus, isPending: statusesPending, error: statusesError } = useCrmLeadStatuses({ spaceId })
  const { owners, ownerNameById } = useCrmOwners({ spaceId, orgId, meId })

  const initialPeriod = searchParams.get('period')
  const [period, setPeriod] = useState<DashboardPeriod>(
    initialPeriod && PERIOD_IDS.has(initialPeriod) ? (initialPeriod as DashboardPeriod) : 'month'
  )
  const [ownerParam, setOwnerId] = useState<string | null>(searchParams.get('owner') || null)
  // 候補に無い担当者（消えた人・手で書いた URL・候補を読めていない）は全員として扱う。選択欄の「全員」と集計をそろえる
  const ownerId = ownerParam != null && owners.some((o) => o.id === ownerParam) ? ownerParam : null
  const [showAllAttention, setShowAllAttention] = useState(false)
  const [selection, setSelection] = useState<CrmRecordRef | null>(null)
  // 「今日」は開いた時点で固定する（描画のたびに集計をやり直さない）
  const [now] = useState(() => new Date())

  const changePeriod = useCallback((next: DashboardPeriod) => {
    setPeriod(next)
    replaceQuery('period', next === 'month' ? null : next)
  }, [])
  const changeOwner = useCallback((next: string | null) => {
    setOwnerId(next)
    replaceQuery('owner', next)
  }, [])

  // 未完了の ToDo を読み終えるまで・上限で打ち切られたときは、商談の抜け漏れを出さない（「ToDo なし」と誤って出さない）
  const followUpReady = !openPending && !openLoadingError && !openTruncated
  const summary = useMemo(
    () =>
      summarizeDashboard({
        opportunities,
        openTodos: followUpReady ? openActivities : null,
        leads,
        stages,
        defaultLeadStatus: defaultStatus?.api_name ?? null,
        period,
        ownerId,
        now,
      }),
    [opportunities, followUpReady, openActivities, leads, stages, defaultStatus, period, ownerId, now]
  )

  useCrmInspector({ orgId, spaceId, selection, onClose: () => setSelection(null) })

  const ownerName = (id: string | null) => (id == null ? UNASSIGNED : (ownerNameById.get(id) ?? '—'))
  const periodLabel = DASHBOARD_PERIODS.find((p) => p.id === period)?.label ?? ''
  const maxStageCount = Math.max(1, ...summary.stages.map((s) => s.count))
  // どれか 1 つでも初めての読み込み中なら、数字と「ありません」を出さない（届いた順に数が増えて見えないように）。
  // キャッシュがあれば isPending は false なので、2 回目以降はすぐ出る
  const loading = oppPending || stagesPending || leadsPending || statusesPending
  const todosFailed = openLoadingError || openTruncated
  // 商談・フェーズ・リード・リードの状況のどれかを読めなかったら、¥0 や「ありません」と確定した数字に見せない
  const failed = !!oppError || !!stagesError || !!leadsError || !!statusesError
  const truncatedNote = [
    oppTruncated && `商談は最初の ${CRM_OPPORTUNITIES_MAX_ROWS.toLocaleString()} 件`,
    leadsTruncated && `リードは最初の ${CRM_LEADS_MAX_ROWS.toLocaleString()} 件`,
  ].filter(Boolean)
  const statValue = (v: string) => (failed ? '—' : loading ? '…' : v)
  const attentionRows = showAllAttention ? summary.attention : summary.attention.slice(0, ATTENTION_MAX)

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-gray-50">
      <div className="mx-auto flex max-w-6xl flex-col gap-4 p-4 md:p-6">
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="期間" className="flex items-center rounded-md border border-gray-200 bg-surface p-0.5">
            {DASHBOARD_PERIODS.map((p) => (
              <button
                key={p.id}
                type="button"
                aria-pressed={period === p.id}
                onClick={() => changePeriod(p.id)}
                className={`rounded px-2.5 py-1 text-xs font-medium ${
                  period === p.id ? 'bg-gray-100 text-gray-900' : 'text-gray-500 hover:text-gray-700'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <select
            aria-label="担当者"
            value={ownerId ?? ''}
            onChange={(e) => changeOwner(e.target.value === '' ? null : e.target.value)}
            className="h-8 rounded-md border border-gray-200 bg-surface px-2 text-xs text-gray-700"
          >
            <option value="">担当者：全員</option>
            {owners.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
          <p className="ml-auto text-xs text-gray-500">
            {summary.period.start.replaceAll('-', '/')}〜{summary.period.end.replaceAll('-', '/')}
          </p>
        </div>

        {failed && <p className="text-xs text-red-600">営業のデータを読み込めませんでした。時間をおいて開き直してください</p>}
        {!failed && truncatedNote.length > 0 && (
          <p className="text-xs text-gray-500">件数が多いため、{truncatedNote.join('、')}だけで集計しています</p>
        )}

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Stat testId="crm-dashboard-won" label={`受注済み（${periodLabel}）`} value={statValue(yen(summary.wonAmount))} sub={loading || failed ? undefined : `${summary.wonCount} 件`} />
          <Stat testId="crm-dashboard-forecast" label={`見込み（${periodLabel}）`} value={statValue(yen(summary.forecastAmount))} sub="金額 × 確度" />
          <Stat
            testId="crm-dashboard-attention-count"
            label="要対応"
            value={summary.followUpReady ? statValue(`${summary.attentionCount} 件`) : failed || todosFailed ? '—' : '…'}
            sub="期限切れ・ToDo 未設定・未着手のリード"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <Card
            testId="crm-dashboard-stages"
            title="フェーズ別の商談"
            action={
              <Link href={`${basePath}/opportunities`} className="text-xs text-gray-500 hover:text-gray-700">
                商談を開く
              </Link>
            }
          >
            {loading && !failed && <p className="text-xs text-gray-500">読み込み中です</p>}
            {!loading && !failed && (
            <ul className="flex flex-col gap-2">
              {summary.stages.map((s) => (
                <li key={s.api_name} className="grid grid-cols-[112px_minmax(0,1fr)_96px] items-center gap-3 text-xs">
                  <span className="truncate text-gray-700">{s.label}</span>
                  <span className="h-2 rounded-full bg-gray-100">
                    <span
                      className={`block h-2 rounded-full ${s.isPostWin ? 'bg-emerald-500' : 'bg-indigo-500'}`}
                      style={{ width: `${(s.count / maxStageCount) * 100}%` }}
                    />
                  </span>
                  <span className="text-right tabular-nums text-gray-700">
                    {s.count} 件 <span className="text-gray-500">{s.amount !== 0 ? yen(s.amount) : ''}</span>
                  </span>
                </li>
              ))}
            </ul>
            )}
          </Card>

          <Card testId="crm-dashboard-attention" title="要対応">
            {todosFailed ? (
              <p className="mb-2 text-xs text-gray-500">ToDo を読み切れなかったため、商談の要対応は出していません</p>
            ) : (
              !summary.followUpReady && <p className="mb-2 text-xs text-gray-500">ToDo を読み込み中です</p>
            )}
            {failed ? null : loading ? (
              <p className="text-xs text-gray-500">読み込み中です</p>
            ) : summary.attention.length === 0 ? (
              summary.followUpReady && <p className="text-xs text-gray-500">対応が必要なものはありません</p>
            ) : (
              <ul className="flex flex-col divide-y divide-gray-100">
                {attentionRows.map((a) => (
                  <li key={`${a.kind}:${a.id}`}>
                    <button
                      type="button"
                      onClick={() => setSelection({ kind: a.kind, id: a.id })}
                      className="flex w-full items-center gap-2 py-2 text-left hover:bg-gray-50"
                    >
                      <span className="min-w-0 flex-1 truncate text-sm text-gray-900">{a.name}</span>
                      {a.reasons.map((r) => (
                        <span
                          key={r}
                          className={`flex-shrink-0 rounded-full border px-2 py-0.5 text-2xs font-medium ${
                            r === FOLLOW_UP_ISSUE_LABEL.overdue_task
                              ? 'border-red-100 bg-surface text-red-600'
                              : 'border-orange-100 bg-orange-50 text-orange-ink'
                          }`}
                        >
                          {r}
                        </span>
                      ))}
                      <span className="w-16 flex-shrink-0 truncate text-right text-xs text-gray-500">{ownerName(a.ownerId)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {!failed && !loading && summary.attention.length > ATTENTION_MAX && (
              <button
                type="button"
                onClick={() => setShowAllAttention((v) => !v)}
                className="mt-2 text-xs text-gray-500 hover:text-gray-700"
              >
                {showAllAttention ? 'たたむ' : `ほか ${summary.attention.length - ATTENTION_MAX} 件を表示`}
              </button>
            )}
          </Card>
        </div>

        <Card testId="crm-dashboard-owners" title="担当者別">
          {failed ? null : loading ? (
            <p className="text-xs text-gray-500">読み込み中です</p>
          ) : summary.owners.length === 0 ? (
            <p className="text-xs text-gray-500">進行中の商談はありません</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-gray-500">
                  <th className="pb-2 font-normal">担当</th>
                  <th className="pb-2 text-right font-normal">進行中の商談</th>
                  <th className="pb-2 text-right font-normal">見込み（{periodLabel}）</th>
                  <th className="pb-2 text-right font-normal">期限切れの ToDo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {summary.owners.map((o) => (
                  <tr key={o.ownerId ?? 'none'} className="text-gray-900">
                    <td className="py-2">{ownerName(o.ownerId)}</td>
                    <td className="py-2 text-right tabular-nums">{o.openCount} 件</td>
                    <td className="py-2 text-right tabular-nums">{yen(o.forecastAmount)}</td>
                    <td className={`py-2 text-right tabular-nums ${o.overdueTodos > 0 ? 'text-red-600' : ''}`}>
                      {summary.followUpReady ? `${o.overdueTodos} 件` : todosFailed ? '—' : '…'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </div>
    </div>
  )
}
