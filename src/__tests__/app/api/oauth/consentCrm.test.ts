import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * 同意の受け口（営業データ用）。
 *
 * ⚠ 守るのは:
 *   - 口の種類は hidden を信じず、resource・scope から出し直す
 *   - 選ばれた space は 1 件ずつ確かめ直し、1 件でも外れたら全体を断る（引換券は 1 行もできない）
 *   - 営業データは「見るだけ」「見る＋書く」。書くときは、選んだ space すべてで書く権限を確かめる。space が 0 件でも断る
 */

const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const S1 = '11111111-1111-4111-8111-111111111111'
const S2 = '22222222-2222-4222-8222-222222222222'
const S_OTHER = '99999999-9999-4999-8999-999999999999'
const codes: Record<string, unknown>[] = []
let currentUser: { id: string } | null = { id: 'user-1' }
/** 本人が読める space（組織は org-1 のもの） */
let readable = new Set<string>([S1, S2])
const verifyCalls: { orgId: string; ids: readonly string[]; level: string }[] = []

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: currentUser } }) } }),
}))

vi.mock('@/lib/mcp/oauth/store', () => ({
  getClient: async (id: string) =>
    id === 'cid-1' ? { clientId: 'cid-1', clientName: 'ChatGPT', redirectUris: [REDIRECT] } : null,
  createAuthorizationCode: async (c: Record<string, unknown>) => {
    codes.push(c)
    return 'issued-code'
  },
}))

vi.mock('@/lib/billing/mcpConnectionCapacity', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>
  return { ...actual, orgMcpConnectionCapacity: async () => ({ activeCount: 0, maxMcpConnections: null }) }
})

vi.mock('@/lib/mcp/oauth/consent', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>
  return {
    ...actual,
    canConnectOrg: async () => true,
    verifyCrmSpaces: async (_sb: unknown, orgId: string, ids: readonly string[], level: string) => {
      verifyCalls.push({ orgId, ids, level })
      return ids.every((id) => readable.has(id))
    },
  }
})

const { POST } = await import('@/app/api/oauth/consent/route')

function post(fields: Record<string, string>, spaces: string[] = []) {
  const form = new FormData()
  for (const [k, v] of Object.entries(fields)) form.set(k, v)
  for (const s of spaces) form.append('space_ids', s)
  return new NextRequest('https://agentpm.app/api/oauth/consent', { method: 'POST', body: form })
}

const BASE = {
  client_id: 'cid-1',
  redirect_uri: REDIRECT,
  state: 'st-1',
  code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  org_id: 'org-1',
  level: 'read',
  decision: 'approve',
}
const CRM = { ...BASE, resource: 'https://agentpm.app/api/mcp/crm' }

beforeEach(() => {
  codes.length = 0
  verifyCalls.length = 0
  currentUser = { id: 'user-1' }
  readable = new Set([S1, S2])
})

describe('/api/oauth/consent — 営業データ', () => {
  it('選んだ space つきで、crm の引換券を作る', async () => {
    const res = await POST(post(CRM, [S1]))
    expect(res.status).toBe(303)
    expect(codes).toHaveLength(1)
    expect(codes[0].resourceKind).toBe('crm')
    expect(codes[0].allowedSpaceIds).toEqual([S1])
    expect(codes[0].allowedActions).toEqual(['read'])
  })

  it('scope だけで crm を求めたときも crm になる', async () => {
    await POST(post({ ...BASE, scope: 'agentpm.crm agentpm.read' }, [S1]))
    expect(codes[0].resourceKind).toBe('crm')
  })

  it('同じ space を二重に送っても 1 件にまとめる', async () => {
    await POST(post(CRM, [S1, S1, S2]))
    expect(codes[0].allowedSpaceIds).toEqual([S1, S2])
  })

  it('選んだ space を 1 件ずつ、組織を添えて確かめ直す（読む権限）', async () => {
    await POST(post(CRM, [S1, S2]))
    expect(verifyCalls).toEqual([{ orgId: 'org-1', ids: [S1, S2], level: 'read' }])
  })

  it('チェックの無い space・他組織の space が 1 件でも混じれば、全体を断り、引換券を作らない', async () => {
    const res = await POST(post(CRM, [S1, S_OTHER]))
    expect(res.status).toBe(403)
    expect(res.headers.get('location')).toBeNull()
    expect(codes).toEqual([])
  })

  it('space が 1 つも選ばれていなければ断る', async () => {
    const res = await POST(post(CRM, []))
    expect(res.status).toBe(400)
    expect(codes).toEqual([])
  })

  it('uuid でない space の指定は断る', async () => {
    const res = await POST(post(CRM, ['x; drop table']))
    expect(res.status).toBe(400)
    expect(codes).toEqual([])
  })

  it('50 件を超える指定は断る', async () => {
    const many = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    const res = await POST(post(CRM, many))
    expect(res.status).toBe(400)
    expect(codes).toEqual([])
  })

  it('level=write なら、書く権限で確かめ直し、read と write の引換券を作る', async () => {
    const res = await POST(post({ ...CRM, level: 'write' }, [S1, S2]))
    expect(res.status).toBe(303)
    expect(verifyCalls).toEqual([{ orgId: 'org-1', ids: [S1, S2], level: 'write' }])
    expect(codes[0].resourceKind).toBe('crm')
    expect(codes[0].allowedActions).toEqual(['read', 'write'])
    expect(codes[0].allowedSpaceIds).toEqual([S1, S2])
  })

  it('level=write で 1 件でも書く権限が外れたら、全体を断り、引換券を作らない', async () => {
    const res = await POST(post({ ...CRM, level: 'write' }, [S1, S_OTHER]))
    expect(res.status).toBe(403)
    expect(res.headers.get('location')).toBeNull()
    expect(codes).toEqual([])
  })

  it('level が read でも write でもなければ断る', async () => {
    const res = await POST(post({ ...CRM, level: 'delete' }, [S1]))
    expect(res.status).toBe(400)
    expect(codes).toEqual([])
  })

  it('知らない resource は、戻り先へ飛ばさず 400 で止める', async () => {
    const res = await POST(post({ ...BASE, resource: 'https://evil.test/api/mcp/crm' }, [S1]))
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    expect(codes).toEqual([])
  })

  it('許可しないを押したら、space を確かめず引換券も作らない', async () => {
    const res = await POST(post({ ...CRM, decision: 'deny' }, [S1]))
    expect(res.status).toBe(303)
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('access_denied')
    expect(codes).toEqual([])
  })
})

describe('/api/oauth/consent — タスク用は今までどおり', () => {
  it('resource も scope も無ければ tasks。space は持たず、確かめもしない', async () => {
    await POST(post(BASE, [S1]))
    expect(codes[0].resourceKind).toBe('tasks')
    expect(codes[0].allowedSpaceIds).toBeNull()
    expect(verifyCalls).toEqual([])
  })

  it('resource がオリジンだけ（末尾スラッシュ有無）でも tasks', async () => {
    for (const resource of ['https://agentpm.app', 'https://agentpm.app/']) {
      codes.length = 0
      const res = await POST(post({ ...BASE, resource }, [S1]))
      expect(res.status).toBe(303)
      expect(codes[0].resourceKind).toBe('tasks')
    }
  })

  it('resource=/api/mcp なら、scope に agentpm.crm があっても tasks', async () => {
    await POST(post({ ...BASE, resource: 'https://agentpm.app/api/mcp', scope: 'agentpm.crm' }, [S1]))
    expect(codes[0].resourceKind).toBe('tasks')
    expect(codes[0].allowedSpaceIds).toBeNull()
  })
})
