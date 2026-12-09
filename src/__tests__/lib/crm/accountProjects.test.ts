import { describe, expect, it } from 'vitest'
import {
  UNKNOWN_PROJECT_NAME,
  accountPagePath,
  createProjectFailureMessage,
  linkFailureMessage,
  linkRejectedMessage,
  linkableProjects,
  projectNameOf,
} from '@/lib/crm/accountProjects'

const ORG = 'org-1'
const SALES = 'space-sales'

function space(over: { id: string } & Partial<{ name: string; orgId: string; role: 'admin' | 'editor' | 'viewer' | 'client' | 'vendor'; archivedAt: string | null }>) {
  return { name: over.id, orgId: ORG, role: 'editor' as const, archivedAt: null, ...over }
}

describe('projectNameOf（結んだプロジェクトの名前）', () => {
  it('手元の space の一覧から引く', () => {
    expect(projectNameOf([space({ id: 'p1', name: '開発 A' })], 'p1')).toBe('開発 A')
  })
  it('一覧に無い（見られない）ときは決まった名前にする', () => {
    expect(projectNameOf([space({ id: 'p1' })], 'p9')).toBe(UNKNOWN_PROJECT_NAME)
    expect(UNKNOWN_PROJECT_NAME).toBe('（見られないプロジェクト）')
  })
})

describe('linkableProjects（結べるプロジェクト）', () => {
  const spaces = [
    space({ id: SALES, name: '営業' }),
    space({ id: 'p1', name: 'A', role: 'admin' }),
    space({ id: 'p2', name: 'B', role: 'viewer' }),
    space({ id: 'p3', name: 'C', role: 'client' }),
    space({ id: 'p7', name: 'G', role: 'vendor' }),
    space({ id: 'p4', name: 'D', archivedAt: '2026-01-01T00:00:00Z' }),
    space({ id: 'p5', name: 'E', orgId: 'org-2' }),
    space({ id: 'p6', name: 'F' }),
  ]
  it('同じ組織で、自分が社内メンバーのアーカイブしていない space だけ。営業の space 自身と結び済みは除く', () => {
    const got = linkableProjects(spaces, { orgId: ORG, salesSpaceId: SALES, linkedSpaceIds: ['p6'] })
    expect(got.map((s) => s.id)).toEqual(['p1', 'p2'])
  })
  it('名前順に並べる', () => {
    const got = linkableProjects(
      [space({ id: 'x', name: 'ぬ' }), space({ id: 'y', name: 'あ' })],
      { orgId: ORG, salesSpaceId: SALES, linkedSpaceIds: [] }
    )
    expect(got.map((s) => s.id)).toEqual(['y', 'x'])
  })
})

describe('accountPagePath（営業の取引先の一覧で Inspector を開く URL）', () => {
  it('取引先の一覧の ?account= の形', () => {
    expect(accountPagePath('o', 's', 'a')).toBe('/o/project/s/crm/accounts?account=a')
  })
})

describe('createProjectFailureMessage（プロジェクトを作れなかったときの文）', () => {
  it('上限（402 project_limit_reached）は上限の案内', () => {
    expect(createProjectFailureMessage(402, 'project_limit_reached')).toContain('上限')
  })
  it('権限なし（403）は権限の案内。上限の文とは別', () => {
    const forbidden = createProjectFailureMessage(403, 'not_org_member')
    expect(forbidden).toContain('権限')
    expect(forbidden).not.toBe(createProjectFailureMessage(402, 'project_limit_reached'))
  })
  it('それ以外は作れなかったという一般の文', () => {
    expect(createProjectFailureMessage(500, undefined)).toBe('プロジェクトを作れませんでした')
    expect(createProjectFailureMessage(402, 'other')).toBe('プロジェクトを作れませんでした')
  })
})

describe('linkFailureMessage（作ったが結べなかったとき）', () => {
  it('作ったプロジェクトの名前と、結び直しの案内を出す', () => {
    const m = linkFailureMessage('開発 A')
    expect(m).toContain('開発 A')
    expect(m).toContain('結べませんでした。取引先のプロジェクトの節から結び直してください')
  })
})

describe('linkRejectedMessage（結び直しが DB に断られたとき）', () => {
  it('42501（原因を特定できない）は権限の確認を案内し、新規作成へは誘導しない', () => {
    const m = linkRejectedMessage('開発 A', '42501')
    expect(m).toBe('権限が足りず結べませんでした。納品プロジェクトのメンバーか、営業 space の編集権限、二要素認証を確認してください。')
    expect(m).not.toContain('新しく作れ')
  })
  it('23503（結ぶ先が無い）は、今の案内のまま', () => {
    const m = linkRejectedMessage('開発 A', '23503')
    expect(m).toContain('開発 A')
    expect(m).toContain('新しく作れます')
  })
})
