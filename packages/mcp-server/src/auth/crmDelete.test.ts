import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * dryRunCrmDelete / confirmCrmDelete — 営業データを 1 件消す 2 段階（下見 → 確定）。
 * 本体は DB の crm_dry_run_delete / crm_confirm_delete。断りの理由は決まった日本語（ToolUserError）にする。
 */

const SPACE = '00000000-0000-0000-0000-000000000010'
const KEY = '00000000-0000-0000-0000-0000000000a1'
const USER = '00000000-0000-0000-0000-0000000000b1'
const ID = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'

const rpc = vi.fn()
vi.mock('../supabase/client.js', () => ({ getSupabaseClient: () => ({ rpc }) }))

const { dryRunCrmDelete, confirmCrmDelete } = await import('./crmDelete.js')

const ctx = { keyId: KEY, userId: USER } as Parameters<typeof dryRunCrmDelete>[0]['ctx']

const failure = async (p: Promise<unknown>) => (await p.catch((e: unknown) => e)) as Error & { status?: number }

beforeEach(() => {
  rpc.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('dryRunCrmDelete', () => {
  it('鍵・持ち主・space・種類・Id を DB に渡し、確認トークンを返す', async () => {
    rpc.mockResolvedValue({
      data: { success: true, dry_run: true, object: 'Account', id: ID, label: '株式会社テスト', confirm_token: 'tok', expires_in_seconds: 300 },
      error: null,
    })
    const r = await dryRunCrmDelete({ ctx, spaceId: SPACE, object: 'Account', id: ID })
    expect(rpc).toHaveBeenCalledWith('crm_dry_run_delete', { p_key_id: KEY, p_actor: USER, p_space: SPACE, p_object: 'Account', p_id: ID })
    expect(r).toEqual({ object: 'Account', id: ID, label: '株式会社テスト', confirmToken: 'tok', expiresInSeconds: 300 })
  })

  it.each([
    ['not_found', 404, '見つかりません'],
    ['forbidden', 403, '権限'],
    ['manage_required', 403, '管理'],
  ])('%s は %i の日本語で断る', async (code, status, word) => {
    rpc.mockResolvedValue({ data: { success: false, error: code }, error: null })
    const err = await failure(dryRunCrmDelete({ ctx, spaceId: SPACE, object: 'Lead', id: ID }))
    expect(err.name).toBe('ToolUserError')
    expect(err.status).toBe(status)
    expect(err.message).toContain(word)
  })

  it('DB の失敗は中身を隠した一般のエラー', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'secret internals' } })
    const err = await failure(dryRunCrmDelete({ ctx, spaceId: SPACE, object: 'Account', id: ID }))
    expect(err.name).not.toBe('ToolUserError')
    expect(err.message).not.toContain('secret')
  })
})

describe('confirmCrmDelete', () => {
  it('鍵・持ち主・トークン・space・種類・消す行の id を DB に渡し、消した件数を返す', async () => {
    rpc.mockResolvedValue({ data: { success: true, deleted_count: 1, object: 'Contact', id: ID }, error: null })
    const r = await confirmCrmDelete({ ctx, confirmToken: 'tok', spaceId: SPACE, object: 'Contact', id: ID })
    expect(rpc).toHaveBeenCalledWith('crm_confirm_delete', {
      p_key_id: KEY,
      p_actor: USER,
      p_confirm_token: 'tok',
      p_space: SPACE,
      p_object: 'Contact',
      p_expect_id: ID,
    })
    expect(r).toEqual({ deletedCount: 1, object: 'Contact', id: ID })
  })

  it('invalid_token は 409 で、下見からやり直すよう案内する', async () => {
    rpc.mockResolvedValue({ data: { success: false, error: 'invalid_token' }, error: null })
    const err = await failure(confirmCrmDelete({ ctx, confirmToken: 'x', spaceId: SPACE, object: 'Contact', id: ID }))
    expect(err.status).toBe(409)
    expect(err.message).toContain('下見')
  })

  it('指した id・space・種類が下見と違えば 409。消していないと伝える', async () => {
    rpc.mockResolvedValue({ data: { success: false, error: 'target_mismatch' }, error: null })
    const err = await failure(confirmCrmDelete({ ctx, confirmToken: 'tok', spaceId: SPACE, object: 'Contact', id: ID }))
    expect(err.status).toBe(409)
    expect(err.message).toContain('消していません')
  })

  it('manage_required・forbidden は 403', async () => {
    rpc.mockResolvedValue({ data: { success: false, error: 'manage_required' }, error: null })
    expect((await failure(confirmCrmDelete({ ctx, confirmToken: 'x', spaceId: SPACE, object: 'Contact', id: ID }))).status).toBe(403)
    rpc.mockResolvedValue({ data: { success: false, error: 'forbidden' }, error: null })
    expect((await failure(confirmCrmDelete({ ctx, confirmToken: 'x', spaceId: SPACE, object: 'Contact', id: ID }))).status).toBe(403)
  })

  it('紐づく行があって消せない（23503）ときは、残っているものを案内する 409', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '23503', message: 'violates foreign key constraint "crm_opportunities_account_fkey"' } })
    const err = await failure(confirmCrmDelete({ ctx, confirmToken: 'tok', spaceId: SPACE, object: 'Contact', id: ID }))
    expect(err.name).toBe('ToolUserError')
    expect(err.status).toBe(409)
    expect(err.message).toContain('商談')
    expect(err.message).not.toContain('crm_opportunities_account_fkey')
  })

  it('消した件数が 0 件なら 404', async () => {
    rpc.mockResolvedValue({ data: { success: true, deleted_count: 0, object: 'Task', id: ID }, error: null })
    const err = await failure(confirmCrmDelete({ ctx, confirmToken: 'tok', spaceId: SPACE, object: 'Contact', id: ID }))
    expect(err.status).toBe(404)
  })

  it('それ以外の DB の失敗は中身を隠した一般のエラー', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'secret internals' } })
    const err = await failure(confirmCrmDelete({ ctx, confirmToken: 'tok', spaceId: SPACE, object: 'Contact', id: ID }))
    expect(err.name).not.toBe('ToolUserError')
    expect(err.message).not.toContain('secret')
  })
})
