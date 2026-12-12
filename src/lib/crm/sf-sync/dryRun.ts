/**
 * 予行（dry run）。SF を読み、ローカルと比べて件数だけを crm_sf_sync_runs に残す。
 *
 * 守ること（裁定: .claude/handoffs/crm/pr21-sf-import-decision.md の 21a）
 * - 書くのは crm_sf_sync_runs の update だけ。crm_ のデータの行（取引先・責任者など）と、そのデータ行の change_log は一切書かない
 *   （runs 自身の change_log は、状態・結果の変化だけが残り、心拍は残らない。DB のトリガーで絞っている）
 *   （`DryRunRepo` に書き込み口を run の更新しか持たせていない。supabase 版は spy のテストで固定）。
 * - mode が dry 以外・向きが取り込み以外は動かさない（21a は取り込みの予行だけ）。
 * - 結果にメール・名前などの値を入れない（件数・項目名・理由コードだけ）。
 * - 想定外のエラーは failed / internal_error で終える。メッセージは記録しない（接続の情報が入りうる）。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { mapWithConcurrency, EMAIL_LOOKUP_CONCURRENCY } from '@/lib/admin/concurrency'
import type { AccessTokenResult } from '@/lib/crm/sf/tokenStore'
import { localTimestamp } from '@/lib/crm/time'
import { diffObject, sumDiffs, MAX_ROWS, type LocalRow, type ObjectDiff } from './diff'
import { canonicalizePlans, planFields, type CustomFieldDefRow, type FieldPlan } from './fields'
import { normalizeObjectSfId, SYNC_OBJECTS, type SyncObject } from './ids'
import { countRecords, describeSobject, queryActiveUsers, queryRecords, SfRestError, type SfRestDeps } from './rest'
import { resolveMapAndFingerprint, SF_LOGIC_VERSION } from './resolvedMap'
import { autoMapUsers, type MemberEmail } from './userMap'

export type SettingsRow = {
  direction: 'import' | 'export' | 'both'
  objects: SyncObject[]
  fieldMap: Partial<Record<SyncObject, string[]>>
  conflictWinner: 'salesforce' | 'taskapp'
}

export type FinishPatch = {
  state: 'done' | 'stopped' | 'failed'
  stopReason?: string | null
  counts?: Record<string, unknown>
  fingerprint?: string
  sfOrgId?: string
  /** 予行が解決した対応表（確定でそのまま approved_map になる） */
  resolvedMap?: unknown
  /** 予行の作りの版（SF_LOGIC_VERSION。DB の crm_sf_logic_version() と合わないと確定できない） */
  logicVersion?: number
}

/** 予行が使う口。書けるのは run の行だけ */
export interface DryRunRepo {
  /**
   * queued → running にして、mode と、開始時に run の行へ固定した接続（conn_id・sf_org_id）を返す。他が先に取っていたら null。
   * 固定した値は、切断・再接続で組織が入れ替わっても取り違えないための基準
   */
  claimRun(runId: string): Promise<{ mode: 'dry' | 'apply'; connId: string | null; sfOrgId: string | null } | null>
  /** 心拍を打つ。true = まだ running（続けてよい）。false = 行が running でなくなっている（心拍切れで abandoned にされた） */
  heartbeat(runId: string): Promise<boolean>
  finish(runId: string, patch: FinishPatch): Promise<void>
  loadSettings(spaceId: string): Promise<SettingsRow | null>
  /** いまの接続（無ければ null）。固定した接続と同じかを確かめるために、何度も読む */
  readConnection(spaceId: string): Promise<{ connId: string; sfOrgId: string } | null>
  loadCustomDefs(spaceId: string, sobject: SyncObject): Promise<CustomFieldDefRow[]>
  loadLocalRows(spaceId: string, sobject: SyncObject, columns: readonly string[]): Promise<LocalRow[]>
  /** いまの組織で結ばれている（削除されていない）行の local_id。「CSV で入れた行」と区別するために読む */
  loadLinkedLocalIds(spaceId: string, sfOrgId: string, sobject: SyncObject, opts?: { includeDeleted?: boolean }): Promise<Set<string>>
  /** 担当者の自動対応用。メールはメモリの中だけで使う */
  loadMemberEmails(spaceId: string): Promise<MemberEmail[]>
}

