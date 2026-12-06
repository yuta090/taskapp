import { describe, it, expect } from 'vitest'
import {
  resolveResourceKind,
  scopeForGrant,
  verifyCrmSpaces,
  listCrmSpaceOptions,
  requestOrigin,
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

  it('origin そのもの（末尾スラッシュ有無）は tasks（/api/mcp と同じ口）', () => {
    expect(resolveResourceKind({ resource: ORIGIN, origin: ORIGIN })).toEqual({ ok: true, kind: 'tasks' })
    expect(resolveResourceKind({ resource: `${ORIGIN}/`, origin: ORIGIN })).toEqual({ ok: true, kind: 'tasks' })
    expect(resolveResourceKind({ resource: `${ORIGIN}/`, scope: 'agentpm.crm', origin: ORIGIN })).toEqual({
      ok: true,
      kind: 'tasks',
    })
  })

  it('/api/mcp/crm は crm のまま、/api/mcp は tasks のまま', () => {
    expect(resolveResourceKind({ resource: `${ORIGIN}/api/mcp/crm`, origin: ORIGIN })).toEqual({ ok: true, kind: 'crm' })
    expect(resolveResourceKind({ resource: `${ORIGIN}/api/mcp`, origin: ORIGIN })).toEqual({ ok: true, kind: 'tasks' })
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
  it('crm は agentpm.crm agentpm.read（見るだけ）。書くときは agentpm.write を足す', () => {
    expect(scopeForGrant('crm', ['read'])).toBe('agentpm.crm agentpm.read')
    expect(scopeForGrant('crm', ['read', 'write'])).toBe('agentpm.crm agentpm.read agentpm.write')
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
  /** rpc が 1 回だけ呼ばれることと、返した行を確かめるための最小のクライアント */
  function listSupabase(rows: { space_id: string; org_id: string; name: string | null }[], error: unknown = null) {
    const calls: { fn: string; args: unknown }[] = []
    const sb = {
      rpc: async (fn: string, args?: unknown) => {
        calls.push({ fn, args })
        return { data: error ? null : rows, error }
      },
      from: () => {
        throw new Error('表を直接読んではいけない（N+1 の元）')
      },
    } as unknown as SupabaseClient
    return { sb, calls }
  }

  it('rpc 1 回で、本人が読める space を名前つきで返す', async () => {
    const { sb, calls } = listSupabase([
      { space_id: S1, org_id: 'org-1', name: '案件A' },
      { space_id: S2, org_id: 'org-1', name: null },
    ])
    const res = await listCrmSpaceOptions(sb)
    expect(calls).toEqual([{ fn: 'app_list_readable_crm_spaces', args: undefined }])
    expect(res).toEqual([
      { orgId: 'org-1', spaceId: S1, spaceName: '案件A' },
      { orgId: 'org-1', spaceId: S2, spaceName: '（名称未設定）' },
    ])
  })

  it('エラーや空は、空で返す', async () => {
    expect(await listCrmSpaceOptions(listSupabase([], { message: 'boom' }).sb)).toEqual([])
    expect(await listCrmSpaceOptions(listSupabase([]).sb)).toEqual([])
  })

  it('上限（MAX_CRM_CONSENT_SPACES）を超えては返さない', async () => {
    const rows = Array.from({ length: MAX_CRM_CONSENT_SPACES + 5 }, (_, i) => ({
      space_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      org_id: 'org-1',
      name: `s${i}`,
    }))
    expect(await listCrmSpaceOptions(listSupabase(rows).sb)).toHaveLength(MAX_CRM_CONSENT_SPACES)
  })
})

describe('requestOrigin — 同意画面・同意の受け口・引換券の交換で共通のオリジンの出し方', () => {
  const h = (o: Record<string, string>) => ({ get: (k: string) => o[k.toLowerCase()] ?? null })

  it('x-forwarded-host / x-forwarded-proto を優先する', () => {
    expect(requestOrigin(h({ 'x-forwarded-host': 'agentpm.app', 'x-forwarded-proto': 'https', host: 'internal:3000' }))).toBe(
      'https://agentpm.app',
    )
  })

  it('転送ヘッダーが無ければ host。localhost・127.* は http、それ以外は https', () => {
    expect(requestOrigin(h({ host: 'localhost:4000' }))).toBe('http://localhost:4000')
    expect(requestOrigin(h({ host: '127.0.0.1:4000' }))).toBe('http://127.0.0.1:4000')
    expect(requestOrigin(h({ host: 'agentpm.app' }))).toBe('https://agentpm.app')
  })

  it('値がカンマ区切りで複数あれば、先頭を使う', () => {
    expect(requestOrigin(h({ 'x-forwarded-host': 'agentpm.app, proxy.local', 'x-forwarded-proto': 'https, http' }))).toBe(
      'https://agentpm.app',
    )
  })

  it('host が取れなければ fallback を返す', () => {
    expect(requestOrigin(h({}), 'https://fallback.test')).toBe('https://fallback.test')
    expect(requestOrigin(h({}))).toBe('')
  })
})
