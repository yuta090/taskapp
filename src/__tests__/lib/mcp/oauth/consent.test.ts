import { describe, it, expect } from 'vitest'
import {
  resolveResourceKind,
  scopeForGrant,
  verifyCrmSpaces,
  listCrmSpaceOptions,
  MAX_CRM_CONSENT_SPACES,
} from '@/lib/mcp/oauth/consent'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * 接続の口（タスク / 営業データ）の判定と、営業データの space の確かめ直し。
 *
 * ⚠ 守るのは:
 *   - 口の判定はこの 1 つの関数だけ。resource が主、scope は補助（Fable 裁定 PR10）
 *   - resource=/api/mcp なら、scope に agentpm.crm があってもタスク用
 *   - 選ばれた space は 1 件ずつ確かめ、1 件でも外れたら全体を断る
 */

const ORIGIN = 'https://agentpm.app'
const S1 = '11111111-1111-4111-8111-111111111111'
const S2 = '22222222-2222-4222-8222-222222222222'
const S3 = '33333333-3333-4333-8333-333333333333'

describe('resolveResourceKind', () => {
  it('resource が /api/mcp/crm なら crm', () => {
    expect(resolveResourceKind({ resource: `${ORIGIN}/api/mcp/crm`, origin: ORIGIN })).toEqual({ ok: true, kind: 'crm' })
  })

  it('resource が /api/mcp なら tasks（scope に agentpm.crm があっても）', () => {
    expect(resolveResourceKind({ resource: `${ORIGIN}/api/mcp`, scope: 'agentpm.crm agentpm.read', origin: ORIGIN })).toEqual({
      ok: true,
      kind: 'tasks',
    })
  })

  it('resource が無く scope に agentpm.crm があれば crm', () => {
    expect(resolveResourceKind({ scope: 'agentpm.crm agentpm.read', origin: ORIGIN })).toEqual({ ok: true, kind: 'crm' })
  })

  it('resource も scope も無ければ tasks', () => {
    expect(resolveResourceKind({ origin: ORIGIN })).toEqual({ ok: true, kind: 'tasks' })
    expect(resolveResourceKind({ resource: '', scope: '', origin: ORIGIN })).toEqual({ ok: true, kind: 'tasks' })
  })

  it('scope が agentpm.read だけなら tasks', () => {
    expect(resolveResourceKind({ scope: 'agentpm.read agentpm.write', origin: ORIGIN })).toEqual({ ok: true, kind: 'tasks' })
  })

  it('末尾のスラッシュは同じものとして扱う', () => {
    expect(resolveResourceKind({ resource: `${ORIGIN}/api/mcp/crm/`, origin: ORIGIN })).toEqual({ ok: true, kind: 'crm' })
  })

  it.each([
    ['別のオリジン', 'https://evil.test/api/mcp/crm'],
    ['別のパス', `${ORIGIN}/api/other`],
    ['crm の下の別パス', `${ORIGIN}/api/mcp/crm/extra`],
    ['クエリつき', `${ORIGIN}/api/mcp/crm?x=1`],
    ['断片つき', `${ORIGIN}/api/mcp#frag`],
    ['URL でない文字', 'not a url'],
  ])('知らない resource は invalid_target（%s）', (_name, resource) => {
    expect(resolveResourceKind({ resource, origin: ORIGIN })).toEqual({ ok: false, error: 'invalid_target' })
  })

  it('知らない resource は、scope に agentpm.crm があっても invalid_target', () => {
    expect(resolveResourceKind({ resource: 'https://evil.test/x', scope: 'agentpm.crm', origin: ORIGIN })).toEqual({
      ok: false,
      error: 'invalid_target',
    })
  })
})

describe('scopeForGrant', () => {
  it('crm は agentpm.crm agentpm.read の形（書く範囲があっても read 固定）', () => {
    expect(scopeForGrant('crm', ['read'])).toBe('agentpm.crm agentpm.read')
    expect(scopeForGrant('crm', ['read', 'write'])).toBe('agentpm.crm agentpm.read')
  })

  it('tasks は今までどおり、同意した範囲を並べる', () => {
    expect(scopeForGrant('tasks', ['read'])).toBe('agentpm.read')
    expect(scopeForGrant('tasks', ['read', 'write'])).toBe('agentpm.read agentpm.write')
  })
})

