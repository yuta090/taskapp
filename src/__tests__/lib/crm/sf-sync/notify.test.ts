import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSfNotifier, createSyncStopNotifier, resetSfConfigErrorThrottle, withSfNotifications } from '@/lib/crm/sf-sync/notify'
import type { SfConnRow, SfDeps } from '@/lib/crm/sf/tokenStore'
import { ALL_NOTIFICATION_TYPES, getDeliveryPolicy } from '@/lib/notifications/delivery'
import { NOTIFICATION_TYPE_META } from '@/lib/notifications/labels'

const SPACE = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const CONN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const U_CONNECTOR = 'a0000000-0000-4000-8000-000000000001'
const U_ADMIN = 'a0000000-0000-4000-8000-000000000002'
const U_SPACE_ADMIN = 'a0000000-0000-4000-8000-000000000003'
const U_EDITOR = 'a0000000-0000-4000-8000-000000000004'
const U_CLIENT = 'a0000000-0000-4000-8000-000000000005'

const row = (over: Partial<SfConnRow> = {}): SfConnRow => ({
  connId: CONN,
  spaceId: SPACE,
  orgId: ORG,
  sfOrgId: '00D000000000062EAA',
  sfUserId: '005000000000001AAA',
  instanceUrl: 'https://example.my.salesforce.com',
  loginHost: 'login.salesforce.com',
  refreshTokenEncrypted: 'enc:x',
  status: 'needs_reauth',
  lastErrorCode: 'invalid_grant',
  connectedBy: U_CONNECTOR,
  tokenVersion: 3,
  ...over,
})

type Tables = Record<string, unknown[]>
function fakeAdmin(tables: Tables, ctl: { upsertError?: boolean } = {}) {
  const upserts: Array<{ rows: Array<Record<string, unknown>>; opts: unknown }> = []
  const writes: string[] = []
  const from = (table: string) => {
    const b: Record<string, unknown> = {}
    for (const op of ['select', 'eq', 'in', 'is']) b[op] = () => b
    for (const op of ['insert', 'update', 'delete']) b[op] = () => { writes.push(`${table}.${op}`); return b }
    b.upsert = (rows: Array<Record<string, unknown>>, opts: unknown) => {
      writes.push(`${table}.upsert`)
      upserts.push({ rows, opts })
      return Promise.resolve({ error: ctl.upsertError ? { code: 'x' } : null })
    }
    b.then = (resolve: (v: unknown) => void) => resolve({ data: tables[table] ?? [], error: null })
    return b
  }
  return { client: { from } as never, upserts, writes }
}

const tables = (): Tables => ({
  crm_space_access: [
    { user_id: U_ADMIN },
    { user_id: U_SPACE_ADMIN },
    { user_id: U_EDITOR },
    { user_id: U_CLIENT },
  ],
  org_memberships: [
    { user_id: U_CONNECTOR, role: 'member' },
    { user_id: U_ADMIN, role: 'admin' },
    { user_id: U_SPACE_ADMIN, role: 'member' },
    { user_id: U_EDITOR, role: 'member' },
    { user_id: U_CLIENT, role: 'admin' },
  ],
  space_memberships: [
    { user_id: U_SPACE_ADMIN, role: 'admin' },
    { user_id: U_EDITOR, role: 'editor' },
    { user_id: U_CLIENT, role: 'client' },
  ],
})

describe('通知の種類 crm_sf_needs_reauth', () => {
  it('配達の方針とラベルがそろっている', () => {
    expect(ALL_NOTIFICATION_TYPES).toContain('crm_sf_needs_reauth')
    expect(NOTIFICATION_TYPE_META.crm_sf_needs_reauth?.label).toBeTruthy()
    expect(getDeliveryPolicy('crm_sf_needs_reauth')).toEqual({ push: 'immediate', email: 'none' })
  })
})

