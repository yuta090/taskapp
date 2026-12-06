import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * /api/mcp/crm — 営業データ用のリモートMCPの受け口。
 *
 * ⚠ 守るのは:
 *   - 通るのは、営業データ用に同意した OAuth の鍵だけ（印が真・出どころが oauth）。
 *     タスク用の OAuth の鍵・画面で発行した鍵・古い DB（印の列なし）は 401
 *   - 出す道具は crm_describe・crm_query・crm_list_spaces（read）と crm_upsert・crm_convert_lead（write）だけ。
 *     crm_delete とタスクの道具は、実装があっても実行しない
 *   - 401 には営業データ用の resource_metadata と scope を付ける
 */

const dispatched: { tool: string; keyId: string }[] = []

type KeyShape = { keyId: string; crmEnabled?: boolean; issuedVia?: string; allowedActions: string[] }
const KEYS: Record<string, KeyShape> = {
  'crm-oauth-key-0123456789': { keyId: 'k-crm', crmEnabled: true, issuedVia: 'oauth', allowedActions: ['read'] },
  'crm-write-key-0123456789': { keyId: 'k-write', crmEnabled: true, issuedVia: 'oauth', allowedActions: ['read', 'write'] },
  'crm-noread-key-0123456789': { keyId: 'k-noread', crmEnabled: true, issuedVia: 'oauth', allowedActions: [] },
  'tasks-oauth-key-0123456789': { keyId: 'k-tasks', crmEnabled: false, issuedVia: 'oauth', allowedActions: ['read', 'write'] },
  'ui-dual-key-0123456789': { keyId: 'k-ui', crmEnabled: true, issuedVia: 'ui', allowedActions: ['read'] },
  'old-db-key-0123456789': { keyId: 'k-old', allowedActions: ['read'] },
}

vi.mock('agentpm-core/dist/dispatch.js', () => ({
  dispatchToolWithContext: async (
    ctx: { keyId: string },
    tool: string,
    _params: Record<string, unknown>,
    onAuthenticated?: (i: unknown) => void,
  ) => {
    dispatched.push({ tool, keyId: ctx.keyId })
    onAuthenticated?.({ keyId: ctx.keyId, orgId: 'org-1', userId: 'user-1', spaceId: null })
    return { ok: true }
  },
  ToolNotFoundError: class extends Error {},
}))

vi.mock('@/lib/mcp/resolveApiKey', () => ({
  resolveApiKey: async (apiKey: string) => {
    const k = KEYS[apiKey]
    if (!k) throw new Error('APIキーが無効か期限切れです')
    return { userId: 'user-1', orgId: 'org-1', scope: 'user', allowedSpaceIds: ['s-1'], ...k }
  },
}))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ insert: () => ({ then: (r: (v: { error: null }) => void) => r({ error: null }) }) }),
  }),
}))

const { POST, GET, DELETE } = await import('@/app/api/mcp/crm/route')

function rpc(body: unknown, apiKey?: string) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  return new NextRequest('https://agentpm.app/api/mcp/crm', { method: 'POST', headers, body: JSON.stringify(body) })
}

const CRM_KEY = 'crm-oauth-key-0123456789'
const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1.0.0' } },
}
const LIST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }
const call = (name: string) => ({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: {} } })

async function readRpc(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text()
  if (text.startsWith('event:') || text.includes('\ndata: ')) {
    const line = text.split('\n').find((l) => l.startsWith('data: '))
    return JSON.parse(line!.slice(6))
  }
  return JSON.parse(text)
}

beforeEach(() => {
  dispatched.length = 0
})

