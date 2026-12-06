import { describe, it, expect } from 'vitest'
import { NextRequest } from 'next/server'
import { GET as crmResource } from '@/app/.well-known/oauth-protected-resource/api/mcp/crm/route'
import { GET as tasksResource } from '@/app/.well-known/oauth-protected-resource/route'
import { GET as authServer } from '@/app/.well-known/oauth-authorization-server/route'

/**
 * 営業データ用の案内。agentpm.crm は、許可を出す側の scopes_supported には載せない
 * （営業データ用かどうかは resource が主で、scope は補助。Fable 裁定 PR10）。
 */

const req = (path: string) => new NextRequest(`https://agentpm.app${path}`)

describe('/.well-known/oauth-protected-resource/api/mcp/crm', () => {
  it('resource は /api/mcp/crm、scope は agentpm.crm', async () => {
    const body = await (await crmResource(req('/.well-known/oauth-protected-resource/api/mcp/crm'))).json()
    expect(body.resource).toBe('https://agentpm.app/api/mcp/crm')
    expect(body.scopes_supported).toEqual(['agentpm.crm'])
    expect(body.authorization_servers).toEqual(['https://agentpm.app'])
  })
})

describe('タスク用の案内と、許可を出す側の案内は営業データを載せない', () => {
  it('oauth-authorization-server の scopes_supported に agentpm.crm が無い', async () => {
    const body = await (await authServer(req('/.well-known/oauth-authorization-server'))).json()
    expect(body.scopes_supported).not.toContain('agentpm.crm')
  })

  it('タスク用の oauth-protected-resource は /api/mcp のまま・agentpm.crm を載せない', async () => {
    const body = await (await tasksResource(req('/.well-known/oauth-protected-resource'))).json()
    expect(body.resource).toBe('https://agentpm.app/api/mcp')
    expect(JSON.stringify(body.scopes_supported ?? [])).not.toContain('agentpm.crm')
  })
})