describe('通知の種類 crm_sf_sync_stopped', () => {
  it('配達の方針とラベルがそろっている', () => {
    expect(ALL_NOTIFICATION_TYPES).toContain('crm_sf_sync_stopped')
    expect(NOTIFICATION_TYPE_META.crm_sf_sync_stopped?.label).toBeTruthy()
    expect(getDeliveryPolicy('crm_sf_sync_stopped')).toEqual({ push: 'immediate', email: 'none' })
  })
})

describe('createSyncStopNotifier（同期が止まったとき）', () => {
  const RUN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const notice = (over: Record<string, unknown> = {}) => ({ runId: RUN, spaceId: SPACE, orgId: ORG, reason: 'safety_valve', approvedBy: U_CONNECTOR, ...over })

  it('許可者と、管理できて編集のチェックがある社内の人に 1 通ずつ入れる（相手先・編集だけの人には入れない）', async () => {
    const a = fakeAdmin(tables())
    await createSyncStopNotifier(a.client).notifyStopped(notice())
    expect(a.upserts).toHaveLength(1)
    const rows = a.upserts[0].rows
    expect(rows.map((r) => r.to_user_id).sort()).toEqual([U_ADMIN, U_CONNECTOR, U_SPACE_ADMIN].sort())
    expect(rows.every((r) => r.channel === 'in_app' && r.type === 'crm_sf_sync_stopped' && r.space_id === SPACE && r.org_id === ORG)).toBe(true)
  })

  it('dedupe_key は run の id。重複は無視する指定で入れる', async () => {
    const a = fakeAdmin(tables())
    await createSyncStopNotifier(a.client).notifyStopped(notice())
    expect(new Set(a.upserts[0].rows.map((r) => r.dedupe_key))).toEqual(new Set([`crm_sf_sync_stopped:${RUN}`]))
    expect(a.upserts[0].opts).toEqual({ onConflict: 'to_user_id,channel,dedupe_key', ignoreDuplicates: true })
  })

  it.each(['safety_valve', 'approval_revoked', 'too_many_unmappable', 'custom_def_changed', 'fingerprint_mismatch'])('%s: 文面があり、リンクは設定画面。理由コード・顧客の値を入れない', async (reason) => {
    const a = fakeAdmin(tables())
    await createSyncStopNotifier(a.client).notifyStopped(notice({ reason }))
    const payload = a.upserts[0].rows[0].payload as Record<string, string>
    expect(payload.title).toBeTruthy()
    expect(payload.message).toBeTruthy()
    expect(payload.link).toBe(`/${ORG}/project/${SPACE}/settings`)
    expect(JSON.stringify(a.upserts)).not.toContain(reason)
  })

  it('理由ごとに文面が違う', async () => {
    const a = fakeAdmin(tables())
    const n = createSyncStopNotifier(a.client)
    await n.notifyStopped(notice({ reason: 'safety_valve' }))
    await n.notifyStopped(notice({ reason: 'approval_revoked' }))
    const msgs = new Set(a.upserts.map((u) => (u.rows[0].payload as Record<string, string>).message))
    expect(msgs.size).toBe(2)
  })

  it('許可者が（相手先になるなど）対象外なら入れない。宛先がいなければ書かない', async () => {
    const a = fakeAdmin(tables())
    await createSyncStopNotifier(a.client).notifyStopped(notice({ approvedBy: U_CLIENT }))
    expect(a.upserts[0].rows.map((r) => r.to_user_id)).not.toContain(U_CLIENT)
    const none = fakeAdmin({ crm_space_access: [], org_memberships: [], space_memberships: [] })
    await createSyncStopNotifier(none.client).notifyStopped(notice({ approvedBy: null }))
    expect(none.upserts).toHaveLength(0)
  })

  it('DB が失敗しても投げない', async () => {
    const boom = { from: () => { throw new Error('db down') } } as never
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(createSyncStopNotifier(boom).notifyStopped(notice())).resolves.toBeUndefined()
    err.mockRestore()
  })
})

