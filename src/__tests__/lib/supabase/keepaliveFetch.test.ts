import { describe, expect, it, vi } from 'vitest'
import { createKeepaliveFetch, KEEPALIVE_BUDGET_BYTES } from '@/lib/supabase/keepaliveFetch'

const REST = 'https://x.supabase.co/rest/v1/crm_accounts'

function deferredResponse() {
  let resolve!: (r: Response) => void
  const promise = new Promise<Response>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function setup() {
  const base = vi.fn<typeof fetch>(async () => new Response('{}'))
  return { base, f: createKeepaliveFetch(base) }
}

const keepaliveOf = (base: ReturnType<typeof setup>['base'], i = 0) =>
  (base.mock.calls[i][1] as RequestInit | undefined)?.keepalive

describe('createKeepaliveFetch（書き込みを再読み込みで失わない）', () => {
  it('REST への書き込み（POST・PATCH・DELETE）は keepalive を付ける', async () => {
    const { base, f } = setup()
    await f(REST, { method: 'POST', body: '{"name":"a"}' })
    await f(REST, { method: 'PATCH', body: '{"name":"b"}' })
    await f(`${REST}?id=eq.1`, { method: 'DELETE' })
    expect([0, 1, 2].map((i) => keepaliveOf(base, i))).toEqual([true, true, true])
  })

  it('読み込み（GET）には付けない', async () => {
    const { base, f } = setup()
    await f(REST, { method: 'GET' })
    await f(REST)
    expect([keepaliveOf(base, 0), keepaliveOf(base, 1)]).toEqual([undefined, undefined])
  })

  it('REST 以外（認証・ストレージ）には付けない', async () => {
    const { base, f } = setup()
    await f('https://x.supabase.co/auth/v1/token', { method: 'POST', body: '{}' })
    await f('https://x.supabase.co/storage/v1/object/b/k', { method: 'POST', body: '{}' })
    expect([keepaliveOf(base, 0), keepaliveOf(base, 1)]).toEqual([undefined, undefined])
  })

  it('本文が文字列でない（ファイルなど）ときは付けない', async () => {
    const { base, f } = setup()
    await f(REST, { method: 'POST', body: new Blob(['x']) })
    expect(keepaliveOf(base)).toBeUndefined()
  })

  it('本文が上限を超えるときは付けない（付けるとブラウザが送信自体を断る）', async () => {
    const { base, f } = setup()
    await f(REST, { method: 'POST', body: 'x'.repeat(KEEPALIVE_BUDGET_BYTES + 1) })
    expect(keepaliveOf(base)).toBeUndefined()
  })

  it('送信中の合計が上限を超える分は付けず、終わったら枠を返す', async () => {
    const pending = deferredResponse()
    const base = vi.fn<typeof fetch>()
    base.mockReturnValueOnce(pending.promise).mockResolvedValue(new Response('{}'))
    const f = createKeepaliveFetch(base)
    const big = 'x'.repeat(Math.floor(KEEPALIVE_BUDGET_BYTES * 0.6))

    const first = f(REST, { method: 'POST', body: big })
    await f(REST, { method: 'POST', body: big }) // 1 本目が送信中なので枠が足りない
    expect([keepaliveOf(base, 0), keepaliveOf(base, 1)]).toEqual([true, undefined])

    pending.resolve(new Response('{}'))
    await first
    await f(REST, { method: 'POST', body: big }) // 枠が戻った
    expect(keepaliveOf(base, 2)).toBe(true)
  })

  it('失敗しても枠を返す', async () => {
    const base = vi.fn<typeof fetch>()
    base.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(new Response('{}'))
    const f = createKeepaliveFetch(base)
    const big = 'x'.repeat(Math.floor(KEEPALIVE_BUDGET_BYTES * 0.6))
    await expect(f(REST, { method: 'POST', body: big })).rejects.toThrow('Failed to fetch')
    await f(REST, { method: 'POST', body: big })
    expect(keepaliveOf(base, 1)).toBe(true)
  })

  it('Request オブジェクトで呼ばれたときはそのまま渡す（本文を読めないため）', async () => {
    const { base, f } = setup()
    const req = new Request(REST, { method: 'POST', body: '{}' })
    await f(req)
    expect(base).toHaveBeenCalledWith(req, undefined)
  })
})
