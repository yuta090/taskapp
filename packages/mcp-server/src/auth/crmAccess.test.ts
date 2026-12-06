import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * assertCrmAccess — CRM の道具が、第1層（checkAuth）のあとに必ず通す第2層（DB の crm_authorize）。
 */

const SPACE = '00000000-0000-0000-0000-000000000010'
const KEY = '00000000-0000-0000-0000-0000000000a1'
const USER = '00000000-0000-0000-0000-0000000000b1'

const rpc = vi.fn()
vi.mock('../supabase/client.js', () => ({ getSupabaseClient: () => ({ rpc }) }))

const { assertCrmAccess, crmDenyMessage } = await import('./crmAccess.js')

const ctx = (userId: string | null) => ({
  keyId: KEY,
  userId,
  orgId: 'o',
  scope: 'user' as const,
  spaceId: null,
  allowedSpaceIds: null,
  allowedActions: ['read' as const],
  channel: 'cli' as const,
})

beforeEach(() => {
  rpc.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('assertCrmAccess', () => {
  it('許可されたら何も返さず、DB の crm_authorize を鍵・持ち主・space・操作つきで呼ぶ', async () => {
    rpc.mockResolvedValue({ data: { allowed: true, reason: 'ok', can_write: false }, error: null })
    await expect(assertCrmAccess(ctx(USER), SPACE, 'read')).resolves.toBeUndefined()
    expect(rpc).toHaveBeenCalledWith('crm_authorize', {
      p_key_id: KEY,
      p_user_id: USER,
      p_space_id: SPACE,
      p_action: 'read',
    })
  })

  it('userId が null の鍵は、DB を呼ばずに「鍵を作り直してください」で断る', async () => {
    const err = await assertCrmAccess(ctx(null), SPACE, 'read').catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'ToolUserError', status: 403 })
    expect((err as Error).message).toContain('鍵を作り直してください')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('userId が空文字の鍵も同じ', async () => {
    const err = await assertCrmAccess(ctx(''), SPACE, 'read').catch((e: unknown) => e)
    expect((err as Error).message).toContain('鍵を作り直してください')
    expect(rpc).not.toHaveBeenCalled()
  })

  it.each([
    ['key_not_crm', '営業データを扱う'],
    ['no_crm_access', '営業データを扱う設定がありません'],
    ['not_internal', '社内のメンバー'],
    ['space_not_allowed', '許可されたプロジェクトではありません'],
    ['key_invalid', '無効か期限切れ'],
    ['user_mismatch', '鍵を作り直してください'],
    ['user_required', '鍵を作り直してください'],
    ['action_not_allowed', '操作「read」'],
  ])('断られた理由 %s は、決まった日本語で ToolUserError(403)', async (reason, expected) => {
    rpc.mockResolvedValue({ data: { allowed: false, reason, can_write: false }, error: null })
    const err = await assertCrmAccess(ctx(USER), SPACE, 'read').catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'ToolUserError', status: 403 })
    expect((err as Error).message).toContain(expected)
  })

  it('見覚えのない理由・空の結果は、一般の断り文言（DB の符号をそのまま出さない）', async () => {
    rpc.mockResolvedValue({ data: { allowed: false, reason: 'something_new' }, error: null })
    const a = await assertCrmAccess(ctx(USER), SPACE, 'read').catch((e: unknown) => e)
    expect((a as Error).message).toBe('営業データを扱えません')
    rpc.mockResolvedValue({ data: null, error: null })
    const b = await assertCrmAccess(ctx(USER), SPACE, 'read').catch((e: unknown) => e)
    expect(b).toMatchObject({ name: 'ToolUserError', status: 403 })
  })

  it('allowed が true 以外（文字の "true" など）は通さない', async () => {
    rpc.mockResolvedValue({ data: { allowed: 'true', reason: 'ok' }, error: null })
    await expect(assertCrmAccess(ctx(USER), SPACE, 'read')).rejects.toMatchObject({ name: 'ToolUserError' })
  })

  it('DB のエラーは中身を隠し、元のエラーを cause に残す', async () => {
    const dbError = { code: '42883', message: 'function crm_authorize does not exist secret-detail' }
    rpc.mockResolvedValue({ data: null, error: dbError })
    const err = (await assertCrmAccess(ctx(USER), SPACE, 'read').catch((e: unknown) => e)) as Error
    expect(err.name).not.toBe('ToolUserError')
    expect(err.message).not.toContain('secret-detail')
    expect(err.message).toContain('権限を確認できませんでした')
    expect(err.cause).toBe(dbError)
  })

  it('write の「見るだけ」の断りは、見るだけだと分かる文言', () => {
    expect(crmDenyMessage('read_only', 'write')).toContain('見るだけ')
  })
})