export type DryRunDeps = {
  repo: DryRunRepo
  getToken: (spaceId: string) => Promise<AccessTokenResult>
  rest: SfRestDeps
}

/** 心拍切れで abandoned にされた。結果を書かずに黙って止める（書いても running の行が無いので 0 件になる） */
class Lost extends Error {}

class Stop extends Error {
  constructor(
    readonly reason: string,
    /** 止まった理由に添える、値を含まない情報（項目名など） */
    readonly counts?: Record<string, unknown>,
  ) {
    super(reason)
  }
}

export const TOKEN_STOP: Record<string, string> = {
  not_connected: 'not_connected',
  needs_reauth: 'needs_reauth',
  temporary: 'sf_unavailable',
  config_error: 'config_error',
}

export const REST_STOP: Record<string, string> = {
  unauthorized: 'sf_unauthorized',
  forbidden: 'sf_forbidden',
  rate_limited: 'sf_rate_limited',
  server: 'sf_unavailable',
  redirect: 'sf_unavailable',
  timeout: 'sf_unavailable',
  network: 'sf_unavailable',
  bad_response: 'sf_bad_response',
}

function localColumns(plans: readonly FieldPlan[]): string[] {
  return [...new Set(plans.filter((p) => p.kind !== 'custom').map((p) => p.column))]
}

/**
 * 読む行数の配分。総数の少ない側から順に、残りを「まだ決めていない数」で割った枠と総数の小さいほうを取り、
 * 余りをあとの側へ回す（取引先 2,500・責任者 50 なら 1,950 + 50）。総数が 0 の側は 0（明細は読まず、枠は全部もう一方へ）
 */
export function allocateRowLimits(totals: readonly number[], max: number): number[] {
  const limits = totals.map(() => 0)
  let budget = max
  const order = totals.map((t, i) => i).sort((a, b) => totals[a] - totals[b])
  for (const [k, i] of order.entries()) {
    const share = Math.floor(budget / (order.length - k))
    limits[i] = Math.max(0, Math.min(share, Math.floor(totals[i])))
    budget = Math.max(0, budget - limits[i])
  }
  return limits
}

export async function runDryRun(deps: DryRunDeps, args: { runId: string; spaceId: string }): Promise<void> {
  const { repo } = deps
  const { runId, spaceId } = args
  try {
    const claimed = await repo.claimRun(runId)
    if (!claimed) return
    try {
      if (claimed.mode !== 'dry') throw new Stop('mode_unsupported')
      await execute(deps, runId, spaceId, claimed)
    } catch (e) {
      if (e instanceof Lost) return
      if (e instanceof Stop) {
        await repo.finish(runId, e.counts ? { state: 'stopped', stopReason: e.reason, counts: e.counts } : { state: 'stopped', stopReason: e.reason })
      } else if (e instanceof SfRestError) {
        await repo.finish(runId, { state: 'stopped', stopReason: REST_STOP[e.code] ?? 'sf_unavailable' })
      } else {
        await repo.finish(runId, { state: 'failed', stopReason: 'internal_error' })
      }
    }
  } catch {
    // 記録そのものに失敗した。呼び出し元（after）へ投げない。残った running は心拍切れで掃除される（21b）
  }
}

