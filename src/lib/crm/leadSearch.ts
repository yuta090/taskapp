/**
 * リードの絞り込み。手元に読み込んだ全件に対する純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 呼び出し側は useMemo で、絞り込みのたびに通信しない。
 */
import type { OwnerFilter } from '@/lib/crm/accountSearch'

export interface LeadSearchRow {
  id: string
  /** リード状況の api_name */
  status: string
  is_converted: boolean
  owner_id: string | null
}

/** 状況の見方: 未対応 = 既定の状況 / 対応中 = 既定でも取引開始済みでもないもの / すべて */
export type LeadStatusView = 'new' | 'working' | 'all'

export const LEAD_STATUS_VIEWS: ReadonlyArray<{ id: LeadStatusView; label: string }> = [
  { id: 'new', label: '未対応' },
  { id: 'working', label: '対応中' },
  { id: 'all', label: 'すべて' },
]

export interface LeadFilterOptions {
  /** 'me' = 自分 / 'all' = 全員 / それ以外 = その人の user_id */
  ownerFilter: OwnerFilter
  meId: string | null
  statusView: LeadStatusView
  /** false の間は、取引開始済みのリードを出さない */
  includeConverted: boolean
  /** 既定の状況（is_default）の api_name。読めていなければ null */
  defaultStatus: string | null
}

/** 一覧の絞り込み（担当・状況・取引開始済みも）。元の並び順を保つ。状況は名前でなく属性で見る */
export function filterLeads<T extends LeadSearchRow>(rows: readonly T[], options: LeadFilterOptions): T[] {
  const { ownerFilter, meId, statusView, includeConverted, defaultStatus } = options
  const wantedOwner = ownerFilter === 'all' ? null : ownerFilter === 'me' ? meId : ownerFilter

  return rows.filter((row) => {
    if (row.is_converted && !includeConverted) return false
    if (ownerFilter !== 'all' && (wantedOwner == null || row.owner_id !== wantedOwner)) return false
    if (statusView === 'new') return defaultStatus != null && row.status === defaultStatus && !row.is_converted
    if (statusView === 'working') return row.status !== defaultStatus && !row.is_converted
    return true
  })
}
