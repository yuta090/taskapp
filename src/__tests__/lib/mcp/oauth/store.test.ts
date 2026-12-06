import { describe, it, expect, vi, beforeEach } from 'vitest'

/**
 * OAuth で作る鍵（api_keys の行）の中身。
 *
 * ⚠ 守るのは:
 *   - 営業データ（crm）の接続だけが印（crm_enabled）と space の範囲を持つ。タスク用は印なし・範囲なし
 *   - 範囲の無い営業データの鍵は作らない（範囲なし＝本人がチェックを持つ全 space になる）
 *   - 鍵の秘密は誰にも渡さない（key_hash は使い道のない乱数のハッシュ）
 */

const S1 = '11111111-1111-4111-8111-111111111111'
const inserted: Record<string, unknown>[] = []

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      insert: (row: Record<string, unknown>) => {
        inserted.push(row)
        return { select: () => ({ single: async () => ({ data: { id: 'key-1' }, error: null }) }) }
      },
    }),
  }),
}))

const { createOAuthApiKey } = await import('@/lib/mcp/oauth/store')

const BASE = { clientId: 'cid-1', clientName: 'ChatGPT', userId: 'user-1', orgId: 'org-1', allowedActions: ['read'] }

beforeEach(() => {
  inserted.length = 0
})

describe('createOAuthApiKey', () => {
  it('営業データ: 印を真にし、選んだ space を範囲に入れ、名前に（営業データ接続）を付ける', async () => {
    const id = await createOAuthApiKey({ ...BASE, resourceKind: 'crm', allowedSpaceIds: [S1] })
    expect(id).toBe('key-1')
    expect(inserted[0]).toMatchObject({
      crm_enabled: true,
      allowed_space_ids: [S1],
      issued_via: 'oauth',
      user_id: 'user-1',
      name: 'ChatGPT（営業データ接続）',
      allowed_actions: ['read'],
    })
  })

  it('タスク用: 印は偽・範囲なし', async () => {
    await createOAuthApiKey({ ...BASE, resourceKind: 'tasks' })
    expect(inserted[0]).toMatchObject({ crm_enabled: false, allowed_space_ids: null, name: 'ChatGPT（外部チャット接続）' })
  })

  it('resourceKind を省いたら tasks 扱い（今までの呼び方が変わらない）', async () => {
    await createOAuthApiKey(BASE)
    expect(inserted[0]).toMatchObject({ crm_enabled: false, allowed_space_ids: null })
  })

  it('タスク用に space が渡されても、範囲には入れない', async () => {
    await createOAuthApiKey({ ...BASE, resourceKind: 'tasks', allowedSpaceIds: [S1] })
    expect(inserted[0].allowed_space_ids).toBeNull()
  })

  it('営業データで space が無ければ、行を作らずに失敗する', async () => {
    await expect(createOAuthApiKey({ ...BASE, resourceKind: 'crm', allowedSpaceIds: [] })).rejects.toThrow()
    await expect(createOAuthApiKey({ ...BASE, resourceKind: 'crm', allowedSpaceIds: null })).rejects.toThrow()
    expect(inserted).toEqual([])
  })

  it('key_hash は使い道のない乱数のハッシュで、毎回変わる', async () => {
    await createOAuthApiKey(BASE)
    await createOAuthApiKey(BASE)
    expect(inserted[0].key_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(inserted[0].key_hash).not.toBe(inserted[1].key_hash)
    expect(inserted[0].key_prefix).toBe('oauth')
  })
})