async function execute(
  deps: DryRunDeps,
  runId: string,
  spaceId: string,
  claimed: { connId: string | null; sfOrgId: string | null },
): Promise<void> {
  const { repo } = deps
  // 開始時に固定した接続。以降はいまの接続がこれと同じかを、SF を読む前後と完了の直前に確かめる
  const { connId, sfOrgId } = claimed
  if (!connId || !sfOrgId) throw new Stop('connection_changed')
  const verifyConnection = async () => {
    const now = await repo.readConnection(spaceId)
    if (!now || now.connId !== connId || now.sfOrgId !== sfOrgId) throw new Stop('connection_changed')
  }
  await verifyConnection()
  const beat = async () => {
    if (!(await repo.heartbeat(runId))) throw new Lost()
  }
  // SF を 1 回呼ぶたびに心拍を打つ（60 秒の実行枠の中で長く読む間も、生きている印を残す）
  const rest: SfRestDeps = {
    ...deps.rest,
    fetch: (async (...args: Parameters<typeof fetch>) => {
      await beat()
      return deps.rest.fetch(...args)
    }) as typeof fetch,
  }

  const settings = await repo.loadSettings(spaceId)
  if (!settings) throw new Stop('no_settings')
  if (settings.direction !== 'import') throw new Stop('direction_unsupported')

  const token = await deps.getToken(spaceId)
  if (!token.ok) throw new Stop(TOKEN_STOP[token.code] ?? 'sf_unavailable')
  const conn = { instanceUrl: token.instanceUrl, accessToken: token.accessToken }
  // トークンは「いまの接続」のもの。固定した接続のままかを、トークンを使う前に確かめる
  await verifyConnection()
  await beat()

  const objects = SYNC_OBJECTS.filter((o) => settings.objects.includes(o))
  const plansByObject: Partial<Record<SyncObject, FieldPlan[]>> = {}
  for (const o of objects) {
    const defs = await repo.loadCustomDefs(spaceId, o)
    plansByObject[o] = planFields(o, settings.fieldMap[o] ?? [], defs)
  }

  // 保存した項目が解決できるか。TaskApp 側（標準の対応・カスタム項目の定義）と Salesforce の describe の両方で確かめ、
  // 1 つでも解決できなければ、黙って外して続けずに止める（外すと、比べる範囲と指紋が実際の設定とずれる）
  const missing: Record<string, string[]> = {}
  for (const o of objects) {
    const planned = new Set((plansByObject[o] ?? []).map((p) => p.sf.toLowerCase()))
    const saved = settings.fieldMap[o] ?? []
    const describedNames = (await describeSobject(rest, conn, o)).map((f) => f.name)
    const described = new Set(describedNames.map((n) => n.toLowerCase()))
    const gone = saved.filter((n) => !planned.has(n.toLowerCase()) || !described.has(n.toLowerCase()))
    if (gone.length > 0) missing[o] = [...new Set(gone)]
    // 以降（SOQL の SELECT・値の取り出し・指紋）は、describe の正規の API 名で揃える
    plansByObject[o] = canonicalizePlans(plansByObject[o] ?? [], describedNames)
  }
  if (Object.keys(missing).length > 0) throw new Stop('field_missing', { missingFields: missing })
  // 対応表と指紋は、明細を読む前に作る（DB の一覧に無い列を選んでいたら、ここで止める）
  const resolved = resolveMapAndFingerprint({
    sfOrgId,
    direction: settings.direction,
    conflictWinner: settings.conflictWinner,
    objects,
    plansByObject,
  })
  if (!resolved.ok) throw new Stop(resolved.reason)
  await verifyConnection()

  // 担当者の自動対応（メールはメモリだけ）
  const [sfUsers, members] = await Promise.all([queryActiveUsers(rest, conn), repo.loadMemberEmails(spaceId)])
  const users = autoMapUsers(sfUsers, members)
  await verifyConnection()
  await beat()

  // 参照の先になる取引先（責任者だけを選んでも、取引先の結びを調べるために読む）。
  // 本番（crm_sf_apply）と同じ候補にする: 同じ SF 組織の crm_sf_links に結ばれた取引先（削除の印があっても）と、今回届く取引先だけ。
  // CSV で sf_id を入れただけの未リンクの行は、届いたときに本番がその行に結ぶので、「今回届く取引先」の側で数える
  const localAccounts = await repo.loadLocalRows(spaceId, 'Account', localColumns(plansByObject.Account ?? []))
  const refLinkedIds = await repo.loadLinkedLocalIds(spaceId, sfOrgId, 'Account', { includeDeleted: true })
  const refsLocal = new Map<string, string>()
  for (const row of localAccounts) {
    if (!refLinkedIds.has(row.id)) continue
    const id18 = normalizeObjectSfId('Account', row.sf_id)
    if (id18) refsLocal.set(id18, row.id)
  }

  const diffs: Partial<Record<SyncObject, ObjectDiff>> = {}
  let incomingAccounts = new Set<string>()
  // 読む行数は全体で MAX_ROWS。先に全オブジェクトの総数を取り、少ない側の余りをもう一方に回す（allocateRowLimits）
  const totals = await Promise.all(objects.map((o) => countRecords(rest, conn, o)))
  await verifyConnection()
  await beat()
  const limits = allocateRowLimits(totals, MAX_ROWS)
  for (const [i, o] of objects.entries()) {
    const plans = plansByObject[o] ?? []
    const total = totals[i]
    // 総数が 0 なら明細は読まない（LIMIT 0 の問い合わせも出さない）
    const read =
      limits[i] > 0
        ? await queryRecords(rest, conn, { sobject: o, fields: plans.map((p) => p.sf), limit: limits[i] })
        : { records: [], truncated: false }
    const localRows = o === 'Account' ? localAccounts : await repo.loadLocalRows(spaceId, o, localColumns(plans))
    const linkedLocalIds = await repo.loadLinkedLocalIds(spaceId, sfOrgId, o)
    if (o === 'Account') {
      incomingAccounts = new Set(
        read.records
          .filter((r) => r.IsDeleted !== true)
          .map((r) => normalizeObjectSfId('Account', r.Id))
          .filter((id): id is string => id !== null && !refsLocal.has(id)),
      )
    }
    diffs[o] = diffObject({
      sobject: o,
      plans,
      sfRecords: read.records,
      localRows,
      linkedLocalIds, // links にある行は同期で結んだ行。sf_id だけある行を「CSV で入れた行」として数える
      ownerMap: users.map,
      refs: { local: refsLocal, incoming: incomingAccounts },
      sfTotal: total,
      truncated: read.truncated || total > read.records.length,
    })
    await verifyConnection()
    await beat()
  }

  const summary = sumDiffs(diffs)
  // 指紋は、解決できた対応から作る（保存した綴りでなく、実際に比べた項目の、describe の正規の API 名と、対応表）。同期（sync.ts）も同じ関数で作り直す
  // 完了の直前にもう一度。ここで違えば、旧組織の結果を新しい組織のものとして残さない
  await verifyConnection()
  await repo.finish(runId, {
    state: 'done',
    stopReason: null,
    fingerprint: resolved.fingerprint,
    sfOrgId,
    resolvedMap: resolved.map,
    logicVersion: SF_LOGIC_VERSION,
    counts: {
      mode: 'dry',
      ...summary,
      users: { matched: users.matched, unmatchedSf: users.unmatchedSf, unmatchedMembers: users.unmatchedMembers, ambiguous: users.ambiguous },
    },
  })
}

