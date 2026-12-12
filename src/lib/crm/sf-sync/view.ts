/**
 * 設定画面で使う、画面と通信から独立した部品（PR21a）。
 * 設定の既定値・チェックの切り替え・予行の結果の読み取り・止まった理由の文言。
 * React・Next.js・ブラウザに依存しない。
 */
import type { CatalogField } from './fields'
import { SYNC_OBJECTS, type SyncObject } from './ids'
import { QUEUED_ABANDON_MS, STALE_MS } from './runs'

export type SyncSettingsView = {
  direction: 'import'
  objects: SyncObject[]
  fieldMap: Partial<Record<SyncObject, string[]>>
  conflictWinner: 'salesforce' | 'taskapp'
}

export type FieldCatalogs = Partial<Record<SyncObject, readonly CatalogField[]>>

const REQUIRED: Readonly<Record<SyncObject, string>> = { Account: 'Name', Contact: 'LastName' }

function defaultFields(sobject: SyncObject, catalogs: FieldCatalogs | null): string[] {
  const list = catalogs?.[sobject]
  if (!list) return [REQUIRED[sobject]]
  const names = list.filter((c) => c.selectable && c.defaultSelected).map((c) => c.name)
  return names.includes(REQUIRED[sobject]) ? names : [REQUIRED[sobject], ...names]
}

export function defaultSettings(catalogs: FieldCatalogs | null): SyncSettingsView {
  return {
    direction: 'import',
    objects: [...SYNC_OBJECTS],
    fieldMap: Object.fromEntries(SYNC_OBJECTS.map((o) => [o, defaultFields(o, catalogs)])),
    conflictWinner: 'salesforce',
  }
}

/** 対象（取引先・責任者）の入り切り。最後の 1 つは外せない（同じ値を返す）。足すときは既定の項目をつける */
export function toggleObject(s: SyncSettingsView, sobject: SyncObject, catalogs: FieldCatalogs | null): SyncSettingsView {
  if (s.objects.includes(sobject)) {
    if (s.objects.length <= 1) return s
    const { [sobject]: _removed, ...rest } = s.fieldMap
    void _removed
    return { ...s, objects: s.objects.filter((o) => o !== sobject), fieldMap: rest }
  }
  return {
    ...s,
    objects: SYNC_OBJECTS.filter((o) => o === sobject || s.objects.includes(o)),
    fieldMap: { ...s.fieldMap, [sobject]: defaultFields(sobject, catalogs) },
  }
}

/** 項目の入り切り。必須・選べない・知らない項目・選んでいない対象の項目は変えない（同じ値を返す） */
export function toggleField(
  s: SyncSettingsView,
  sobject: SyncObject,
  field: string,
  catalogs: FieldCatalogs | null,
): SyncSettingsView {
  if (!s.objects.includes(sobject)) return s
  const entry = catalogs?.[sobject]?.find((c) => c.name.toLowerCase() === field.toLowerCase())
  if (!entry || !entry.selectable || entry.required) return s
  const current = s.fieldMap[sobject] ?? [REQUIRED[sobject]]
  const has = (name: string) => current.some((n) => n.toLowerCase() === name.toLowerCase())
  // 予行と同じく大文字小文字を区別しない。結果は一覧（describe）の正規の名前で書く
  const next = has(entry.name)
    ? current.filter((n) => n.toLowerCase() !== entry.name.toLowerCase())
    : (catalogs?.[sobject] ?? []).map((c) => c.name).filter((n) => n === entry.name || has(n))
  return { ...s, fieldMap: { ...s.fieldMap, [sobject]: next } }
}

/** 項目を選んでいるか。予行と同じく大文字小文字を区別しない（保存が industry でも Industry の行はチェック済み） */
export function isFieldSelected(s: SyncSettingsView, sobject: SyncObject, field: string): boolean {
  const lower = field.toLowerCase()
  return (s.fieldMap[sobject] ?? []).some((n) => n.toLowerCase() === lower)
}

// ---------------------------------------------------------------------------
// 予行の結果
// ---------------------------------------------------------------------------