describe('/api/mcp/crm — 認証', () => {
  it('Authorization が無ければ 401', async () => {
    const res = await POST(rpc(INIT))
    expect(res.status).toBe(401)
    expect(dispatched).toEqual([])
  })

  it('401 には営業データ用の resource_metadata と scope を付ける', async () => {
    const res = await POST(rpc(INIT))
    const header = res.headers.get('WWW-Authenticate') ?? ''
    expect(header).toContain('resource_metadata="https://agentpm.app/.well-known/oauth-protected-resource/api/mcp/crm"')
    expect(header).toContain('scope="agentpm.crm"')
  })

  it('タスク用の OAuth の鍵（印が偽）は 401 で、何も実行しない', async () => {
    const res = await POST(rpc(call('crm_query'), 'tasks-oauth-key-0123456789'))
    expect(res.status).toBe(401)
    const body = await readRpc(res)
    expect((body.error as { message: string }).message).toContain('営業データ用ではありません')
    expect(dispatched).toEqual([])
  })

  it('画面で発行した鍵は、印があってもこの口には通さない', async () => {
    const res = await POST(rpc(INIT, 'ui-dual-key-0123456789'))
    expect(res.status).toBe(401)
    const body = await readRpc(res)
    expect((body.error as { message: string }).message).toContain('この口は外部チャットの OAuth 接続専用です')
  })

  it('印の列が読めなかった（古い DB）鍵は、迷ったら閉じる', async () => {
    const res = await POST(rpc(INIT, 'old-db-key-0123456789'))
    expect(res.status).toBe(401)
  })

  it('無効な鍵は 401', async () => {
    const res = await POST(rpc(INIT, 'bad-key-0123456789'))
    expect(res.status).toBe(401)
    expect(dispatched).toEqual([])
  })

  it('営業データ用の OAuth の鍵なら通る', async () => {
    const res = await POST(rpc(INIT, CRM_KEY))
    expect(res.status).toBe(200)
  })
})

describe('/api/mcp/crm — 道具の絞り込み', () => {
  it('見るだけの接続の tools/list は、読む 3 つだけを返す（書く道具は出さない）', async () => {
    const res = await POST(rpc(LIST, CRM_KEY))
    const body = await readRpc(res)
    const names = ((body.result as { tools: { name: string }[] }).tools).map((t) => t.name).sort()
    expect(names).toEqual(['crm_describe', 'crm_list_spaces', 'crm_query'])
  })

  it('書く接続の tools/list は、読む 3 つ＋書く 2 つ。crm_delete は出さない', async () => {
    const res = await POST(rpc(LIST, 'crm-write-key-0123456789'))
    const body = await readRpc(res)
    const names = ((body.result as { tools: { name: string }[] }).tools).map((t) => t.name).sort()
    expect(names).toEqual(['crm_convert_lead', 'crm_describe', 'crm_list_spaces', 'crm_query', 'crm_upsert'])
    expect(names).not.toContain('crm_delete')
  })

  it('書く接続は crm_upsert・crm_convert_lead を実行できる', async () => {
    await POST(rpc(call('crm_upsert'), 'crm-write-key-0123456789'))
    await POST(rpc(call('crm_convert_lead'), 'crm-write-key-0123456789'))
    expect(dispatched).toEqual([
      { tool: 'crm_upsert', keyId: 'k-write' },
      { tool: 'crm_convert_lead', keyId: 'k-write' },
    ])
  })

  it('見るだけの接続は crm_upsert・crm_convert_lead を実行できない', async () => {
    for (const name of ['crm_upsert', 'crm_convert_lead']) {
      const body = await readRpc(await POST(rpc(call(name), CRM_KEY)))
      expect((body.result as { isError?: boolean }).isError).toBe(true)
    }
    expect(dispatched).toEqual([])
  })

  it('許可リストの道具は実行される', async () => {
    await POST(rpc(call('crm_query'), CRM_KEY))
    expect(dispatched).toEqual([{ tool: 'crm_query', keyId: 'k-crm' }])
  })

  it('タスクの道具は、実装があっても実行しない', async () => {
    const res = await POST(rpc(call('task_list'), CRM_KEY))
    const body = await readRpc(res)
    expect(dispatched).toEqual([])
    expect((body.result as { isError?: boolean }).isError).toBe(true)
  })

  it('消す道具・タスクの書く道具は、書く接続でも実行しない', async () => {
    for (const name of ['task_create', 'task_delete', 'crm_write', 'crm_delete']) {
      await POST(rpc(call(name), 'crm-write-key-0123456789'))
    }
    expect(dispatched).toEqual([])
  })

  it('read も write も持たない接続には、何も出さず何も実行しない', async () => {
    const list = await readRpc(await POST(rpc(LIST, 'crm-noread-key-0123456789')))
    expect((list.result as { tools: unknown[] }).tools).toEqual([])
    await POST(rpc(call('crm_query'), 'crm-noread-key-0123456789'))
    expect(dispatched).toEqual([])
  })
})

describe('/api/mcp/crm — 受け付けない形', () => {
  it('GET と DELETE は 405', async () => {
    expect((await GET()).status).toBe(405)
    expect((await DELETE()).status).toBe(405)
  })
})
