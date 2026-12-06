import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * crm_list_spaces — 鍵の範囲の space の id と名前を返す（読むだけ）。
 * 外の AI が space の ID を知る手段になる。space ごとに crm_authorize(read) が通るものだけを返す。
 */

const KEY = '00000000-0000-0000-0000-0000000000a1'
const USER = '00000000-0000-0000-0000-0000000000b1'
const S1 = '00000000-0000-0000-0000-000000000011'
const S2 = '00000000-0000-0000-0000-000000000012'
const S3 = '00000000-0000-0000-0000-000000000013'

type Ctx = {
  keyId: string
  userId: string | null
  orgId: string
  scope: string
  spaceId: string | null
  allowedSpaceIds: string[] | null
  allowedActions: string[]
  channel: string
}
let ctx: Ctx
let denied = new Set<string>()
let failWith: Error | null = null
const assertCalls: { spaceId: string; action: string }[] = []
const fromCalls: { table: string; filters: string[] }[] = []
let accessRows: { space_id: string }[] = []
let spaceRows: { id: string; name: string | null }[] = []
const logged: string[] = []

vi.mock('../config.js', () => ({ getAuthContext: () => ctx }))

vi.mock('../auth/authorize.js', () => ({
  logUsage: async (p: { toolName: string }) => {
    logged.push(p.toolName)
  },
}))

vi.mock('../auth/crmAccess.js', async () => {
  const { ToolUserError } = await import('../errors.js')
  return {
    assertCrmAccess: async (_ctx: unknown, spaceId: string, action: string) => {
      assertCalls.push({ spaceId, action })
      if (failWith) throw failWith
      if (denied.has(spaceId)) throw new ToolUserError('denied', 403)
    },
  }
})

vi.mock('../supabase/client.js', () => ({
  getSupabaseClient: () => ({
    from: (table: string) => {
      const rec = { table, filters: [] as string[] }
      fromCalls.push(rec)
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: (c: string, v: unknown) => (rec.filters.push(`eq:${c}=${v}`), chain),
        in: (c: string, v: unknown[]) => (rec.filters.push(`in:${c}=${v.join('|')}`), chain),
        limit: (n: number) => (rec.filters.push(`limit:${n}`), chain),
        then: (resolve: (v: unknown) => void) =>
          resolve({ data: table === 'crm_space_access' ? accessRows : spaceRows, error: null }),
      }
      return chain
    },
  }),
}))

const { crmListSpaces, crmListSpacesSchema, crmTools } = await import('./crm.js')

beforeEach(() => {
  ctx = { keyId: KEY, userId: USER, orgId: 'org-1', scope: 'user', spaceId: null, allowedSpaceIds: [S1, S2], allowedActions: ['read'], channel: 'mcp' }
  denied = new Set()
  failWith = null
  assertCalls.length = 0
  fromCalls.length = 0
  accessRows = []
  spaceRows = [
    { id: S1, name: '営業' },
    { id: S2, name: '別の営業' },
  ]
  logged.length = 0
})

describe('crm_list_spaces', () => {
  it('鍵の範囲（allowedSpaceIds）の space を、id と名前で返す', async () => {
    const r = await crmListSpaces({})
    expect(r.spaces).toEqual([
      { id: S1, name: '営業' },
      { id: S2, name: '別の営業' },
    ])
  })

  it('space ごとに crm_authorize(read) を通し、通ったものだけを返す', async () => {
    denied = new Set([S2])
    spaceRows = [{ id: S1, name: '営業' }]
    const r = await crmListSpaces({})
    expect(assertCalls).toEqual([
      { spaceId: S1, action: 'read' },
      { spaceId: S2, action: 'read' },
    ])
    expect(r.spaces).toEqual([{ id: S1, name: '営業' }])
  })

  it('全部断られたら空で返す（名前の表は読まない）', async () => {
    denied = new Set([S1, S2])
    const r = await crmListSpaces({})
    expect(r.spaces).toEqual([])
    expect(fromCalls).toEqual([])
  })

  it('範囲に入っていない space は、DB に聞かない（鍵の範囲が上限）', async () => {
    ctx.allowedSpaceIds = [S1]
    await crmListSpaces({})
    expect(assertCalls.map((c) => c.spaceId)).toEqual([S1])
  })

  it('名前は鍵の組織の space だけを読む', async () => {
    await crmListSpaces({})
    const spaces = fromCalls.find((c) => c.table === 'spaces')!
    expect(spaces.filters).toContain('eq:org_id=org-1')
    expect(spaces.filters).toContain(`in:id=${S1}|${S2}`)
  })

  it('space の鍵は、その space だけを候補にする', async () => {
    ctx = { ...ctx, scope: 'space', spaceId: S2, allowedSpaceIds: null }
    await crmListSpaces({})
    expect(assertCalls.map((c) => c.spaceId)).toEqual([S2])
  })

  it('範囲の指定が無い鍵（CLI）は、本人が CRM のチェックを持つ space を候補にする', async () => {
    ctx.allowedSpaceIds = null
    accessRows = [{ space_id: S1 }, { space_id: S3 }]
    spaceRows = [{ id: S1, name: '営業' }]
    denied = new Set([S3])
    const r = await crmListSpaces({})
    const access = fromCalls.find((c) => c.table === 'crm_space_access')!
    expect(access.filters).toContain(`eq:user_id=${USER}`)
    expect(access.filters).toContain('eq:org_id=org-1')
    expect(assertCalls.map((c) => c.spaceId)).toEqual([S1, S3])
    expect(r.spaces).toEqual([{ id: S1, name: '営業' }])
  })

  it('名前が空の space は「（名称未設定）」にする', async () => {
    spaceRows = [{ id: S1, name: null }]
    ctx.allowedSpaceIds = [S1]
    const r = await crmListSpaces({})
    expect(r.spaces).toEqual([{ id: S1, name: '（名称未設定）' }])
  })

  it('read を許していない鍵は、何も確かめず断る', async () => {
    ctx.allowedActions = ['write']
    await expect(crmListSpaces({})).rejects.toThrow()
    expect(assertCalls).toEqual([])
  })

  it('持ち主のいない鍵は断る', async () => {
    ctx.userId = null
    await expect(crmListSpaces({})).rejects.toThrow()
    expect(assertCalls).toEqual([])
  })

  it('権限の確認そのものが失敗したら、空にせずエラーで返す', async () => {
    failWith = new Error('権限を確認できませんでした')
    await expect(crmListSpaces({})).rejects.toThrow('権限を確認できませんでした')
  })

  it('利用記録を残す', async () => {
    await crmListSpaces({})
    expect(logged).toEqual(['crm_list_spaces'])
  })

  it('入力は取らない', () => {
    expect(Object.keys(crmListSpacesSchema.shape)).toEqual([])
  })

  it('crmTools に載っている', () => {
    expect(crmTools.map((t) => t.name)).toEqual(['crm_describe', 'crm_query', 'crm_list_spaces'])
  })
})
