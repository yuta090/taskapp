import { describe, expect, it } from 'vitest'
import { ACCOUNT_PROJECTS_KEY_VERSION, crmCustomFieldListKeys, crmImportInvalidateKeys, crmQueryKeys } from '@/lib/crm/queryKeys'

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
    // マイタスクの「営業の ToDo」の欄も古くする（取り込んだ ToDo の担当が自分なら欄に出る）
    expect(crmImportInvalidateKeys(S, 'Task')).toEqual([
      crmQueryKeys.activities(S),
      crmQueryKeys.openActivities(S),
      crmQueryKeys.myOpenTodosAll,
    ])
  })
})

describe('商談の責任者のキー', () => {
  it('商談ごとに別のキーで、space のキーの先頭にぶら下がる', () => {
    const all = crmQueryKeys.opportunityContactRolesAll('space-1')
    const a = crmQueryKeys.opportunityContactRoles('space-1', 'opp-a')
    const b = crmQueryKeys.opportunityContactRoles('space-1', 'opp-b')
    expect(a).not.toEqual(b)
    expect(a.slice(0, all.length)).toEqual([...all])
    expect(a[0]).toBe('crm')
  })
  it('全件の一覧のキー（商談など）と重ならない', () => {
    expect(crmQueryKeys.opportunityContactRoles('space-1', 'opp-a')[1]).not.toBe(crmQueryKeys.opportunities('space-1')[1])
  })
})

describe('カスタム項目のキー', () => {
  const S = 'space-1'
  it('定義の一覧は space ごとで、ほかの一覧のキーと重ならない', () => {
    const k = crmQueryKeys.customFieldDefs(S)
    expect(k[0]).toBe('crm')
    expect(k).toContain(S)
    expect(crmQueryKeys.customFieldDefs('space-2')).not.toEqual(k)
    for (const other of [crmQueryKeys.accounts(S), crmQueryKeys.taskStatuses(S), crmQueryKeys.leadsAll(S)]) {
      expect(other[1]).not.toBe(k[1])
    }
  })
  it('値を書いたとき書き換える一覧（種類ごと）', () => {
    expect(crmCustomFieldListKeys(S, 'Account')).toEqual([crmQueryKeys.accounts(S)])
    expect(crmCustomFieldListKeys(S, 'Contact')).toEqual([crmQueryKeys.contacts(S)])
    expect(crmCustomFieldListKeys(S, 'Opportunity')).toEqual([crmQueryKeys.opportunities(S)])
    expect(crmCustomFieldListKeys(S, 'Lead')).toEqual([crmQueryKeys.leads(S)])
    expect(crmCustomFieldListKeys(S, 'Task')).toEqual([crmQueryKeys.activities(S), crmQueryKeys.openActivities(S)])
  })
})

describe('選択肢（フェーズ・リード状況・ToDo の状況）のキー', () => {
  const S = 'space-1'
  it('古い順のまま IndexedDB に残ったキャッシュを使わないよう、版が v1 ではない', () => {
    expect(crmQueryKeys.opportunityStages(S)).not.toEqual(['crm', 'opportunity-stages', S, 'v1'])
    expect(crmQueryKeys.leadStatuses(S)).not.toEqual(['crm', 'lead-statuses', S, 'v1'])
    expect(crmQueryKeys.taskStatuses(S)).not.toEqual(['crm', 'task-statuses', S, 'v1'])
  })
  it('横断検索のキーの先頭（space まで）は、その space の横断検索すべてに当たり、種類別のサーバー検索には当たらない', () => {
    const prefix = crmQueryKeys.globalSearchAll(S)
    expect(crmQueryKeys.globalSearch(S, 'abc').slice(0, prefix.length)).toEqual([...prefix])
    expect(crmQueryKeys.search('leads', S, 'abc').slice(0, prefix.length)).not.toEqual([...prefix])
  })
  it('設定画面専用の選択肢のキーは、ほかの画面が読む選択肢のキーと、どちらの向きでも先頭が重ならない', () => {
    const pairs = [
      [crmQueryKeys.picklistSettings('stage', S), crmQueryKeys.opportunityStages(S)],
      [crmQueryKeys.picklistSettings('lead_status', S), crmQueryKeys.leadStatuses(S)],
      [crmQueryKeys.picklistSettings('task_status', S), crmQueryKeys.taskStatuses(S)],
    ] as const
    for (const [settings, shared] of pairs) {
      expect(settings.slice(0, shared.length)).not.toEqual([...shared])
      expect(shared.slice(0, settings.length)).not.toEqual([...settings])
    }
    expect(crmQueryKeys.picklistSettings('stage', S)).not.toEqual(crmQueryKeys.picklistSettings('lead_status', S))
  })
  it('サーバー検索のキーの先頭（種類・space まで）は、その種類の検索結果すべてに当たる', () => {
    const prefix = crmQueryKeys.searchOf('leads', S)
    expect(crmQueryKeys.search('leads', S, 'abc', 'converted').slice(0, prefix.length)).toEqual([...prefix])
    expect(crmQueryKeys.search('opportunities', S, 'abc').slice(0, prefix.length)).not.toEqual([...prefix])
  })
})

describe('未完了の ToDo の一覧のキー', () => {
  it('形を { rows, truncated } に変えたので、保存済みの古い配列（v1）とは別のキーになる', () => {
    expect(crmQueryKeys.openActivities('s1')).toEqual(['crm', 'activities-open', 's1', 'v2'])
  })
})

describe('取引先とプロジェクトの結びつきのキー', () => {
  it('取引先ごとに別のキーで、space のキーの先頭にぶら下がる', () => {
    const all = crmQueryKeys.accountProjectsAll('space-1')
    const a = crmQueryKeys.accountProjects('space-1', 'acc-a')
    const b = crmQueryKeys.accountProjects('space-1', 'acc-b')
    expect(a).not.toEqual(b)
    expect(a.slice(0, all.length)).toEqual([...all])
    expect(a[0]).toBe('crm')
  })
  it('LeftNav 用のキーは、取引先ごとのキーと重ならず、組織・プロジェクトごとに別。組織のキーの先頭にぶら下がる', () => {
    const org = crmQueryKeys.accountProjectsByOrg('org-1')
    const byProject = crmQueryKeys.accountProjectsByProject('org-1', 'proj-1')
    expect(org[1]).not.toBe(crmQueryKeys.accountProjectsAll('org-1')[1])
    expect(crmQueryKeys.accountProjectsByOrg('org-2')).not.toEqual(org)
    expect(crmQueryKeys.accountProjectsByProject('org-1', 'proj-2')).not.toEqual(byProject)
    expect(byProject.slice(0, org.length)).toEqual([...org])
    expect(byProject).toContain(ACCOUNT_PROJECTS_KEY_VERSION)
  })
})
