import { describe, it, expect, beforeEach, vi } from 'vitest'

/**
 * consumeCrmWriteQuota — 営業データの書き込みは、鍵ごとに 1 分に 60 回まで（CRM の書く道具の合計）。
 * 数えるのは DB（crm_consume_write_quota）。複数のサーバーから同時に来ても数が合う。
 */

const KEY = '00000000-0000-0000-0000-0000000000a1'

const rpc = vi.fn()
vi.mock('../supabase/client.js', () => ({ getSupabaseClient: () => ({ rpc }) }))

const { consumeCrmWriteQuota, CRM_WRITE_LIMIT_PER_MINUTE } = await import('./crmWriteQuota.js')

const ctx = { keyId: KEY } as Parameters<typeof consumeCrmWriteQuota>[0]

beforeEach(() => {
  rpc.mockReset()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('consumeCrmWriteQuota', () => {
  it('上限は 1 分に 60 回', () => {
    expect(CRM_WRITE_LIMIT_PER_MINUTE).toBe(60)
  })

  it('枠があれば何も返さず、鍵と上限を DB に渡す', async () => {
    rpc.mockResolvedValue({ data: { allowed: true, used: 1, limit: 60, retry_after_seconds: 0 }, error: null })
    await expect(consumeCrmWriteQuota(ctx)).resolves.toBeUndefined()
    expect(rpc).toHaveBeenCalledWith('crm_consume_write_quota', { p_key_id: KEY, p_limit: 60 })
  })

  it('上限に達したら、待つ秒数つきの日本語で断る（429）', async () => {
    rpc.mockResolvedValue({ data: { allowed: false, used: 60, limit: 60, retry_after_seconds: 17 }, error: null })
    const err = await consumeCrmWriteQuota(ctx).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'ToolUserError', status: 429 })
    expect((err as Error).message).toContain('1 分に 60 回')
    expect((err as Error).message).toContain('17 秒')
  })

  it('待つ秒数が無くても 1 秒以上と案内する', async () => {
    rpc.mockResolvedValue({ data: { allowed: false, used: 60, limit: 60 }, error: null })
    const err = await consumeCrmWriteQuota(ctx).catch((e: unknown) => e)
    expect((err as Error).message).toContain('1 秒')
  })

  it('DB が失敗したら、中身を隠した一般のエラーにする（通さない）', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'secret internals' } })
    const err = await consumeCrmWriteQuota(ctx).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).name).not.toBe('ToolUserError')
    expect((err as Error).message).not.toContain('secret')
  })

  it('答えの形が想定外なら通さない', async () => {
    rpc.mockResolvedValue({ data: null, error: null })
    await expect(consumeCrmWriteQuota(ctx)).rejects.toThrow()
  })
})