/** rpc だけを持つ最小のクライアント。許可する space を渡す */
function fakeSupabase(allowed: Set<string>, calls: { fn: string; args: Record<string, unknown> }[] = []) {
  return {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args })
      return { data: allowed.has(args.p_space as string), error: null }
    },
  } as unknown as SupabaseClient
}

describe('verifyCrmSpaces', () => {
  it('全部読めるなら true', async () => {
    expect(await verifyCrmSpaces(fakeSupabase(new Set([S1, S2])), 'org-1', [S1, S2], 'read')).toBe(true)
  })

  it('1 件でも外れたら false（全体を断る）', async () => {
    expect(await verifyCrmSpaces(fakeSupabase(new Set([S1])), 'org-1', [S1, S2], 'read')).toBe(false)
  })

  it('1 件ずつ、組織を添えて確かめる（読む口）', async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = []
    await verifyCrmSpaces(fakeSupabase(new Set([S1, S2]), calls), 'org-1', [S1, S2], 'read')
    expect(calls).toHaveLength(2)
    expect(calls.every((c) => c.fn === 'app_can_read_crm' && c.args.p_org === 'org-1')).toBe(true)
  })

  it('書くなら app_can_write_crm で確かめる', async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = []
    await verifyCrmSpaces(fakeSupabase(new Set([S1]), calls), 'org-1', [S1], 'write')
    expect(calls[0].fn).toBe('app_can_write_crm')
  })

  it('0 件・上限超え・uuid でない値は DB を呼ばずに false', async () => {
    const calls: { fn: string; args: Record<string, unknown> }[] = []
    const sb = fakeSupabase(new Set([S1]), calls)
    expect(await verifyCrmSpaces(sb, 'org-1', [], 'read')).toBe(false)
    expect(await verifyCrmSpaces(sb, 'org-1', ['not-a-uuid'], 'read')).toBe(false)
    const many = Array.from({ length: MAX_CRM_CONSENT_SPACES + 1 }, (_, i) =>
      `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    )
    expect(await verifyCrmSpaces(sb, 'org-1', many, 'read')).toBe(false)
    expect(calls).toEqual([])
  })

  it('rpc がエラーなら false', async () => {
    const sb = { rpc: async () => ({ data: null, error: { message: 'boom' } }) } as unknown as SupabaseClient
    expect(await verifyCrmSpaces(sb, 'org-1', [S1], 'read')).toBe(false)
  })
})

describe('listCrmSpaceOptions', () => {
  function listSupabase(access: { space_id: string; org_id: string }[], readable: Set<string>) {
    const chain = (rows: unknown[]) => {
      const c: Record<string, unknown> = {
        select: () => c,
        eq: () => c,
        in: () => c,
        then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: rows, error: null }),
      }
      return c
    }
    return {
      from: (table: string) =>
        table === 'crm_space_access'
          ? chain(access)
          : chain([
              { id: S1, name: '案件A' },
              { id: S2, name: null },
            ]),
      rpc: async (_fn: string, args: Record<string, unknown>) => ({ data: readable.has(args.p_space as string), error: null }),
    } as unknown as SupabaseClient
  }

  it('本人が今読める space だけを、名前つきで返す', async () => {
    const sb = listSupabase(
      [
        { space_id: S1, org_id: 'org-1' },
        { space_id: S2, org_id: 'org-1' },
        { space_id: S3, org_id: 'org-1' },
      ],
      new Set([S1, S2]),
    )
    const res = await listCrmSpaceOptions(sb, 'user-1', ['org-1'])
    expect(res.map((r) => r.spaceId)).toEqual([S1, S2])
    expect(res[0].spaceName).toBe('案件A')
    expect(res[1].spaceName).toBe('（名称未設定）')
  })

  it('組織が無ければ何も読まない', async () => {
    expect(await listCrmSpaceOptions(listSupabase([], new Set()), 'user-1', [])).toEqual([])
  })
})
