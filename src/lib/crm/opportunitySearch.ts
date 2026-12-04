/**
 * 商談の見方（5 つ）・担当・検索語の絞り込み。手元に読み込んだ全件に対する純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 判定はフェーズの名前ではなく属性（is_closed / is_won / is_post_win）で行う（フェーズは space ごとに直せるため）。
 * 10,000 件を毎キー入力で舐めても足りる軽さにするため、比べる文字列は 1 行ごとに作って覚えておく。
 */
import { normalizeSearchText, type OwnerFilter } from '@/lib/crm/accountSearch'
import { jstDayStartUtc } from '@/lib/datetime/jstNow'
import type { CrmOpportunityStage } from '@/types/database'

export type OpportunityStatusView = 'open_all' | 'pre_win' | 'post_win' | 'won' | 'lost'

export const OPPORTUNITY_STATUS_VIEWS: ReadonlyArray<{ id: OpportunityStatusView; label: string }> = [
  { id: 'open_all', label: '未完了すべて' },
  { id: 'pre_win', label: '受注前の進行中' },
  { id: 'post_win', label: '受注後の手続き中' },
  { id: 'won', label: '受注' },
  { id: 'lost', label: '失注' },
]

/** 受注・失注の見方に出す期間（日）。これより前に更新されたものは出さない */
export const CLOSED_VIEW_DAYS = 90
const DAY_MS = 24 * 60 * 60 * 1000

export interface OpportunitySearchRow {
  id: string
  name: string
  account_id: string | null
  stage_name: string
  next_step: string | null
  is_closed: boolean
  is_won: boolean
  owner_id: string | null
  updated_at: string
}

export type OpportunityStageLike = Pick<CrmOpportunityStage, 'api_name' | 'is_post_win'>

export interface OpportunityFilterOptions {
  view: OpportunityStatusView
  /** フェーズ（無効なものも含める。無効になったフェーズの行も判定できるように） */
  stages: readonly OpportunityStageLike[]
  now?: Date
  /** 'me' = 自分 / 'all' = 全員 / それ以外 = その人の user_id */
  ownerFilter: OwnerFilter
  meId: string | null
  query: string
  /** 取引先の id から取引先名を引く（取引先の全件キャッシュから作る） */
  accountNameOf: (accountId: string | null) => string | null | undefined
}

interface Haystack {
  accountName: string
  text: string
}

// 行は更新のたびに別のオブジェクトになる（楽観更新が行を作り直す）ので、行をキーにして覚えて問題ない
const haystackCache = new WeakMap<object, Haystack>()

function haystackOf(row: OpportunitySearchRow, accountName: string): string {
  const cached = haystackCache.get(row)
  if (cached && cached.accountName === accountName) return cached.text
  const text = [row.name, accountName, row.next_step].map(normalizeSearchText).join('\u0000')
  haystackCache.set(row, { accountName, text })
  return text
}

function matchesView(
  row: OpportunitySearchRow,
  view: OpportunityStatusView,
  postWin: ReadonlySet<string>,
  closedSinceMs: number
): boolean {
  switch (view) {
    case 'open_all':
      return !row.is_closed
    case 'pre_win':
      return !row.is_closed && !postWin.has(row.stage_name)
    case 'post_win':
      return !row.is_closed && postWin.has(row.stage_name)
    case 'won':
      return row.is_closed && row.is_won && Date.parse(row.updated_at) >= closedSinceMs
    case 'lost':
      return row.is_closed && !row.is_won && Date.parse(row.updated_at) >= closedSinceMs
  }
}

function prepare(options: Pick<OpportunityFilterOptions, 'stages' | 'now'>) {
  const postWin = new Set(options.stages.filter((s) => s.is_post_win).map((s) => s.api_name))
  // 「今日の日本時間 0 時」から 90 日前（日本は夏時間が無いので日数 × 24 時間でよい）
  const closedSinceMs = jstDayStartUtc(options.now ?? new Date()).getTime() - CLOSED_VIEW_DAYS * DAY_MS
  return { postWin, closedSinceMs }
}

function matchesOwnerAndQuery(row: OpportunitySearchRow, options: OpportunityFilterOptions, needle: string, wantedOwner: string | null): boolean {
  if (options.ownerFilter !== 'all' && (wantedOwner == null || row.owner_id !== wantedOwner)) return false
  if (needle === '') return true
  return haystackOf(row, options.accountNameOf(row.account_id) ?? '').includes(needle)
}

function wantedOwnerOf(options: OpportunityFilterOptions): string | null {
  return options.ownerFilter === 'all' ? null : options.ownerFilter === 'me' ? options.meId : options.ownerFilter
}

/** 一覧の絞り込み（見方・担当・検索語）。元の並び順を保つ。検索語は商談名・取引先名・次のステップに部分一致 */
export function filterOpportunities<T extends OpportunitySearchRow>(rows: readonly T[], options: OpportunityFilterOptions): T[] {
  const { postWin, closedSinceMs } = prepare(options)
  const needle = normalizeSearchText(options.query)
  const wantedOwner = wantedOwnerOf(options)
  return rows.filter(
    (row) => matchesView(row, options.view, postWin, closedSinceMs) && matchesOwnerAndQuery(row, options, needle, wantedOwner)
  )
}

/** 見方ごとの件数（担当・検索語を当てたあと）。見方の切り替えボタンに添える */
export function countByStatusView(
  rows: readonly OpportunitySearchRow[],
  options: Omit<OpportunityFilterOptions, 'view'>
): Record<OpportunityStatusView, number> {
  const { postWin, closedSinceMs } = prepare(options)
  const needle = normalizeSearchText(options.query)
  const full = { ...options, view: 'open_all' as const }
  const wantedOwner = wantedOwnerOf(full)
  const counts: Record<OpportunityStatusView, number> = { open_all: 0, pre_win: 0, post_win: 0, won: 0, lost: 0 }
  for (const row of rows) {
    if (!matchesOwnerAndQuery(row, full, needle, wantedOwner)) continue
    for (const { id } of OPPORTUNITY_STATUS_VIEWS) {
      if (matchesView(row, id, postWin, closedSinceMs)) counts[id]++
    }
  }
  return counts
}
