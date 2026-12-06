import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { createHash } from 'node:crypto'

/**
 * 引換券を合鍵に替える口（営業データ用）。
 *
 * ⚠ 守るのは:
 *   - 引換券の種別（crm）と space を、そのまま鍵の作成へ渡す
 *   - token 要求に resource があれば、引換券の種別と突き合わせる（違えば invalid_target）
 *   - 返す scope は agentpm.crm agentpm.read
 */

const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'
const S1 = '11111111-1111-4111-8111-111111111111'

let consumed: Record<string, unknown> | null = null
const createdKeys: Record<string, unknown>[] = []

vi.mock('@/lib/mcp/oauth/store', () => ({
  getClient: async (id: string) =>
    id === 'cid-1' ? { clientId: 'cid-1', clientName: 'ChatGPT', redirectUris: [REDIRECT] } : null,
  consumeAuthorizationCode: async () => consumed,
  createOAuthApiKey: async (p: Record<string, unknown>) => {
    createdKeys.push(p)
    return 'api-key-row-1'
  },
  issueTokens: async () => ({ accessToken: 'at-1', refreshToken: 'rt-1', expiresIn: 3600 }),
  rotateRefreshToken: async () => null,
}))

const { POST } = await import('@/app/api/oauth/token/route')

function post(params: Record<string, string>) {
  return new NextRequest('https://agentpm.app/api/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  })
}

const GRANT = {
  grant_type: 'authorization_code',
  client_id: 'cid-1',
  code: 'the-code',
  code_verifier: VERIFIER,
  redirect_uri: REDIRECT,
}

function code(kind: 'tasks' | 'crm') {
  return {
    id: 'code-1',
    clientId: 'cid-1',
    userId: 'user-1',
    orgId: 'org-1',
    redirectUri: REDIRECT,
    codeChallenge: CHALLENGE,
    allowedActions: ['read'],
    resourceKind: kind,
    allowedSpaceIds: kind === 'crm' ? [S1] : null,
  }
}

beforeEach(() => {
  createdKeys.length = 0
  consumed = code('crm')
})

describe('/api/oauth/token — 営業データ', () => {
  it('引換券の種別と space を、鍵の作成へそのまま渡す', async () => {
    const res = await POST(post(GRANT))
    expect(res.status).toBe(200)
    expect(createdKeys[0].resourceKind).toBe('crm')
    expect(createdKeys[0].allowedSpaceIds).toEqual([S1])
  })

  it('返す scope は agentpm.crm agentpm.read', async () => {
    const body = await (await POST(post(GRANT))).json()
    expect(body.scope).toBe('agentpm.crm agentpm.read')
  })

  it('resource が引換券と同じ crm なら通る', async () => {
    const res = await POST(post({ ...GRANT, resource: 'https://agentpm.app/api/mcp/crm' }))
    expect(res.status).toBe(200)
  })

  it('resource が引換券の種別と違えば invalid_target で断り、鍵を作らない', async () => {
    const res = await POST(post({ ...GRANT, resource: 'https://agentpm.app/api/mcp' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_target')
    expect(createdKeys).toEqual([])
  })

  it('知らない resource は invalid_target', async () => {
    const res = await POST(post({ ...GRANT, resource: 'https://evil.test/api/mcp/crm' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_target')
    expect(createdKeys).toEqual([])
  })
})

describe('/api/oauth/token — タスク用は今までどおり', () => {
  it('tasks の引換券に resource がオリジンだけ（末尾スラッシュ有無）で来ても通る', async () => {
    for (const resource of ['https://agentpm.app', 'https://agentpm.app/']) {
      createdKeys.length = 0
      consumed = code('tasks')
      const res = await POST(post({ ...GRANT, resource }))
      expect(res.status).toBe(200)
      expect(createdKeys[0].resourceKind).toBe('tasks')
    }
  })

  it('tasks の引換券は space を持たず、scope は同意した範囲', async () => {
    consumed = code('tasks')
    const body = await (await POST(post(GRANT))).json()
    expect(createdKeys[0].resourceKind).toBe('tasks')
    expect(createdKeys[0].allowedSpaceIds).toBeNull()
    expect(body.scope).toBe('agentpm.read')
  })

  it('tasks の引換券に resource=/api/mcp/crm で来たら断る', async () => {
    consumed = code('tasks')
    const res = await POST(post({ ...GRANT, resource: 'https://agentpm.app/api/mcp/crm' }))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_target')
  })
})
