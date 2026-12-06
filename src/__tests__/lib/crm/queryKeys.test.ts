import { describe, expect, it } from 'vitest'
import { crmImportInvalidateKeys, crmQueryKeys } from '@/lib/crm/queryKeys'

describe('crmImportInvalidateKeys（取り込み後に古くする一覧）', () => {
  const S = 'space-1'
  it('取引先 → 取引先の一覧', () => {
    expect(crmImportInvalidateKeys(S, 'Account')).toEqual([crmQueryKeys.accounts(S)])
  })
  it('責任者 → 責任者の一覧', () => {
    expect(crmImportInvalidateKeys(S, 'Contact')).toEqual([crmQueryKeys.contacts(S)])
  })
  it('商談 → 商談の一覧', () => {
    expect(crmImportInvalidateKeys(S, 'Opportunity')).toEqual([crmQueryKeys.opportunities(S)])
  })
  it('リード → 未変換と取引開始済みの両方（先頭のキー）', () => {
    expect(crmImportInvalidateKeys(S, 'Lead')).toEqual([crmQueryKeys.leadsAll(S)])
  })
  it('ToDo → 活動の全件と、未完了だけの一覧', () => {
    expect(crmImportInvalidateKeys(S, 'Task')).toEqual([crmQueryKeys.activities(S), crmQueryKeys.openActivities(S)])
  })
})
