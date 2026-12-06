import { describe, it, expect, vi } from 'vitest'

/**
 * resolveAuthContextFromOAuthToken が返す「営業データの印」と「鍵の出どころ」。
 * 口（/api/mcp と /api/mcp/crm）が、口と鍵の種類の組み合わせを断るために読む。
 * 古い DB（列を足す前）や、画面で発行した鍵（rpc_validate_api_key）では入らない＝印なし扱い。
 */

const BASE = {
  key_id: 'kid-1',
  user_id: 'user-1',
  org_id: 'org-1',
  scope: 'user',
  allowed_space_ids: ['space-1'],
  allowed_actions: ['read'],
  space_id: null,
}

let row: Record<string, unknown> = BASE

vi.mock('./supabase/client.js', () => ({
  getSupabaseClient: () => ({
    rpc: async () => ({ data: [row], error: null }),
  }),
}))

describe('resolveAuthContextFromOAuthToken — 印と出どころ', () => {
  it('印が真の OAuth の鍵は crmEnabled=true・issuedVia=oauth で返る', async () => {
    row = { ...BASE, crm_enabled: true, issued_via: 'oauth' }
    const { resolveAuthContextFromOAuthToken } = await import('./config.js')
    const ctx = await resolveAuthContextFromOAuthToken('h')
    expect(ctx.crmEnabled).toBe(true)
    expect(ctx.issuedVia).toBe('oauth')
    expect(ctx.allowedSpaceIds).toEqual(['space-1'])
  })

  it('タスク用の OAuth の鍵は crmEnabled=false', async () => {
    row = { ...BASE, crm_enabled: false, issued_via: 'oauth' }
    const { resolveAuthContextFromOAuthToken } = await import('./config.js')
    const ctx = await resolveAuthContextFromOAuthToken('h')
    expect(ctx.crmEnabled).toBe(false)
    expect(ctx.issuedVia).toBe('oauth')
  })

  it('列が無い（古い DB）なら、印も出どころも入れない', async () => {
    row = BASE
    const { resolveAuthContextFromOAuthToken } = await import('./config.js')
    const ctx = await resolveAuthContextFromOAuthToken('h')
    expect('crmEnabled' in ctx).toBe(false)
    expect('issuedVia' in ctx).toBe(false)
  })

  it('画面で発行した鍵（resolveAuthContext）には入らない', async () => {
    row = { ...BASE, crm_enabled: true, issued_via: 'manual' }
    const { resolveAuthContext } = await import('./config.js')
    const ctx = await resolveAuthContext('some-api-key')
    expect('crmEnabled' in ctx).toBe(false)
    expect('issuedVia' in ctx).toBe(false)
  })
})