describe('onNeedsReauth', () => {
  beforeEach(() => resetSfConfigErrorThrottle())

  it('接続した本人と、管理できて編集のチェックがある社内の人に 1 通ずつ入れる（相手先・編集だけの人には入れない）', async () => {
    const a = fakeAdmin(tables())
    await createSfNotifier(a.client).onNeedsReauth(row(), 'invalid_grant')
    expect(a.upserts).toHaveLength(1)
    const rows = a.upserts[0].rows
    expect(rows.map((r) => r.to_user_id).sort()).toEqual([U_ADMIN, U_CONNECTOR, U_SPACE_ADMIN].sort())
    expect(rows.every((r) => r.channel === 'in_app' && r.type === 'crm_sf_needs_reauth' && r.space_id === SPACE && r.org_id === ORG)).toBe(true)
  })

  it('1 回だけ: 同じ接続・同じ世代では同じ dedupe_key で、重複は無視する指定で入れる', async () => {
    const a = fakeAdmin(tables())
    const n = createSfNotifier(a.client)
    await n.onNeedsReauth(row(), 'invalid_grant')
    await n.onNeedsReauth(row(), 'invalid_grant')
    const keys = new Set(a.upserts.flatMap((u) => u.rows.map((r) => r.dedupe_key)))
    expect(keys.size).toBe(1)
    expect([...keys][0]).toBe(`crm_sf_needs_reauth:${SPACE}:${CONN}:v3`)
    expect(a.upserts[0].opts).toEqual({ onConflict: 'to_user_id,channel,dedupe_key', ignoreDuplicates: true })
  })

  it('つなぎ直したあとの世代が違えば、別の通知として入れられる', async () => {
    const a = fakeAdmin(tables())
    const n = createSfNotifier(a.client)
    await n.onNeedsReauth(row({ tokenVersion: 3 }), 'invalid_grant')
    await n.onNeedsReauth(row({ tokenVersion: 5 }), 'invalid_grant')
    expect(new Set(a.upserts.flatMap((u) => u.rows.map((r) => r.dedupe_key))).size).toBe(2)
  })

  it('needs_reauth になった時刻（世代）が違えば別の通知。同じ時刻なら同じ dedupe_key', async () => {
    const a = fakeAdmin(tables())
    const n = createSfNotifier(a.client)
    await n.onNeedsReauth(row({ needsReauthAt: '2026-12-10T01:00:00.000Z' }), 'refresh_unknown')
    await n.onNeedsReauth(row({ needsReauthAt: '2026-12-10T01:00:00.000Z' }), 'refresh_unknown')
    await n.onNeedsReauth(row({ needsReauthAt: '2026-12-10T05:00:00.000Z' }), 'refresh_unknown')
    const keys = [...new Set(a.upserts.flatMap((u) => u.rows.map((r) => r.dedupe_key)))]
    expect(keys).toHaveLength(2)
    expect(keys[0]).toBe(`crm_sf_needs_reauth:${SPACE}:${CONN}:t${Date.parse('2026-12-10T01:00:00.000Z')}`)
  })

  it('同じ認証切れなら、どの経路から渡された行でも dedupe_key は 1 つだけ（時刻が同じ行）', async () => {
    const a = fakeAdmin(tables())
    const n = createSfNotifier(a.client)
    const at = '2026-12-10T01:00:00.000Z'
    await n.onNeedsReauth(row({ needsReauthAt: at, lastErrorCode: 'rotation_save_failed' }), 'rotation_save_failed')
    await n.onNeedsReauth(row({ needsReauthAt: at, lastErrorCode: 'rotation_save_failed', tokenVersion: 9 }), 'rotation_save_failed')
    expect(new Set(a.upserts.flatMap((u) => u.rows.map((r) => r.dedupe_key))).size).toBe(1)
  })

  it('保存に失敗したら、次の呼び出しでもう一度入れる。入ったあとは同じプロセスでは DB を触らない', async () => {
    const ctl = { upsertError: true }
    const a = fakeAdmin(tables(), ctl)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const n = createSfNotifier(a.client)
    const r = row({ needsReauthAt: '2026-12-10T01:00:00.000Z' })
    await n.onNeedsReauth(r, 'invalid_grant')
    expect(a.upserts).toHaveLength(1)
    ctl.upsertError = false
    await n.onNeedsReauth(r, 'invalid_grant')
    expect(a.upserts).toHaveLength(2)
    await n.onNeedsReauth(r, 'invalid_grant')
    expect(a.upserts).toHaveLength(2)
    err.mockRestore()
  })

  it('文面にコード・トークン・メールを入れない。リンクは設定画面', async () => {
    const a = fakeAdmin(tables())
    await createSfNotifier(a.client).onNeedsReauth(row({ refreshTokenEncrypted: 'enc:SECRET' }), 'invalid_grant')
    const text = JSON.stringify(a.upserts)
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('invalid_grant')
    const payload = a.upserts[0].rows[0].payload as Record<string, string>
    expect(payload.link).toBe(`/${ORG}/project/${SPACE}/settings`)
    expect(payload.title).toBeTruthy()
  })

  it('宛先がいなくても投げない・書かない', async () => {
    const a = fakeAdmin({ crm_space_access: [], org_memberships: [], space_memberships: [] })
    await expect(createSfNotifier(a.client).onNeedsReauth(row({ connectedBy: null }), 'x')).resolves.toBeUndefined()
    expect(a.upserts).toHaveLength(0)
  })

  it('DB が失敗しても投げない（接続の状態更新を巻き込まない）', async () => {
    const boom = { from: () => { throw new Error('db down') } } as never
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(createSfNotifier(boom).onNeedsReauth(row(), 'x')).resolves.toBeUndefined()
    err.mockRestore()
  })
})

