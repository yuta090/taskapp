import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * /api/mcp（タスク用）の入口の守り。営業データ用に同意した OAuth の鍵は通さない。
 * OAuth の接続 1 本は口 1 つだけ。画面で発行した鍵は、印があっても今までどおり両用。
 */

const dispatched: string[] = []

type KeyShape = { keyId: string; crmEnabled?: boolean; issuedVia?: string }
const KEYS: Record<string, KeyShape> = {
  'crm-oauth-key-0123456789': { keyId: 'k-crm', crmEnabled: true, issuedVia: 'oauth' },
  'tasks-oauth-key-0123456789': { keyId: 'k-tasks', crmEnabled: false, issuedVia: 'oauth' },
  'ui-dual-key-0123456789': { keyId: 'k-ui', crmEnabled: true, issuedVia: 'ui' },
  'plain-key-0123456789': { keyId: 'k-plain' },
}

vi.mock('agentpm-core/dist/dispatch.js', () => ({
  dispatchToolWithContext: async (ctx: { keyId: string }, tool: string) => {
    dispatched.push(`${ctx.keyId}:${tool}`)
    return { ok: true }
  },
  ToolNotFoundError: class extends Error {},
}))

vi.mock('@/lib/mcp/resolveApiKey', () => ({
  resolveApiKey: async (apiKey: string) => {
    const k = KEYS[apiKey]
    if (!k) throw new Error('APIキーが無効か期限切れです')
    return { userId: 'user-1', orgId: 'org-1', scope: 'user', allowedSpaceIds: null, allowedActions: ['read', 'write'], ...k }
  },
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ insert: () => ({ then: (r: (v: { error: null }) => void) => r({ error: null }) }) }),
  }),
}))

const { POST } = await import('@/app/api/mcp/route')

function rpc(body: unknown, apiKey: string) {
  return new NextRequest('https://agentpm.app/api/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  })
}

const CALL = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'task_list', arguments: {} } }

beforeEach(() => {
  dispatched.length = 0
})

describe('/api/mcp — 営業データ用の OAuth の鍵', () => {
  it('営業データ用の OAuth の鍵は 401 で、何も実行しない', async () => {
    const res = await POST(rpc(CALL, 'crm-oauth-key-0123456789'))
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toMatch(/Bearer/i)
    expect(dispatched).toEqual([])
  })

  it('タスク用の OAuth の鍵は通る', async () => {
    const res = await POST(rpc(CALL, 'tasks-oauth-key-0123456789'))
    expect(res.status).toBe(200)
    expect(dispatched).toEqual(['k-tasks:task_list'])
  })

  it('画面で発行した鍵は、印があっても今までどおり通る（両用）', async () => {
    const res = await POST(rpc(CALL, 'ui-dual-key-0123456789'))
    expect(res.status).toBe(200)
    expect(dispatched).toEqual(['k-ui:task_list'])
  })

  it('印の情報が無い鍵（古い DB・手で作った鍵）も今までどおり通る', async () => {
    const res = await POST(rpc(CALL, 'plain-key-0123456789'))
    expect(res.status).toBe(200)
  })
})