export type DryObjectCounts = {
  sfTotal: number
  checked: number
  truncated: boolean
  create: number
  rewrite: number
  csvRewrite: number
  same: number
  deleted: number
  unmappable: number
  ownerUnmapped: number
  unresolvedRefs: number
}

export type DryUsers = { matched: number; unmatchedSf: number; unmatchedMembers: number; ambiguous: number }

export type DrySample = { object: SyncObject; sfId: string | null; kind: 'create' | 'rewrite' | 'unmappable'; fields: string[]; reason: string | null }

export type DryResult = {
  total: DryObjectCounts
  byObject: Partial<Record<SyncObject, DryObjectCounts>>
  users: DryUsers | null
  samples: DrySample[]
}

const NUMBER_KEYS = ['sfTotal', 'checked', 'create', 'rewrite', 'csvRewrite', 'same', 'deleted', 'unmappable', 'ownerUnmapped', 'unresolvedRefs'] as const

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function readCounts(v: unknown): DryObjectCounts | null {
  if (!isRecord(v) || typeof v.truncated !== 'boolean') return null
  const out: Partial<DryObjectCounts> = { truncated: v.truncated }
  for (const k of NUMBER_KEYS) {
    const n = v[k]
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null
    out[k] = n
  }
  return out as DryObjectCounts
}

/** crm_sf_sync_runs.counts（予行）を、画面に出す形にする。決まった数字と名前だけを拾い、形が違えば null */
export function parseDryCounts(counts: unknown): DryResult | null {
  if (!isRecord(counts)) return null
  const total = readCounts(counts)
  if (!total) return null

  const byObject: Partial<Record<SyncObject, DryObjectCounts>> = {}
  if (isRecord(counts.byObject)) {
    for (const o of SYNC_OBJECTS) {
      const c = readCounts(counts.byObject[o])
      if (c) byObject[o] = c
    }
  }

  let users: DryUsers | null = null
  if (isRecord(counts.users)) {
    const u = counts.users
    const keys = ['matched', 'unmatchedSf', 'unmatchedMembers', 'ambiguous'] as const
    if (keys.every((k) => typeof u[k] === 'number')) {
      users = { matched: u.matched as number, unmatchedSf: u.unmatchedSf as number, unmatchedMembers: u.unmatchedMembers as number, ambiguous: u.ambiguous as number }
    }
  }

  const samples: DrySample[] = []
  if (Array.isArray(counts.samples)) {
    for (const s of counts.samples) {
      if (!isRecord(s)) continue
      const object = SYNC_OBJECTS.find((o) => o === s.object)
      if (!object) continue
      if (s.kind !== 'create' && s.kind !== 'rewrite' && s.kind !== 'unmappable') continue
      samples.push({
        object,
        // 18 桁の英数字だけ通す。それ以外（古い記録に残った元の文字列など）は出さない
        sfId: typeof s.sfId === 'string' && /^[A-Za-z0-9]{18}$/.test(s.sfId) ? s.sfId : null,
        kind: s.kind,
        fields: Array.isArray(s.fields) ? s.fields.filter((x): x is string => typeof x === 'string') : [],
        reason: typeof s.reason === 'string' ? s.reason : null,
      })
    }
  }
  return { total, byObject, users, samples }
}

