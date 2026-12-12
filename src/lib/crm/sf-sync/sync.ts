/**
 * 同期（PR21b）。確定した設定のとおりに SF から差分を読み、書き込みの関数 crm_sf_apply に渡す。
 *
 * 守ること（設計: .claude/handoffs/crm/pr21b-apply-design.md の 6）
 * - 取り出し（claim）は rpc crm_sf_claim_run。取れなければ何もしない。心拍・終わりの書き込みは claim_token を条件にする
 *   （claim_token は TS から書き換えられない。条件に使うだけ）。
 * - crm_ のデータの表は直接書かない。書くのは crm_sf_apply（DB の関数）だけ。run の行は、止まった・失敗した理由と、
 *   変換できなかった行の件数だけ TS が書く。
 * - 確定した設定からいまの対応表と指紋を作り直し、承認した指紋と違えば書かずに止める（fingerprint_mismatch）。
 * - 読む行数は 1 回に合計 2,000 まで。読み直し（retry_ids）の分を先に確保し、残りを取引先 → 責任者の順に差分へ回す。
 *   カーソルは、実際に読み終えた最後の SystemModstamp（行が無い対象は進めない）。
 * - 顧客の値（名前・メール・電話など）を counts・ログ・通知に入れない（件数・項目名・理由コードだけ）。
 * - 想定外のエラー（書き込みの失敗を含む）は failed で終える。メッセージは記録しない。
 */
import { randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { normalizeSfId } from '@/lib/crm/sf/loginHost'
import type { AccessTokenResult } from '@/lib/crm/sf/tokenStore'
import { localTimestamp } from '@/lib/crm/time'
import { convertColumn, convertCustom, MAX_ROWS } from './diff'
import { REST_STOP, supabaseDryRunRepo, TOKEN_STOP, type DryRunRepo } from './dryRun'
import { canonicalizePlans, planFields, type FieldPlan } from './fields'
import { normalizeObjectSfId, SYNC_OBJECTS, type SyncObject } from './ids'
import { resolveMapAndFingerprint } from './resolvedMap'
import {
  describeSobject,
  isSfDatetime,
  MAX_WINDOW_ROWS,
  normalizeSfOffset,
  parseSyncCursor,
  formatSyncCursor,
  queryActiveUsers,
  queryByIds,
  queryDelta,
  queryWindow,
  SfRestError,
  type SfRecord,
  type SfRestDeps,
} from './rest'
import { autoMapUsers } from './userMap'

export type SyncSettings = {
  orgId: string
  state: 'unconfirmed' | 'confirmed' | 'paused'
  direction: 'import' | 'export' | 'both'
  objects: SyncObject[]
  fieldMap: Partial<Record<SyncObject, string[]>>
  conflictWinner: 'salesforce' | 'taskapp'
  approvedBy: string | null
  approvedFingerprint: string | null
  /** オブジェクトごとの、最後に読み終えた SystemModstamp */
  cursors: Partial<Record<SyncObject, string>>
  /** 次の回に読み直す SF の ID（オブジェクトごとに最大 200 件） */
  retryIds: Partial<Record<SyncObject, string[]>>
}

export type ApplyResult = { status: 'done' | 'stopped'; reason?: string; counts: Record<string, unknown> }

export type SyncFinishPatch = { state: 'stopped' | 'failed'; stopReason: string; counts?: Record<string, unknown> }

/** 同期が使う口。データの表への書き込み口は apply（DB の関数）だけ。run の更新は claim_token が合うものに限る */
export interface SyncRepo extends Pick<DryRunRepo, 'readConnection' | 'loadCustomDefs' | 'loadMemberEmails'> {
  /** queued → running にして claim_token を入れる（rpc crm_sf_claim_run）。取れたら true */
  claim(runId: string, token: string): Promise<boolean>
  /** 取れた run の mode と、開始時に固定した接続。見つからなければ null */
  readRun(runId: string, spaceId: string, token: string): Promise<{ mode: 'dry' | 'apply'; connId: string | null; sfOrgId: string | null } | null>
  /** 心拍を打つ。true = まだ running（続けてよい）。false = running でなくなっている（心拍切れで abandoned にされた） */
  heartbeat(runId: string, token: string): Promise<boolean>
  finish(runId: string, token: string, patch: SyncFinishPatch): Promise<void>
  loadSettings(spaceId: string): Promise<SyncSettings | null>
  /** crm_sf_apply を呼ぶ。許可者（approved_by）の名前の admin クライアントで。失敗は投げる */
  apply(args: { actorUserId: string; runId: string; token: string; payload: Record<string, unknown> }): Promise<ApplyResult>
  /** done になった run の counts を置き換える（変換できなかった行の件数を足すため） */
  mergeCounts(runId: string, token: string, counts: Record<string, unknown>): Promise<void>
}

/** 止まったことの通知に必要な情報（顧客の値は入れない） */
export type SyncStopNotice = { runId: string; spaceId: string; orgId: string; reason: string; approvedBy: string | null }

export type SyncDeps = {
  repo: SyncRepo
  getToken: (spaceId: string) => Promise<AccessTokenResult>
  rest: SfRestDeps
  notifyStopped: (notice: SyncStopNotice) => Promise<void>
  /** テスト用。省略時は randomUUID */
  newToken?: () => string
}

/** 受信トレイに知らせる止まり方 */
export const NOTIFIED_STOP_REASONS: ReadonlySet<string> = new Set([
  'safety_valve',
  'approval_revoked',
  'too_many_unmappable',
  'custom_def_changed',
  'fingerprint_mismatch',
])

/** 心拍切れで abandoned にされた。結果を書かずに黙って止める */
class Lost extends Error {}

class ApplyFailed extends Error {}

class Stop extends Error {
  constructor(
    readonly reason: string,
    readonly counts?: Record<string, unknown>,
    readonly notice?: SyncStopNotice,
  ) {
    super(reason)
  }
}

/** ID 指定の読み直しは、URL の長さを抑えるため 100 件ずつ */
const REREAD_CHUNK = 100
/**
 * 1 行の base の上限。DB は jsonb を文字列にした長さ（: と , のあとに空白が入る分だけ JSON.stringify より長い）で 16KB まで許すので、
 * 余裕を見て 12,000 バイトで切る。超えた行は送らない（1 行のために、2,000 行の書き込み全体が断られないように）
 */
const BASE_MAX_BYTES = 12_000

export type PayloadRow = {
  sobject: SyncObject
  sf_id: string
  modstamp: string
  created: string | null
  deleted: boolean
  values: Record<string, unknown>
  custom: Record<string, unknown>
  refs: Record<string, string | null>
  base: Record<string, unknown>
}

type Converted = { ok: true; row: PayloadRow; ownerUnmapped: number } | { ok: false }

/** SF の 1 行を、書き込みの関数に渡す行にする。変換できない値（型・長さ・ID の形）があれば ok: false（送らない） */
export function toPayloadRow(sobject: SyncObject, record: SfRecord, plans: readonly FieldPlan[], ownerMap: ReadonlyMap<string, string>): Converted {
  const fail: Converted = { ok: false }
  const sfId = normalizeObjectSfId(sobject, record.Id)
  if (!sfId) return fail
  if (!isSfDatetime(record.SystemModstamp)) return fail
  const created = isSfDatetime(record.CreatedDate) ? record.CreatedDate : null
  const deleted = record.IsDeleted === true

  const values: Record<string, unknown> = {}
  const custom: Record<string, unknown> = {}
  const refs: Record<string, string | null> = {}
  const base: Record<string, unknown> = {}
  let ownerUnmapped = 0

  for (const plan of plans) {
    const raw = record[plan.sf]
    base[plan.sf] = raw === undefined ? null : raw
    // 削除済みの行は、削除の印だけ渡す（値は書き換えない）
    if (deleted) continue
    if (plan.kind === 'column') {
      const conv = convertColumn(plan, raw)
      if (!conv.ok) return fail
      values[plan.column] = conv.value
    } else if (plan.kind === 'custom') {
      const conv = convertCustom(plan, raw)
      if (!conv.ok) return fail
      custom[plan.customKey ?? plan.column] = conv.value
    } else if (plan.kind === 'owner') {
      if (raw === null || raw === undefined || raw === '') {
        values.owner_id = null
        continue
      }
      const user = typeof raw === 'string' ? ownerMap.get(normalizeSfId(raw, '005') ?? '') : undefined
      // 対応できない担当者は、そのキーを入れない（TaskApp 側の担当者のまま）
      if (user) values.owner_id = user
      else ownerUnmapped++
    } else {
      if (raw === null || raw === undefined || raw === '') {
        refs[plan.column] = null
        continue
      }
      const target = normalizeObjectSfId(plan.refObject ?? 'Account', raw)
      if (!target) return fail
      refs[plan.column] = target
    }
  }

  if (Buffer.byteLength(JSON.stringify(base), 'utf8') > BASE_MAX_BYTES) return fail
  const row: PayloadRow = { sobject, sf_id: sfId, modstamp: record.SystemModstamp, created, deleted, values, custom, refs, base }
  // jsonb に入れられない文字（NUL）が 1 つでもあると、書き込み全体が断られる
  if (JSON.stringify(row).includes('\\u0000')) return fail
  return { ok: true, row, ownerUnmapped }
}

const modMs = (value: unknown): number => (isSfDatetime(value) ? Date.parse(normalizeSfOffset(value)) : NaN)

export async function runSync(deps: SyncDeps, args: { runId: string; spaceId: string }): Promise<void> {
  const { repo } = deps
  const { runId } = args
  const token = (deps.newToken ?? randomUUID)()
  try {
    if (!(await repo.claim(runId, token))) return
    try {
      await execute(deps, { ...args, token })
    } catch (e) {
      if (e instanceof Lost) return
      if (e instanceof Stop) {
        await repo.finish(runId, token, e.counts ? { state: 'stopped', stopReason: e.reason, counts: e.counts } : { state: 'stopped', stopReason: e.reason })
        if (e.notice) await notifySafely(deps, e.notice)
      } else if (e instanceof ApplyFailed) {
        // 書き込みの関数は 1 つのトランザクション。例外なら何も残っていない（カーソルも進まないので、次の回にやり直す）
        await repo.finish(runId, token, { state: 'failed', stopReason: 'apply_failed' })
      } else if (e instanceof SfRestError) {
        await repo.finish(runId, token, { state: 'stopped', stopReason: REST_STOP[e.code] ?? 'sf_unavailable' })
      } else {
        await repo.finish(runId, token, { state: 'failed', stopReason: 'internal_error' })
      }
    }
  } catch {
    // 記録そのものに失敗した。呼び出し元（after・cron）へ投げない。残った running は心拍切れで掃除される
  }
}

async function notifySafely(deps: SyncDeps, notice: SyncStopNotice): Promise<void> {
  try {
    await deps.notifyStopped(notice)
  } catch {
    console.error('crm sf: stop notification failed', notice.spaceId)
  }
}

async function execute(deps: SyncDeps, a: { runId: string; spaceId: string; token: string }): Promise<void> {
  const { repo } = deps
  const { runId, spaceId, token } = a

  const run = await repo.readRun(runId, spaceId, token)
  if (!run) throw new Stop('run_not_found')
  if (run.mode !== 'apply') throw new Stop('mode_unsupported')
  // 開始時に固定した接続。以降は、いまの接続がこれと同じかを何度も確かめる
  const { connId, sfOrgId } = run
  if (!connId || !sfOrgId) throw new Stop('connection_changed')
  const verifyConnection = async () => {
    const now = await repo.readConnection(spaceId)
    if (!now || now.connId !== connId || now.sfOrgId !== sfOrgId) throw new Stop('connection_changed')
  }
  const beat = async () => {
    if (!(await repo.heartbeat(runId, token))) throw new Lost()
  }
  await verifyConnection()
  // SF を 1 回呼ぶたびに心拍を打つ
  const rest: SfRestDeps = {
    ...deps.rest,
    fetch: (async (...fa: Parameters<typeof fetch>) => {
      await beat()
      return deps.rest.fetch(...fa)
    }) as typeof fetch,
  }

  const settings = await repo.loadSettings(spaceId)
  if (!settings || settings.state !== 'confirmed' || !settings.approvedBy || !settings.approvedFingerprint) throw new Stop('not_confirmed')
  if (settings.direction !== 'import') throw new Stop('direction_unsupported')
  const approvedBy = settings.approvedBy

  const tokenResult = await deps.getToken(spaceId)
  if (!tokenResult.ok) throw new Stop(TOKEN_STOP[tokenResult.code] ?? 'sf_unavailable')
  const conn = { instanceUrl: tokenResult.instanceUrl, accessToken: tokenResult.accessToken }
  await verifyConnection()
  await beat()

  // 項目の計画（予行と同じ手順）
  const objects = SYNC_OBJECTS.filter((o) => settings.objects.includes(o))
  const plansByObject: Partial<Record<SyncObject, FieldPlan[]>> = {}
  for (const o of objects) {
    const defs = await repo.loadCustomDefs(spaceId, o)
    plansByObject[o] = planFields(o, settings.fieldMap[o] ?? [], defs)
  }
  const missing: Record<string, string[]> = {}
  for (const o of objects) {
    const planned = new Set((plansByObject[o] ?? []).map((p) => p.sf.toLowerCase()))
    const saved = settings.fieldMap[o] ?? []
    const describedNames = (await describeSobject(rest, conn, o)).map((f) => f.name)
    const described = new Set(describedNames.map((n) => n.toLowerCase()))
    const gone = saved.filter((n) => !planned.has(n.toLowerCase()) || !described.has(n.toLowerCase()))
    if (gone.length > 0) missing[o] = [...new Set(gone)]
    plansByObject[o] = canonicalizePlans(plansByObject[o] ?? [], describedNames)
  }
  if (Object.keys(missing).length > 0) throw new Stop('field_missing', { missingFields: missing })

  // 対応表と指紋を作り直す。承認した指紋と違えば、書かずに止める（承認のあとで、カスタム項目の定義などが変わった）
  const resolved = resolveMapAndFingerprint({
    sfOrgId,
    direction: settings.direction,
    conflictWinner: settings.conflictWinner,
    objects,
    plansByObject,
  })
  if (!resolved.ok) throw new Stop(resolved.reason)
  if (resolved.fingerprint !== settings.approvedFingerprint) {
    throw new Stop('fingerprint_mismatch', undefined, { runId, spaceId, orgId: settings.orgId, reason: 'fingerprint_mismatch', approvedBy })
  }
  await verifyConnection()

  // 担当者の自動対応（メールはメモリの中だけ）。担当者の項目を選んでいなければ読まない
  const needsOwners = objects.some((o) => (plansByObject[o] ?? []).some((p) => p.kind === 'owner'))
  let ownerMap: ReadonlyMap<string, string> = new Map()
  if (needsOwners) {
    const [sfUsers, members] = await Promise.all([queryActiveUsers(rest, conn), repo.loadMemberEmails(spaceId)])
    ownerMap = autoMapUsers(sfUsers, members).map
  }
  await verifyConnection()
  await beat()

  // カーソルの形は、SOQL に入れる前に確かめる
  for (const o of objects) {
    const cursor = settings.cursors[o]
    if (cursor !== undefined && parseSyncCursor(cursor) === null) throw new Stop('cursor_invalid')
  }

  // 読む。1 回に合計 2,000 行まで（読み直しの分を先に確保し、残りを取引先 → 責任者の順に差分へ回す）
  const records = new Map<string, { sobject: SyncObject; record: SfRecord }>()
  const keep = (sobject: SyncObject, record: SfRecord) => {
    const id = normalizeObjectSfId(sobject, record.Id)
    // 形の合わない ID は、変換の段階で数える（キーは元の文字列）
    const key = `${sobject}:${id ?? String(record.Id)}`
    const have = records.get(key)
    if (!have || !(modMs(have.record.SystemModstamp) > modMs(record.SystemModstamp))) records.set(key, { sobject, record })
  }
  const reread: Partial<Record<SyncObject, string[]>> = {}
  for (const o of objects) {
    const fields = (plansByObject[o] ?? []).map((p) => p.sf)
    const ids = (settings.retryIds[o] ?? []).filter((x) => typeof x === 'string')
    reread[o] = ids
    const valid = [...new Set(ids)].filter((x) => /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/.test(x))
    for (let i = 0; i < valid.length; i += REREAD_CHUNK) {
      const out = await queryByIds(rest, conn, { sobject: o, fields, ids: valid.slice(i, i + REREAD_CHUNK) })
      for (const r of out.records) keep(o, r)
    }
  }
  const cursors: Partial<Record<SyncObject, string>> = {}
  for (const o of objects) {
    const remaining = MAX_ROWS - records.size
    if (remaining <= 0) continue
    const fields = (plansByObject[o] ?? []).map((p) => p.sf)
    const out = await queryDelta(rest, conn, { sobject: o, fields, cursor: settings.cursors[o] ?? null, limit: remaining })
    // SF は SystemModstamp, Id 順に返すので、形の正しい最後の行が読み終えた位置
    let last: string | null = null
    for (const r of out.records) {
      keep(o, r)
      if (isSfDatetime(r.SystemModstamp) && typeof r.Id === 'string' && parseSyncCursor(formatSyncCursor(r.SystemModstamp, r.Id)) !== null) {
        last = formatSyncCursor(r.SystemModstamp, r.Id)
      }
    }
    if (last !== null) cursors[o] = last
  }
  // カーソルの手前も読み直す（SF 側でコミットが遅れ、カーソルより前の時刻で見えるようになった行を取りこぼさない）。
  // 差分のあとに、残りの枠の中だけで読む。カーソルは動かさない。取り込み済みの行は書き込み側が書き換えず、安全弁にも数えない
  for (const o of objects) {
    const cursor = settings.cursors[o]
    if (cursor === undefined) continue
    const remaining = Math.min(MAX_WINDOW_ROWS, MAX_ROWS - records.size)
    if (remaining <= 0) continue
    const fields = (plansByObject[o] ?? []).map((p) => p.sf)
    const out = await queryWindow(rest, conn, { sobject: o, fields, cursor, limit: remaining })
    for (const r of out.records) keep(o, r)
  }
  await verifyConnection()
  await beat()

  // 変換
  const rows: PayloadRow[] = []
  let unconvertible = 0
  for (const { sobject, record } of records.values()) {
    const conv = toPayloadRow(sobject, record, plansByObject[sobject] ?? [], ownerMap)
    if (conv.ok) rows.push(conv.row)
    else unconvertible++
  }

  const payload = {
    fingerprint: settings.approvedFingerprint,
    sf_org_id: sfOrgId,
    conn_id: connId,
    cursors,
    reread,
    rows,
  }
  let result: ApplyResult
  try {
    result = await repo.apply({ actorUserId: approvedBy, runId, token, payload })
  } catch {
    throw new ApplyFailed()
  }
  if (result.status === 'stopped') {
    // run・設定は DB が書いた。通知だけ送る
    if (result.reason && NOTIFIED_STOP_REASONS.has(result.reason)) {
      await notifySafely(deps, { runId, spaceId, orgId: settings.orgId, reason: result.reason, approvedBy })
    }
    return
  }
  if (unconvertible > 0) {
    try {
      await repo.mergeCounts(runId, token, { ...result.counts, unconvertible })
    } catch {
      // 件数の追記に失敗しても、同期そのものは終わっている
    }
  }
}

// ---------------------------------------------------------------------------
// supabase 版（service role）。run の更新は claim_token が合うものだけ。データの表には書かない（書くのは crm_sf_apply）
// ---------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

export function supabaseSyncRepo(db: SupabaseClient, makeApplyClient: (actorUserId: string) => SupabaseClient): SyncRepo {
  const runs = () => db.from('crm_sf_sync_runs')
  const dry = supabaseDryRunRepo(db)
  return {
    readConnection: dry.readConnection,
    loadCustomDefs: dry.loadCustomDefs,
    loadMemberEmails: dry.loadMemberEmails,
    async claim(runId, token) {
      const { data, error } = await db.rpc('crm_sf_claim_run', { p_run: runId, p_token: token })
      if (error) return false
      return data === true
    },
    async readRun(runId, spaceId, token) {
      const { data, error } = await runs().select('mode, conn_id, sf_org_id').eq('id', runId).eq('space_id', spaceId).eq('claim_token', token)
      if (error) throw new Error('read_run_failed')
      const row = data?.[0] as { mode: string; conn_id: string | null; sf_org_id: string | null } | undefined
      if (!row) return null
      return { mode: row.mode === 'dry' ? 'dry' : 'apply', connId: row.conn_id ?? null, sfOrgId: row.sf_org_id ?? null }
    },
    async heartbeat(runId, token) {
      const { data, error } = await runs()
        .update({ heartbeat_at: localTimestamp() })
        .eq('id', runId)
        .eq('claim_token', token)
        .eq('state', 'running')
        .select('id')
      // 通信の失敗では止めない（行が running でないと分かったときだけ false）
      if (error) return true
      return (data?.length ?? 0) > 0
    },
    async finish(runId, token, patch) {
      const now = localTimestamp()
      const row: Record<string, unknown> = { state: patch.state, finished_at: now, heartbeat_at: now, stop_reason: patch.stopReason }
      if (patch.counts) row.counts = patch.counts
      // running の行だけに効かせる。心拍切れで abandoned にされたあと・DB が done にしたあとに、遅れて戻った処理が上書きしない
      await runs().update(row).eq('id', runId).eq('claim_token', token).eq('state', 'running')
    },
    async mergeCounts(runId, token, counts) {
      await runs().update({ counts }).eq('id', runId).eq('claim_token', token).eq('state', 'done')
    },
    async loadSettings(spaceId) {
      const { data, error } = await db
        .from('crm_sf_sync_settings')
        .select('org_id, state, direction, objects, field_map, conflict_winner, approved_by, approved_fingerprint, cursors, retry_ids')
        .eq('space_id', spaceId)
      if (error) throw new Error('load_settings_failed')
      const row = data?.[0] as Record<string, unknown> | undefined
      if (!row) return null
      const cursors: Partial<Record<SyncObject, string>> = {}
      const retryIds: Partial<Record<SyncObject, string[]>> = {}
      for (const o of SYNC_OBJECTS) {
        const c = isObject(row.cursors) ? row.cursors[o] : undefined
        if (typeof c === 'string') cursors[o] = c
        const r = isObject(row.retry_ids) ? row.retry_ids[o] : undefined
        if (Array.isArray(r)) retryIds[o] = r.filter((x): x is string => typeof x === 'string')
      }
      return {
        orgId: row.org_id as string,
        state: row.state as SyncSettings['state'],
        direction: row.direction as SyncSettings['direction'],
        objects: Array.isArray(row.objects) ? (row.objects as SyncObject[]) : [],
        fieldMap: isObject(row.field_map) ? (row.field_map as SyncSettings['fieldMap']) : {},
        conflictWinner: row.conflict_winner as SyncSettings['conflictWinner'],
        approvedBy: typeof row.approved_by === 'string' ? row.approved_by : null,
        approvedFingerprint: typeof row.approved_fingerprint === 'string' ? row.approved_fingerprint : null,
        cursors,
        retryIds,
      }
    },
    async apply({ actorUserId, runId, token, payload }) {
      // トークンは claim で受け取ったもの。空のまま呼ぶと DB が 22023 で断るので、呼ばない
      if (!token) throw new Error('apply_failed')
      // 実行者（x-agentpm-actor-id）は、確定した人。DB 側が approved_by と照合する（送り直しの結果も、書いたときと同じ実行者にだけ返る）
      const { data, error } = await makeApplyClient(actorUserId).rpc('crm_sf_apply', { p_run: runId, p_token: token, p_payload: payload })
      if (error || !isObject(data) || (data.status !== 'done' && data.status !== 'stopped')) throw new Error('apply_failed')
      return {
        status: data.status,
        ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
        counts: isObject(data.counts) ? data.counts : {},
      }
    },
  }
}
