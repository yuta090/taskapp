import { describe, expect, it } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import {
  syncActivitiesAfterAccountDelete,
  syncActivitiesAfterAccountMove,
  syncActivitiesAfterContactDelete,
  syncActivitiesAfterOpportunityDelete,
} from '@/lib/crm/activityCache'
import type { CrmActivity } from '@/types/database'

const SPACE = 's1'

function a(over: Partial<CrmActivity> & { id: string }): CrmActivity {
  return {
    what_account_id: null,
    what_opportunity_id: null,
    who_contact_id: null,
    account_id: null,
    ...over,
  } as CrmActivity
}

function setup(rows: CrmActivity[] | undefined) {
  const qc = new QueryClient()
  if (rows) qc.setQueryData(crmQueryKeys.activities(SPACE), rows)
  return qc
}
const read = (qc: QueryClient) => qc.getQueryData<CrmActivity[]>(crmQueryKeys.activities(SPACE))

describe('活動のキャッシュを、DB の連鎖（cascade）に合わせる', () => {
  it('商談を消すと、その商談の活動も消える', () => {
    const qc = setup([a({ id: '1', what_opportunity_id: 'o1' }), a({ id: '2', what_opportunity_id: 'o2' })])
    syncActivitiesAfterOpportunityDelete(qc, SPACE, 'o1')
    expect(read(qc)?.map((r) => r.id)).toEqual(['2'])
  })

  it('取引先を消すと、取引先・その商談・その責任者につく活動も消える（account_id で見る）', () => {
    const qc = setup([
      a({ id: '1', what_account_id: 'acc', account_id: 'acc' }),
      a({ id: '2', what_opportunity_id: 'o1', account_id: 'acc' }),
      a({ id: '3', who_contact_id: 'c1', account_id: 'acc' }),
      a({ id: '4', what_account_id: 'other', account_id: 'other' }),
    ])
    syncActivitiesAfterAccountDelete(qc, SPACE, 'acc')
    expect(read(qc)?.map((r) => r.id)).toEqual(['4'])
  })

  it('責任者を消すと、活動は残り、責任者だけ外れる（取引先は残る）', () => {
    const qc = setup([a({ id: '1', who_contact_id: 'c1', account_id: 'acc' }), a({ id: '2', who_contact_id: 'c2' })])
    syncActivitiesAfterContactDelete(qc, SPACE, 'c1')
    expect(read(qc)?.[0]).toMatchObject({ id: '1', who_contact_id: null, account_id: 'acc' })
    expect(read(qc)?.[1].who_contact_id).toBe('c2')
  })

  it('商談の取引先を付け替えると、その商談の活動の取引先も変わる', () => {
    const qc = setup([a({ id: '1', what_opportunity_id: 'o1', account_id: 'old' }), a({ id: '2', what_opportunity_id: 'o2', account_id: 'old' })])
    syncActivitiesAfterAccountMove(qc, SPACE, { opportunityId: 'o1' }, 'new')
    expect(read(qc)?.map((r) => r.account_id)).toEqual(['new', 'old'])
  })

  it('責任者の取引先を付け替えると、他の関連先が無い活動だけ変わる', () => {
    const qc = setup([
      a({ id: '1', who_contact_id: 'c1', account_id: 'old' }),
      a({ id: '2', who_contact_id: 'c1', what_opportunity_id: 'o9', account_id: 'opp-acc' }),
    ])
    syncActivitiesAfterAccountMove(qc, SPACE, { contactId: 'c1' }, null)
    expect(read(qc)?.map((r) => r.account_id)).toEqual([null, 'opp-acc'])
  })

  it('取引先を消すと、取引先の責任者も DB が消すので、残る活動の責任者も外れる（取引先を外した商談の ToDo は残る）', () => {
    const qc = setup([
      a({ id: '1', what_opportunity_id: 'o-free', who_contact_id: 'c-of-acc', account_id: null }),
      a({ id: '2', what_opportunity_id: 'o-free', who_contact_id: 'c-other', account_id: null }),
      a({ id: '3', who_contact_id: 'c-of-acc', account_id: 'acc' }),
    ])
    syncActivitiesAfterAccountDelete(qc, SPACE, 'acc', ['c-of-acc'])
    expect(read(qc)?.map((r) => [r.id, r.who_contact_id])).toEqual([
      ['1', null],
      ['2', 'c-other'],
    ])
  })

  it('取引先を消すとき、責任者の一覧を読んでいなくて分からないなら、活動の一覧を取り直す印を付ける', () => {
    const qc = setup([a({ id: '1', what_opportunity_id: 'o-free', who_contact_id: 'c1', account_id: null })])
    syncActivitiesAfterAccountDelete(qc, SPACE, 'acc', undefined)
    expect(qc.getQueryState(crmQueryKeys.activities(SPACE))?.isInvalidated).toBe(true)
  })

  it('未完了の一覧にも同じ連鎖を当てる（商談を消す・取引先を消す・責任者を消す・取引先を付け替える）', () => {
    const qc = new QueryClient()
    const rows = [
      a({ id: '1', what_opportunity_id: 'o1', account_id: 'acc' }),
      a({ id: '2', what_account_id: 'acc', account_id: 'acc' }),
      a({ id: '3', what_opportunity_id: 'o-free', who_contact_id: 'c1', account_id: null }),
      a({ id: '4', who_contact_id: 'c2', account_id: 'old' }),
    ]
    qc.setQueryData(crmQueryKeys.activities(SPACE), rows)
    qc.setQueryData(crmQueryKeys.openActivities(SPACE), { rows, truncated: true })
    const open = () => qc.getQueryData<{ rows: CrmActivity[]; truncated: boolean }>(crmQueryKeys.openActivities(SPACE))?.rows

    syncActivitiesAfterOpportunityDelete(qc, SPACE, 'o1')
    expect(open()?.map((r) => r.id)).toEqual(['2', '3', '4'])
    syncActivitiesAfterAccountMove(qc, SPACE, { contactId: 'c2' }, 'new')
    expect(open()?.find((r) => r.id === '4')?.account_id).toBe('new')
    syncActivitiesAfterContactDelete(qc, SPACE, 'c1')
    expect(open()?.find((r) => r.id === '3')?.who_contact_id).toBeNull()
    syncActivitiesAfterAccountDelete(qc, SPACE, 'acc', [])
    expect(open()?.map((r) => r.id)).toEqual(['3', '4'])
    // 切れたかどうかの印は、手元の直しでは変えない
    expect(qc.getQueryData<{ truncated: boolean }>(crmQueryKeys.openActivities(SPACE))?.truncated).toBe(true)
  })

  it('キャッシュが無いときは何もしない（取りに行かない）', () => {
    const qc = setup(undefined)
    syncActivitiesAfterOpportunityDelete(qc, SPACE, 'o1')
    expect(read(qc)).toBeUndefined()
    expect(qc.getQueryData(crmQueryKeys.openActivities(SPACE))).toBeUndefined()
  })
})