const STOP_TEXT: Record<string, string> = {
  no_settings: '設定が保存されていないため、予行を始められませんでした。',
  direction_unsupported: 'この向きの予行にはまだ対応していません。',
  mode_unsupported: 'この実行にはまだ対応していません。',
  not_connected: 'Salesforce につながっていないため、止まりました。',
  needs_reauth: 'Salesforce への接続が切れています。つなぎ直してから、もう一度予行を実行してください。',
  sf_unavailable: 'Salesforce に一時的につながらず、止まりました。少し待ってからもう一度実行してください。',
  config_error: 'Salesforce との接続の設定に問題があり、止まりました。管理者に連絡してください。',
  sf_unauthorized: 'Salesforce に認証されず、止まりました。つなぎ直してから、もう一度実行してください。',
  sf_forbidden: 'Salesforce の権限が足りず、読み取れませんでした。接続したユーザーの権限を確認してください。',
  sf_rate_limited: 'Salesforce の API の上限に達したため、止まりました。時間を置いてからもう一度実行してください。',
  sf_bad_response: 'Salesforce から想定外の応答があり、止まりました。',
  too_many_local_rows: 'TaskApp 側の件数が 10 万件を超えているため、予行できません。',
  connection_changed: '予行の途中で Salesforce の接続が変わった（切断・つなぎ直し）ため、結果を残さず止めました。もう一度実行してください。',
  field_missing: '保存した項目のうち、Salesforce または TaskApp で見つからないものがあるため、予行を止めました。項目を選び直してから、もう一度実行してください。',
  heartbeat_lost: '途中で止まったため、打ち切りました。もう一度実行してください。',
  internal_error: '予行の途中で問題が起き、止まりました。もう一度実行してください。',
}

/** field_missing で止まった実行の counts から、見つからなかった項目名を取り出す（API 名の形のものだけ・最大 50） */
export function parseMissingFields(counts: unknown): string[] {
  if (!isRecord(counts) || !isRecord(counts.missingFields)) return []
  const out: string[] = []
  for (const o of SYNC_OBJECTS) {
    const list = (counts.missingFields as Record<string, unknown>)[o]
    if (!Array.isArray(list)) continue
    for (const n of list) if (typeof n === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(n) && out.length < 50) out.push(n)
  }
  return out
}

/** 止まった理由（stop_reason）を文言にする。知らない理由は一般の文言 */
export function stopReasonText(reason: string | null): string {
  return (reason && STOP_TEXT[reason]) || '予行が止まりました。もう一度実行してください。'
}

/** この時間、心拍が無い running は止まったものとして扱う（サーバーが abandoned にする時間と同じ）。queued は cron が引き取るまで QUEUED_ABANDON_MS 待つ */
export const RUN_STALE_MS = STALE_MS

/** 心拍が止まったまま残っている実行か。終わった実行・心拍の時刻が無い（押した直後の仮の行）・読めない値は false */
export function isRunStale(run: { state: string; heartbeat_at: string | null }, nowMs: number): boolean {
  if (run.state !== 'queued' && run.state !== 'running') return false
  if (!run.heartbeat_at) return false
  const t = Date.parse(run.heartbeat_at)
  if (!Number.isFinite(t)) return false
  return nowMs - t > (run.state === 'queued' ? QUEUED_ABANDON_MS : RUN_STALE_MS)
}

// ---------------------------------------------------------------------------
// 確定と同期（PR21b）。設計: .claude/handoffs/crm/pr21b-apply-design.md の 3・6・7
// ---------------------------------------------------------------------------

/** 設定の確定の状態。confirmed の間だけ定期的に取り込む。paused は安全弁などで止まった状態（予行と確定のやり直しで戻る） */
export type SfApproval = {
  state: 'unconfirmed' | 'confirmed' | 'paused'
  approvedRunId: string | null
  approvedAt: string | null
  pausedAt: string | null
  intervalMinutes: number
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

/** crm_sf_sync_settings の行 → 確定の状態。知らない値は「未確定」にする */
export function toApproval(row: Record<string, unknown>): SfApproval {
  const state = row.state === 'confirmed' || row.state === 'paused' ? row.state : 'unconfirmed'
  const n = row.sync_interval_minutes
  return {
    state,
    approvedRunId: str(row.approved_run_id),
    approvedAt: str(row.approved_at),
    pausedAt: str(row.paused_at),
    intervalMinutes: typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 15,
  }
}

/** 予行を作ってから確定できる時間（rpc_crm_sf_confirm と同じ 24 時間） */
export const CONFIRM_WINDOW_MS = 24 * 60 * 60 * 1000

/**
 * この予行で確定できるか（画面にボタンを出すか）。最後の砦は rpc_crm_sf_confirm で、ここは出し分けだけ。
 * 終わった予行・結果が読める・作ってから 24 時間以内・止まった時刻より後・まだこの予行で確定していない
 */
export function canConfirmRun(
  run: { id: string; mode: string; state: string; created_at: string; counts: unknown } | null,
  approval: SfApproval | null,
  nowMs: number,
): boolean {
  if (!run || !approval) return false
  if (run.mode !== 'dry' || run.state !== 'done' || parseDryCounts(run.counts) === null) return false
  if (approval.approvedRunId === run.id) return false
  const created = Date.parse(run.created_at)
  if (!Number.isFinite(created) || nowMs - created > CONFIRM_WINDOW_MS) return false
  if (approval.pausedAt !== null) {
    const paused = Date.parse(approval.pausedAt)
    if (Number.isFinite(paused) && created <= paused) return false
  }
  return true
}

export type ApplyCounts = {
  created: number
  updated: number
  unchanged: number
  stale: number
  idConflict: number
  otherOrg: number
  invalid: number
  pendingRefs: number
  unconvertible: number
}

const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)

