import { describe, expect, it } from 'vitest'
import {
  filterOpportunities,
  countByStatusView,
  OPPORTUNITY_STATUS_VIEWS,
  type OpportunitySearchRow,
} from '@/lib/crm/opportunitySearch'
import type { CrmOpportunityStage } from '@/types/database'

const NOW = new Date('2026-12-04T03:00:00Z') // 日本の 2026-12-04 12:00
const ME = 'user-me'
const OTHER = 'user-other'

function stage(api: string, over: Partial<CrmOpportunityStage> = {}): Pick<CrmOpportunityStage, 'api_name' | 'is_post_win' | 'label'> {
  return { api_name: api, label: api, is_post_win: false, ...over }
}
const STAGES = [
  stage('見積提出'),
  stage('社内手続き', { is_post_win: true }),
  stage('受注'),
  stage('失注'),
]

function row(over: Partial<OpportunitySearchRow> & { id: string; name: string }): OpportunitySearchRow {
  return {
    account_id: null,
    stage_name: '見積提出',
    next_step: null,
    is_closed: false,
    is_won: false,
    owner_id: null,
    updated_at: '2026-12-01T00:00:00+09:00',
    ...over,
  }
}

const ROWS: OpportunitySearchRow[] = [
  row({ id: 'a', name: 'ホームページ制作', account_id: 'acc-1', owner_id: ME }),
  row({ id: 'b', name: '保守契約', account_id: 'acc-2', stage_name: '社内手続き', owner_id: OTHER, next_step: '請求書を送る' }),
  row({ id: 'c', name: '去年の受注', stage_name: '受注', is_closed: true, is_won: true, updated_at: '2026-10-01T00:00:00+09:00' }),
  row({ id: 'd', name: '古い受注', stage_name: '受注', is_closed: true, is_won: true, updated_at: '2026-01-01T00:00:00+09:00' }),
  row({ id: 'e', name: '最近の失注', stage_name: '失注', is_closed: true, is_won: false, updated_at: '2026-11-20T00:00:00+09:00' }),
  row({ id: 'f', name: '古い失注', stage_name: '失注', is_closed: true, is_won: false, updated_at: '2026-06-01T00:00:00+09:00' }),
]
const NAMES = new Map([
  ['acc-1', '株式会社アルカラ'],
  ['acc-2', '山田工業'],
])
const base = {
  view: 'open_all' as const,
  stages: STAGES,
  now: NOW,
  ownerFilter: 'all' as const,
  meId: ME,
  query: '',
  accountNameOf: (id: string | null) => (id ? NAMES.get(id) ?? null : null),
}
const ids = (rows: OpportunitySearchRow[]) => rows.map((r) => r.id)

describe('OPPORTUNITY_STATUS_VIEWS', () => {
  it('5 つの見方を決まった順で持つ。先頭が既定（未完了すべて）', () => {
    expect(OPPORTUNITY_STATUS_VIEWS.map((v) => v.id)).toEqual(['open_all', 'pre_win', 'post_win', 'won', 'lost'])
    expect(OPPORTUNITY_STATUS_VIEWS.map((v) => v.label)).toEqual(['未完了すべて', '受注前の進行中', '受注後の手続き中', '受注', '失注'])
  })
})

describe('filterOpportunities — 見方', () => {
  it('未完了すべて: 完了していないもの全部（受注後の手続き中も含む）', () => {
    expect(ids(filterOpportunities(ROWS, base))).toEqual(['a', 'b'])
  })

  it('受注前の進行中: 未完了で、受注後の手続きではないもの', () => {
    expect(ids(filterOpportunities(ROWS, { ...base, view: 'pre_win' }))).toEqual(['a'])
  })

  it('受注後の手続き中: 未完了で、フェーズが is_post_win のもの', () => {
    expect(ids(filterOpportunities(ROWS, { ...base, view: 'post_win' }))).toEqual(['b'])
  })

  it('受注: 完了して受注で、直近 90 日に更新されたもの', () => {
    expect(ids(filterOpportunities(ROWS, { ...base, view: 'won' }))).toEqual(['c'])
  })

  it('失注: 完了して失注で、直近 90 日に更新されたもの', () => {
    expect(ids(filterOpportunities(ROWS, { ...base, view: 'lost' }))).toEqual(['e'])
  })

  it('90 日の境目は日本時間の日付で数える（90 日前の 0 時 JST ちょうどは含む・1 ミリ秒前は含まない）', () => {
    // 今日 = 日本の 2026-12-04。90 日前 = 2026-09-05 の 0:00 JST
    const on = row({ id: 'on', name: 'x', stage_name: '受注', is_closed: true, is_won: true, updated_at: '2026-09-05T00:00:00+09:00' })
    const before = row({ id: 'before', name: 'y', stage_name: '受注', is_closed: true, is_won: true, updated_at: '2026-09-04T23:59:59.999+09:00' })
    expect(ids(filterOpportunities([on, before], { ...base, view: 'won' }))).toEqual(['on'])
  })

  it('フェーズの名前の文字列では判定しない（フェーズの属性で判定する）', () => {
    const renamed = [stage('受注済み手続き', { is_post_win: true })]
    const r = row({ id: 'z', name: 'z', stage_name: '受注済み手続き' })
    expect(ids(filterOpportunities([r], { ...base, view: 'post_win', stages: renamed }))).toEqual(['z'])
    expect(ids(filterOpportunities([r], { ...base, view: 'pre_win', stages: renamed }))).toEqual([])
  })

  it('フェーズの一覧に無い行は、受注前の進行中として扱う', () => {
    const r = row({ id: 'z', name: 'z', stage_name: 'どこにもない' })
    expect(ids(filterOpportunities([r], { ...base, view: 'pre_win' }))).toEqual(['z'])
  })
})

describe('filterOpportunities — 担当・検索語', () => {
  it('担当: 自分・特定の人。自分が分からなければ 0 件', () => {
    expect(ids(filterOpportunities(ROWS, { ...base, ownerFilter: 'me' }))).toEqual(['a'])
    expect(ids(filterOpportunities(ROWS, { ...base, ownerFilter: OTHER }))).toEqual(['b'])
    expect(filterOpportunities(ROWS, { ...base, ownerFilter: 'me', meId: null })).toEqual([])
  })

  it('商談名・取引先名・次のステップで探せる（全角半角・大文字小文字・空白を無視）', () => {
    expect(ids(filterOpportunities(ROWS, { ...base, query: 'ホームページ' }))).toEqual(['a'])
    expect(ids(filterOpportunities(ROWS, { ...base, query: 'アルカラ' }))).toEqual(['a'])
    expect(ids(filterOpportunities(ROWS, { ...base, query: '請求書' }))).toEqual(['b'])
    expect(ids(filterOpportunities(ROWS, { ...base, query: '山田 工業' }))).toEqual(['b'])
  })

  it('見方と検索語は重ねて効く', () => {
    expect(ids(filterOpportunities(ROWS, { ...base, view: 'won', query: '去年' }))).toEqual(['c'])
    expect(ids(filterOpportunities(ROWS, { ...base, view: 'won', query: 'ホームページ' }))).toEqual([])
  })
})

describe('countByStatusView', () => {
  it('担当・検索語を当てたあとの件数を、見方ごとに返す', () => {
    expect(countByStatusView(ROWS, base)).toEqual({ open_all: 2, pre_win: 1, post_win: 1, won: 1, lost: 1 })
    expect(countByStatusView(ROWS, { ...base, ownerFilter: 'me' })).toEqual({ open_all: 1, pre_win: 1, post_win: 0, won: 0, lost: 0 })
  })
})