describe('onConfigError', () => {
  beforeEach(() => resetSfConfigErrorThrottle())
  afterEach(() => vi.restoreAllMocks())

  it('運営への通知の共通の口が無いので、エラーログだけ。DB には何も書かない', async () => {
    const a = fakeAdmin(tables())
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await createSfNotifier(a.client).onConfigError('invalid_client')
    expect(err).toHaveBeenCalledTimes(1)
    expect(String(err.mock.calls[0].join(' '))).toContain('invalid_client')
    expect(a.writes).toEqual([])
  })

  it('同じコードは 1 時間に 1 回まで。別のコードは別に数え、1 時間たてばまた出す', async () => {
    const a = fakeAdmin(tables())
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    let now = Date.parse('2026-12-10T00:00:00Z')
    const n = createSfNotifier(a.client, { now: () => now })
    await n.onConfigError('invalid_client')
    await n.onConfigError('invalid_client')
    await n.onConfigError('rotation_missing')
    expect(err).toHaveBeenCalledTimes(2)
    now += 59 * 60 * 1000
    await n.onConfigError('invalid_client')
    expect(err).toHaveBeenCalledTimes(2)
    now += 2 * 60 * 1000
    await n.onConfigError('invalid_client')
    expect(err).toHaveBeenCalledTimes(3)
  })
})

describe('withSfNotifications', () => {
  beforeEach(() => resetSfConfigErrorThrottle())

  it('SfDeps に 2 つの hook を足し、もとの値はそのまま残す', async () => {
    const a = fakeAdmin(tables())
    const base = { fetch: vi.fn(), encrypt: vi.fn(), decrypt: vi.fn(), clientId: 'id', clientSecret: 'sec' } as unknown as SfDeps
    const deps = withSfNotifications(base, a.client)
    expect(deps.clientId).toBe('id')
    expect(typeof deps.onNeedsReauth).toBe('function')
    expect(typeof deps.onConfigError).toBe('function')
    await deps.onNeedsReauth?.(row(), 'invalid_grant')
    expect(a.upserts).toHaveLength(1)
  })
})
