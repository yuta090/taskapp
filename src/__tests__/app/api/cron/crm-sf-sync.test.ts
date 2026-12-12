import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

/**
 * POST /api/cron/crm-sf-sync — pg_cron（15 分間隔）からの Bearer CRON_SECRET 呼び出し専用（PR21b）。
 * 同期の中身は cronSync.ts のテストで確かめる。ここは入口の認証と、部品のつなぎ方。
 */

const APP = 'https://app.example.com'
const runCronMock = vi.fn()
vi.mock('@/lib/crm/sf-sync/cronSync', () => ({ runCronSync: (...a: unknown[]) => runCronMock(...a) }))
const runSyncMock = vi.fn(async (...a: unknown[]) => void a)
vi.mock('@/lib/crm/sf-sync/sync', () => ({ runSync: (...a: unknown[]) => runSyncMock(...a) }))
const syncDeps = { tag: 'sync-deps' }
const createSyncDepsMock = vi.fn((...a: unknown[]) => (void a, syncDeps))
vi.mock('@/lib/crm/sf-sync/syncDeps', () => ({ createSyncDeps: (...a: unknown[]) => createSyncDepsMock(...a) }))
const connRepo = { read: vi.fn() }
vi.mock('@/lib/crm/sf/tokenStore', async (orig) => {
  const actual = await orig<typeof import('@/lib/crm/sf/tokenStore')>()
  return { ...actual, supabaseSfConnRepo: () => connRepo }
})
const createAdminMock = vi.fn(() => ({ tag: 'admin' }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: (...a: unknown[]) => createAdminMock(...(a as [])) }))

const { POST } = await import('@/app/api/cron/crm-sf-sync/route')

const callPost = (headers: Record<string, string> = {}) =>
  POST(new NextRequest(new URL('/api/cron/crm-sf-sync', 'http://localhost:3000'), { method: 'POST', headers }))

beforeEach(() => {
  vi.clearAllMocks()
  process.env.CRON_SECRET = 'test-cron-secret'
  process.env.SF_CLIENT_ID = 'cid'
  process.env.SF_CLIENT_SECRET = 'csecret'
  process.env.SF_REDIRECT_URI = `${APP}/api/crm/salesforce/callback`
  process.env.OAUTH_STATE_SECRET = 'state-secret'
  runCronMock.mockResolvedValue({ abandoned: 1, queued: 0, due: 2 })
})

describe('POST /api/cron/crm-sf-sync', () => {
  it('CRON_SECRET が無ければ 500。何も動かさない', async () => {
    delete process.env.CRON_SECRET
    expect((await callPost({ authorization: 'Bearer anything' })).status).toBe(500)
    expect(runCronMock).not.toHaveBeenCalled()
  })

  it('Authorization が無い・合わなければ 401。何も動かさない（admin クライアントも作らない）', async () => {
    expect((await callPost()).status).toBe(401)
    expect((await callPost({ authorization: 'Bearer wrong' })).status).toBe(401)
    expect((await callPost({ authorization: 'test-cron-secret' })).status).toBe(401)
    expect(runCronMock).not.toHaveBeenCalled()
    expect(createAdminMock).not.toHaveBeenCalled()
  })

  it('SF の設定が無ければ 503', async () => {
    delete process.env.OAUTH_STATE_SECRET
    expect((await callPost({ authorization: 'Bearer test-cron-secret' })).status).toBe(503)
    expect(runCronMock).not.toHaveBeenCalled()
  })

  it('正しい鍵なら cron の同期を動かし、件数を返す（経路は cron の admin クライアント）', async () => {
    const res = await callPost({ authorization: 'Bearer test-cron-secret' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ abandoned: 1, queued: 0, due: 2 })
    expect(createAdminMock).toHaveBeenCalledWith({ channel: 'cron' })
    expect(runCronMock).toHaveBeenCalledTimes(1)
    // 書き込み用のクライアントは、許可した人の名前・経路 connector で作る
    const makeApply = createSyncDepsMock.mock.calls[0][2] as (actor: string) => unknown
    makeApply('actor-1')
    expect(createAdminMock).toHaveBeenCalledWith({ channel: 'connector', actorUserId: 'actor-1' })
  })

  it('run は runSync（本番の部品）で動かし、接続は connRepo から固定用の形で渡す', async () => {
    await callPost({ authorization: 'Bearer test-cron-secret' })
    const deps = runCronMock.mock.calls[0][0] as {
      run: (a: { runId: string; spaceId: string }) => Promise<void>
      readConnection: (s: string) => Promise<unknown>
      isCrmEnabled: (o: string) => boolean
    }
    await deps.run({ runId: 'r1', spaceId: 's1' })
    expect(runSyncMock).toHaveBeenCalledWith(syncDeps, { runId: 'r1', spaceId: 's1' })
    connRepo.read.mockResolvedValue({ spaceId: 's1', connId: 'c1', sfOrgId: '00D000000000062EAA', status: 'active', refreshTokenEncrypted: 'secret' })
    expect(await deps.readConnection('s1')).toEqual({ connId: 'c1', sfOrgId: '00D000000000062EAA', status: 'active' })
    connRepo.read.mockResolvedValue(null)
    expect(await deps.readConnection('s2')).toBeNull()
    expect(typeof deps.isCrmEnabled('x')).toBe('boolean')
  })
})