// ---------------------------------------------------------------------------
// supabase 版（service role）。書くのは crm_sf_sync_runs の update だけ
// ---------------------------------------------------------------------------

const PAGE = 1000
const MAX_LOCAL_ROWS = 100_000

export function supabaseDryRunRepo(db: SupabaseClient): DryRunRepo {
  const runs = () => db.from('crm_sf_sync_runs')
  return {
    async claimRun(runId) {
      const now = localTimestamp()
      const { data, error } = await runs()
        .update({ state: 'running', started_at: now, heartbeat_at: now })
        .eq('id', runId)
        .eq('state', 'queued')
        .select('mode, conn_id, sf_org_id')
      if (error || !data || data.length === 0) return null
      const row = data[0] as { mode: string; conn_id: string | null; sf_org_id: string | null }
      return { mode: row.mode === 'dry' ? 'dry' : 'apply', connId: row.conn_id ?? null, sfOrgId: row.sf_org_id ?? null }
    },
    async heartbeat(runId) {
      const { data, error } = await runs().update({ heartbeat_at: localTimestamp() }).eq('id', runId).eq('state', 'running').select('id')
      // 通信の失敗では止めない（行が running でないと分かったときだけ false）
      if (error) return true
      return (data?.length ?? 0) > 0
    },
    async finish(runId, patch) {
      const now = localTimestamp()
      const row: Record<string, unknown> = { state: patch.state, finished_at: now, heartbeat_at: now, stop_reason: patch.stopReason ?? null }
      if (patch.counts) row.counts = patch.counts
      if (patch.fingerprint) row.fingerprint = patch.fingerprint
      if (patch.sfOrgId) row.sf_org_id = patch.sfOrgId
      if (patch.resolvedMap !== undefined) row.resolved_map = patch.resolvedMap
      if (patch.logicVersion !== undefined) row.logic_version = patch.logicVersion
      // running の行だけに効かせる。心拍切れで abandoned にされたあとに、遅れて戻った処理が上書きしない
      await runs().update(row).eq('id', runId).eq('state', 'running')
    },
    async loadSettings(spaceId) {
      const { data, error } = await db
        .from('crm_sf_sync_settings')
        .select('direction, objects, field_map, conflict_winner')
        .eq('space_id', spaceId)
      if (error) throw new Error('load_settings_failed')
      const row = (data?.[0] ?? null) as { direction: SettingsRow['direction']; objects: SyncObject[]; field_map: SettingsRow['fieldMap']; conflict_winner: SettingsRow['conflictWinner'] } | null
      return row ? { direction: row.direction, objects: row.objects, fieldMap: row.field_map ?? {}, conflictWinner: row.conflict_winner } : null
    },
    async readConnection(spaceId) {
      const { data, error } = await db.from('crm_sf_connections').select('conn_id, sf_org_id').eq('space_id', spaceId)
      if (error) throw new Error('read_connection_failed')
      const row = data?.[0] as { conn_id?: string; sf_org_id?: string } | undefined
      return row?.conn_id && row.sf_org_id ? { connId: row.conn_id, sfOrgId: row.sf_org_id } : null
    },
    async loadCustomDefs(spaceId, sobject) {
      const { data, error } = await db
        .from('crm_custom_field_defs')
        .select('id, api_name, label, data_type, picklist_values, sort_order')
        .eq('space_id', spaceId)
        .eq('sobject', sobject)
      if (error) throw new Error('load_defs_failed')
      return (data ?? []) as CustomFieldDefRow[]
    },
    async loadLinkedLocalIds(spaceId, sfOrgId, sobject, opts) {
      const out = new Set<string>()
      for (let from = 0; from < MAX_LOCAL_ROWS; from += PAGE) {
        let q = db.from('crm_sf_links').select('local_id').eq('space_id', spaceId).eq('sf_org_id', sfOrgId).eq('sobject', sobject)
        if (!opts?.includeDeleted) q = q.eq('sf_deleted', false)
        const { data, error } = await q.order('local_id', { ascending: true }).range(from, from + PAGE - 1)
        if (error) throw new Error('load_links_failed')
        const rows = (data ?? []) as Array<{ local_id: string }>
        for (const r of rows) out.add(r.local_id)
        if (rows.length < PAGE) return out
      }
      throw new Stop('too_many_local_rows')
    },
    async loadLocalRows(spaceId, sobject, columns) {
      const table = sobject === 'Account' ? 'crm_accounts' : 'crm_contacts'
      const select = ['id', 'sf_id', 'custom_fields', ...columns.filter((c) => c !== 'id' && c !== 'sf_id' && c !== 'custom_fields')].join(', ')
      const out: LocalRow[] = []
      for (let from = 0; from < MAX_LOCAL_ROWS; from += PAGE) {
        const { data, error } = await db.from(table).select(select).eq('space_id', spaceId).order('id', { ascending: true }).range(from, from + PAGE - 1)
        if (error) throw new Error('load_rows_failed')
        const rows = (data ?? []) as unknown as LocalRow[]
        out.push(...rows)
        if (rows.length < PAGE) return out
      }
      throw new Stop('too_many_local_rows')
    },
    async loadMemberEmails(spaceId) {
      const { data, error } = await db.from('crm_space_access').select('user_id').eq('space_id', spaceId)
      if (error) throw new Error('load_members_failed')
      const ids = ((data ?? []) as Array<{ user_id: string }>).map((r) => r.user_id)
      const found = await mapWithConcurrency(ids, EMAIL_LOOKUP_CONCURRENCY, async (userId): Promise<MemberEmail> => {
        const res = await db.auth.admin.getUserById(userId)
        return { userId, email: res.data?.user?.email ?? null }
      })
      return found
    },
  }
}
