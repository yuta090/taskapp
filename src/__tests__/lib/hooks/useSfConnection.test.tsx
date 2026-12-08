import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, opArgs } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useSfConnection, type SfConnectionView } from '@/lib/hooks/useSfConnection'

const SPACE = '11111111-1111-4111-8111-111111111111'

const row: SfConnectionView = {
  sf_org_id: '00D000000000001AAA',
  instance_url: 'https://acme.my.salesforce.com',
  login_host: 'login.salesforce.com',
  status: 'active',
  last_error_code: null,
  connected_at: '2026-12-09T00:00:00+00:00',
}

function setup(data: SfConnectionView | null, opts: { enabled?: boolean } = {}) {
  const mock = makeSupabaseMock(() => ({ data, error: null }))
  mocks.client = mock.client
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  )
  const { result } = renderHook(() => useSfConnection({ spaceId: SPACE, enabled: opts.enabled }), { wrapper })
  return { mock, qc, result }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useSfConnection の読み込み', () => {
  it('秘密の列を含まない列だけを指定して 1 行読む（select * を使わない）', async () => {
    const { mock, result } = setup(row)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.connection).toEqual(row)
    const call = mock.calls[0]
    expect(call.table).toBe('crm_sf_connections')
    const cols = String(opArgs(call, 'select')?.[0])
    expect(cols).not.toContain('*')
    expect(cols).not.toContain('refresh_token')
    expect(opArgs(call, 'eq')).toEqual(['space_id', SPACE])
  })

  it('行が無ければ connection は null', async () => {
    const { result } = setup(null)
    await waitFor(() => expect(result.current.isPending).toBe(false))
    expect(result.current.connection).toBeNull()
  })

  it('enabled=false の間は読まない', () => {
    const { mock } = setup(row, { enabled: false })
    expect(mock.calls).toHaveLength(0)
  })
})

describe('useSfConnection.startConnect', () => {
  it('connect に spaceId とログイン先を POST し、認可 URL を返す', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ url: 'https://login.salesforce.com/services/oauth2/authorize?x=1' }), { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const { result } = setup(null)
    let url = ''
    await act(async () => {
      url = await result.current.startConnect('login.salesforce.com')
    })
    expect(url).toBe('https://login.salesforce.com/services/oauth2/authorize?x=1')
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/crm/salesforce/connect')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({ spaceId: SPACE, loginHost: 'login.salesforce.com' })
  })

  it('失敗の応答は例外にする', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'forbidden' }), { status: 403 })))
    const { result } = setup(null)
    await expect(result.current.startConnect('login.salesforce.com')).rejects.toThrow()
  })

  it('https 以外の URL が返ったら使わない', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ url: 'javascript:alert(1)' }), { status: 200 })))
    const { result } = setup(null)
    await expect(result.current.startConnect('login.salesforce.com')).rejects.toThrow()
  })
})

describe('useSfConnection.disconnect', () => {
  it('成功すると手元の接続を消し、revoked を返す', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, revoked: false }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const { qc, result } = setup(row)
    await waitFor(() => expect(result.current.connection).toEqual(row))
    let out: { revoked: boolean } | null = null
    await act(async () => {
      out = await result.current.disconnect()
    })
    expect(out).toEqual({ revoked: false })
    const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(path).toBe('/api/crm/salesforce/disconnect')
    expect(JSON.parse(String(init.body))).toEqual({ spaceId: SPACE })
    expect(qc.getQueryData(crmQueryKeys.sfConnection(SPACE))).toBeNull()
  })

  it('404 の not_connected（もう切断済み）は手元を消し、取り消したかは分からないので revoked:false（手で取り消す案内を出す側）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'not_connected' }), { status: 404 })))
    const { qc, result } = setup(row)
    await waitFor(() => expect(result.current.connection).toEqual(row))
    let out: { revoked: boolean } | null = null
    await act(async () => {
      out = await result.current.disconnect()
    })
    expect(out).toEqual({ revoked: false })
    expect(qc.getQueryData(crmQueryKeys.sfConnection(SPACE))).toBeNull()
  })

  it('それ以外の 404（space が見つからない）は例外にし、手元の接続は残す', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 })))
    const { qc, result } = setup(row)
    await waitFor(() => expect(result.current.connection).toEqual(row))
    await expect(result.current.disconnect()).rejects.toThrow()
    expect(qc.getQueryData(crmQueryKeys.sfConnection(SPACE))).toEqual(row)
  })

  it('本文が読めない 404 も例外にし、手元の接続は残す', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>', { status: 404 })))
    const { qc, result } = setup(row)
    await waitFor(() => expect(result.current.connection).toEqual(row))
    await expect(result.current.disconnect()).rejects.toThrow()
    expect(qc.getQueryData(crmQueryKeys.sfConnection(SPACE))).toEqual(row)
  })

  it('500 は例外にし、手元の接続は残す', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'failed' }), { status: 500 })))
    const { qc, result } = setup(row)
    await waitFor(() => expect(result.current.connection).toEqual(row))
    await expect(result.current.disconnect()).rejects.toThrow()
    expect(qc.getQueryData(crmQueryKeys.sfConnection(SPACE))).toEqual(row)
  })
})