/** crm_sf_sync_runs.counts（同期）を画面の形にする。created・updated・unchanged が読めなければ null。ほかは無ければ 0 */
export function parseApplyCounts(counts: unknown): ApplyCounts | null {
  if (!isRecord(counts)) return null
  const created = count(counts.created)
  const updated = count(counts.updated)
  const unchanged = count(counts.unchanged)
  if (created === null || updated === null || unchanged === null) return null
  return {
    created,
    updated,
    unchanged,
    stale: count(counts.stale) ?? 0,
    idConflict: count(counts.id_conflict) ?? 0,
    otherOrg: count(counts.other_org) ?? 0,
    invalid: count(counts.invalid) ?? 0,
    pendingRefs: count(counts.pending_refs) ?? 0,
    unconvertible: count(counts.unconvertible) ?? 0,
  }
}

const REDO = '予行を実行して、結果を確かめてから確定し直すと再開します。'

const APPLY_STOP_TEXT: Record<string, string> = {
  safety_valve: `一度に書き換える行が多すぎるため、同期を止めました。${REDO}`,
  too_many_unmappable: `TaskApp に写せない行が多すぎるため、同期を止めました。${REDO}`,
  approval_revoked: `確定した人の権限が外れたため、同期を止めました。${REDO}`,
  custom_def_changed: `TaskApp のカスタム項目が確定したときから変わったため、同期を止めました。${REDO}`,
  fingerprint_mismatch: `Salesforce か TaskApp の項目が確定したときから変わったため、同期を止めました。${REDO}`,
  field_missing: `確定した項目が Salesforce か TaskApp で見つからないため、同期を止めました。${REDO}`,
  not_confirmed: '確定が外れたため、同期しませんでした。予行を実行して、確定し直してください。',
  needs_reauth: 'Salesforce への接続が切れているため、同期を止めました。つなぎ直してから、予行と確定をやり直してください。',
  not_connected: 'Salesforce につながっていないため、同期を止めました。',
  connection_changed: '同期の途中で Salesforce の接続が変わったため、書き込まずに止めました。予行と確定をやり直してください。',
  sf_unavailable: 'Salesforce に一時的につながらず、同期を止めました。次の定期の同期で、もう一度読みます。',
  sf_rate_limited: 'Salesforce の API の上限に達したため、同期を止めました。次の定期の同期で、もう一度読みます。',
  sf_unauthorized: 'Salesforce に認証されず、同期を止めました。つなぎ直してください。',
  sf_forbidden: 'Salesforce の権限が足りず、同期できませんでした。接続したユーザーの権限を確認してください。',
  config_error: 'Salesforce との接続の設定に問題があり、同期を止めました。管理者に連絡してください。',
  heartbeat_lost: '同期が途中で止まったため、打ち切りました。次の定期の同期で、続きから読みます。',
}

/** 同期（apply）が止まった理由 → 画面の文言。知らない値は一般の文言 */
export function applyStopReasonText(reason: string | null): string {
  return (reason && APPLY_STOP_TEXT[reason]) || '同期の途中で問題が起き、止まりました。次の定期の同期で、もう一度読みます。'
}
