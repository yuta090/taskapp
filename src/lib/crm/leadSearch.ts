/**
 * リードの絞り込み。手元に読み込んだ全件に対する純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 呼び出し側は useMemo で、絞り込みのたびに通信しない。
 */
import { normalizeSearchText, type OwnerFilter } from '@/lib/crm/accountSearch'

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

/** 検索語の判定に使う、リードの文字の列（無くてもよい）。CrmLead はそのまま渡せる */
export interface LeadTextRow {
  name?: string | null
  last_name_kana?: string | null
  first_name_kana?: string | null
  company?: string | null
  company_kana?: string | null
  email?: string | null
  phone?: string | null
  mobile_phone?: string | null
  phone_digits?: string | null
}

function digitsOf(value: string | null | undefined): string {
  if (!value) return ''
  return value.normalize('NFKC').replace(/\D/g, '')
}

/**
 * 検索語での絞り込み（読み込みの上限を超えた space のサーバー検索の画面で使う）。元の並び順を保つ。
 * 氏名・フリガナ・会社名・メール・電話（数字だけ）のどれかに部分一致すれば当たり。
 * 取引先・責任者の検索と同じく、全角半角・大文字小文字・空白・かな種を無視する。
 */
export function filterLeadsByQuery<T extends LeadTextRow>(rows: readonly T[], query: string): T[] {
  const needle = normalizeSearchText(query)
  if (needle === '') return rows.slice()
  const needleDigits = digitsOf(query)
  const useDigits = needleDigits.length >= 2 && /^[\d\s\-()+－]+$/.test(query.normalize('NFKC'))

  return rows.filter((row) => {
    const text = [row.name, row.last_name_kana, row.first_name_kana, row.company, row.company_kana, row.email]
      .map(normalizeSearchText)
      .join('\u0000')
    if (text.includes(needle)) return true
    if (!useDigits) return false
    const digits = row.phone_digits ?? `${digitsOf(row.phone)} ${digitsOf(row.mobile_phone)}`
    return digits.includes(needleDigits)
  })
}
