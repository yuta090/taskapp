import { describe, it, expect, vi, beforeEach } from 'vitest'

const rpc = vi.fn()
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ rpc }) }))

const { setApiKeyCrmEnabled, describeCrmFlagError } = await import('@/lib/api-keys/crmFlag')

beforeEach(() => rpc.mockReset())

describe('setApiKeyCrmEnabled', () => {
  it('rpc_api_key_set_crm_enabled を鍵と値つきで呼ぶ（列へ直接は書かない）', async () => {
    rpc.mockResolvedValue({ error: null })
    await expect(setApiKeyCrmEnabled('k1', true)).resolves.toBeUndefined()
    expect(rpc).toHaveBeenCalledWith('rpc_api_key_set_crm_enabled', { p_key: 'k1', p_enabled: true })
  })

  it('失敗は日本語の文言で投げ直す（DB の文言をそのまま出さない）', async () => {
    rpc.mockResolvedValue({ error: { code: '42501', message: 'forbidden' } })
    const err = (await setApiKeyCrmEnabled('k1', true).catch((e: unknown) => e)) as Error
    expect(err.message).toContain('営業データを扱う設定にできません')
    expect(err.message).not.toContain('forbidden')
  })
})

describe('describeCrmFlagError', () => {
  it('二要素認証・権限なし・その他で文言が分かれる', () => {
    expect(describeCrmFlagError({ code: '42501', message: 'mfa required' })).toContain('二要素認証')
    expect(describeCrmFlagError({ code: '42501', message: 'forbidden' })).toContain('営業データを扱う設定にできません')
    expect(describeCrmFlagError({ code: 'XX000', message: 'boom secret' })).toBe('営業データの設定を変更できませんでした')
    expect(describeCrmFlagError(null)).toBe('営業データの設定を変更できませんでした')
  })
})
