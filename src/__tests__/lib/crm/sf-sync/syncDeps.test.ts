import { beforeEach, describe, expect, it, vi } from 'vitest'

const getTokenMock = vi.fn()
vi.mock('@/lib/crm/sf/tokenStore', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf/tokenStore')>()
  return { ...actual, getSfAccessToken: (...a: unknown[]) => getTokenMock(...a), supabaseSfConnRepo: () => ({ tag: 'conn-repo' }) }
})

const { createSyncDeps } = await import('@/lib/crm/sf-sync/syncDeps')

const config = { clientId: 'cid', clientSecret: 'sec', redirectUri: 'https://app.example.com/api/crm/salesforce/callback', stateSecret: 's', appOrigin: 'https://app.example.com', secureCookie: true }

beforeEach(() => vi.clearAllMocks())

describe('createSyncDeps', () => {
  it('書き込みの関数は、呼び出し側が渡した（許可した人の名前の）クライアントで呼ぶ', async () => {
    const applyClient = { rpc: vi.fn(async () => ({ data: { status: 'done', counts: {} }, error: null })) }
    const makeApplyClient = vi.fn(() => applyClient as never)
    const deps = createSyncDeps(config, { tag: 'db' } as never, makeApplyClient)
    await deps.repo.apply({ actorUserId: 'actor-1', runId: 'r', token: 't', payload: { rows: [] } })
    expect(makeApplyClient).toHaveBeenCalledWith('actor-1')
    expect(applyClient.rpc).toHaveBeenCalledWith('crm_sf_apply', { p_run: 'r', p_token: 't', p_payload: { rows: [] } })
  })

  it('トークンは再接続の通知つきの deps で取る', async () => {
    getTokenMock.mockResolvedValue({ ok: true })
    const deps = createSyncDeps(config, { tag: 'db' } as never, vi.fn())
    await deps.getToken('space-1')
    const used = getTokenMock.mock.calls[0][2] as { onNeedsReauth?: unknown; onConfigError?: unknown }
    expect(getTokenMock.mock.calls[0][1]).toBe('space-1')
    expect(typeof used.onNeedsReauth).toBe('function')
    expect(typeof used.onConfigError).toBe('function')
  })

  it('止まった通知の口と、SF REST の fetch を持つ', () => {
    const deps = createSyncDeps(config, { tag: 'db' } as never, vi.fn())
    expect(typeof deps.notifyStopped).toBe('function')
    expect(typeof deps.rest.fetch).toBe('function')
  })
})
