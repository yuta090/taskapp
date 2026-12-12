/**
 * SF の行とローカルの行を比べ、予行の数字（作る・書き換える・写せない…）を出す純粋関数。DB にも SF にも触らない。
 *
 * 裁定: .claude/handoffs/crm/pr21-sf-import-decision.md の 21a
 * - 数字: 作る N・書き換える M（うち CSV で入れた行）・写せない K・SF の総数。
 * - 調べるのは最大 2,000 行。超えた組織は「調べた行の結果と総数」を出す（truncated）。
 * - 見本には項目名と理由だけを入れる。名前・メール・電話などの値は、結果の jsonb にも画面にも出さない。
 *
 * 決めごと:
 * - SF の空の値は空にする（ローカルの空文字も空として比べる）。
 * - 担当者の対応が無い行は担当者を触らず、数だけ数える（ownerUnmapped）。
 * - 参照（親取引先・取引先）は、ローカルにある行へ結べるなら比べる。この回で作る行なら「書き換え」。
 *   どこにも無いなら触らず数える（unresolvedRefs）。
 * - 削除済み（IsDeleted）の行は、ローカルに結べるものだけ deleted に数える。作らない。
 */
import { validateCustomFieldValue } from '@/lib/crm/customFields'
import { normalizeDate, normalizeDatetime, normalizeNumber } from '@/lib/crm/sf/fromSf'
import { normalizeSfId } from '@/lib/crm/sf/loginHost'
import type { SfRecord } from './rest'
import type { FieldPlan } from './fields'
import { buildMatcher, normalizeObjectSfId, type SyncObject } from './ids'

export const MAX_ROWS = 2000
export const MAX_SAMPLES = 20

/** ローカルの行（DB の列名のまま）。custom_fields はカスタム項目の値 */
export type LocalRow = { id: string; sf_id: string | null; custom_fields?: Record<string, unknown> | null } & Record<string, unknown>

export type DiffRefs = {
  /** 18 桁の SF の ID → ローカルの行 id（参照先のオブジェクトの分） */
  local: ReadonlyMap<string, string>
  /** この回の SF の行で、ローカルにまだ無いもの（18 桁） */
  incoming: ReadonlySet<string>
}

export type DiffInput = {
  sobject: SyncObject
  plans: readonly FieldPlan[]
  sfRecords: readonly SfRecord[]
  localRows: readonly LocalRow[]
  linkedLocalIds: ReadonlySet<string>
  /** SF ユーザーの ID（18 桁）→ TaskApp のユーザー id */
  ownerMap: ReadonlyMap<string, string>
  refs: DiffRefs
  sfTotal: number
  truncated: boolean
}

export type SampleReason = 'ambiguous_match' | 'invalid_id' | 'required_empty' | 'too_long' | 'invalid_value'

export type DiffSample = {
  object: SyncObject
  /** 形の検査（18 桁・接頭辞・末尾の検査文字）を通った ID だけ。通らなかった行は null（元の文字列は残さない） */
  sfId: string | null
  kind: 'create' | 'rewrite' | 'unmappable'
  /** 変わる項目の SF 名（値は入れない） */
  fields?: string[]
  reason?: SampleReason
}

export type ObjectDiff = {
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
  samples: DiffSample[]
}

/** 値の変換結果。同期（sync.ts）の書き込みの行も、予行の比べ方と同じ変換を使う */
export type Converted = { ok: true; skip?: boolean; value: unknown } | { ok: false; reason: SampleReason }

const TEXT_LIMITS: Readonly<Record<string, number>> = { name: 255, last_name: 80, description: 32000 }
const REQUIRED_COLUMNS = new Set(['name', 'last_name'])

const isEmpty = (v: unknown) => v === null || v === undefined || v === ''

function toText(v: unknown): string | null {
  if (isEmpty(v)) return null
  return typeof v === 'string' ? v : String(v)
}

export function convertColumn(plan: FieldPlan, raw: unknown): Converted {
  if (isEmpty(raw)) return REQUIRED_COLUMNS.has(plan.column) ? { ok: false, reason: 'required_empty' } : { ok: true, value: null }
  switch (plan.type) {
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? normalizeNumber(raw) : NaN
      return typeof n === 'number' && Number.isFinite(n) ? { ok: true, value: n } : { ok: false, reason: 'invalid_value' }
    }
    case 'date': {
      const s = typeof raw === 'string' ? normalizeDate(raw) : ''
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? { ok: true, value: s } : { ok: false, reason: 'invalid_value' }
    }
    case 'datetime': {
      const s = typeof raw === 'string' ? normalizeDatetime(raw) : ''
      return Number.isNaN(Date.parse(s)) ? { ok: false, reason: 'invalid_value' } : { ok: true, value: s }
    }
    case 'boolean':
      return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false, reason: 'invalid_value' }
    default: {
      const s = toText(raw) as string
      const limit = TEXT_LIMITS[plan.column]
      if (limit !== undefined && [...s].length > limit) return { ok: false, reason: 'too_long' }
      if (plan.column === 'corporate_number' && !/^\d{13}$/.test(s)) return { ok: false, reason: 'invalid_value' }
      return { ok: true, value: s }
    }
  }
}

export function convertCustom(plan: FieldPlan, raw: unknown): Converted {
  const def = plan.def
  if (!def) return { ok: false, reason: 'invalid_value' }
  if (isEmpty(raw)) return { ok: true, value: null }
  let value: unknown = raw
  if (def.data_type === 'number' || def.data_type === 'currency' || def.data_type === 'percent') {
    value = typeof raw === 'number' ? raw : typeof raw === 'string' ? normalizeNumber(raw) : raw
  } else if (def.data_type === 'date' && typeof raw === 'string') value = normalizeDate(raw)
  else if (def.data_type === 'datetime' && typeof raw === 'string') value = normalizeDatetime(raw)
  return validateCustomFieldValue(def, value) === null ? { ok: true, value } : { ok: false, reason: 'invalid_value' }
}

function convertValue(plan: FieldPlan, raw: unknown, input: DiffInput, tally: { ownerUnmapped: number; unresolvedRefs: number }): Converted {
  if (plan.kind === 'column') return convertColumn(plan, raw)
  if (plan.kind === 'custom') return convertCustom(plan, raw)
  if (plan.kind === 'owner') {
    if (isEmpty(raw)) return { ok: true, value: null }
    const sf18 = typeof raw === 'string' ? normalizeSfId(raw, '005') : null
    const user = sf18 ? input.ownerMap.get(sf18) : undefined
    if (!user) {
      tally.ownerUnmapped++
      return { ok: true, skip: true, value: undefined }
    }
    return { ok: true, value: user }
  }
  // ref
  if (isEmpty(raw)) return { ok: true, value: null }
  const target = plan.refObject ?? 'Account'
  const sf18 = normalizeObjectSfId(target, raw)
  if (!sf18) return { ok: false, reason: 'invalid_id' }
  const localId = input.refs.local.get(sf18)
  if (localId) return { ok: true, value: localId }
  if (input.refs.incoming.has(sf18)) return { ok: true, value: `incoming:${sf18}` }
  tally.unresolvedRefs++
  return { ok: true, skip: true, value: undefined }
}

function sameValue(plan: FieldPlan, a: unknown, b: unknown): boolean {
  if (isEmpty(a) && isEmpty(b)) return true
  if (isEmpty(a) || isEmpty(b)) return false
  if (plan.kind === 'custom' || plan.kind === 'column') {
    const type = plan.kind === 'custom' ? plan.def?.data_type : plan.type
    if (type === 'number' || type === 'currency' || type === 'percent') return Number(a) === Number(b)
    if (type === 'datetime') return Date.parse(String(a)) === Date.parse(String(b))
  }
  return a === b
}

const emptyDiff = (sfTotal: number, truncated: boolean): ObjectDiff => ({
  sfTotal,
  checked: 0,
  truncated,
  create: 0,
  rewrite: 0,
  csvRewrite: 0,
  same: 0,
  deleted: 0,
  unmappable: 0,
  ownerUnmapped: 0,
  unresolvedRefs: 0,
  samples: [],
})

export function diffObject(input: DiffInput): ObjectDiff {
  const out = emptyDiff(input.sfTotal, input.truncated)
  const matcher = buildMatcher(
    input.sobject,
    input.localRows.map((r) => ({ localId: r.id, sfId: r.sf_id })),
    input.linkedLocalIds,
  )
  const localById = new Map(input.localRows.map((r) => [r.id, r]))
  const tally = { ownerUnmapped: 0, unresolvedRefs: 0 }
  const sample = (s: DiffSample) => {
    if (out.samples.length < MAX_SAMPLES) out.samples.push(s)
  }

  for (const record of input.sfRecords.slice(0, MAX_ROWS)) {
    out.checked++
    const rawId = typeof record.Id === 'string' ? record.Id : ''
    // 見本に残すのは、形の検査を通った 18 桁だけ（通らなかった元の文字列は、理由コードだけ残して捨てる）
    const sfId = normalizeObjectSfId(input.sobject, rawId)
    const match = matcher(rawId)
    if (match.kind === 'invalid') {
      out.unmappable++
      sample({ object: input.sobject, sfId, kind: 'unmappable', reason: 'invalid_id' })
      continue
    }
    if (match.kind === 'ambiguous') {
      out.unmappable++
      sample({ object: input.sobject, sfId, kind: 'unmappable', reason: 'ambiguous_match' })
      continue
    }
    if (record.IsDeleted === true) {
      if (match.kind === 'matched') out.deleted++
      continue
    }

    const local = match.kind === 'matched' ? localById.get(match.localId) : undefined
    const changed: string[] = []
    let failure: SampleReason | null = null
    for (const plan of input.plans) {
      const conv = convertValue(plan, record[plan.sf], input, tally)
      if (!conv.ok) {
        failure = conv.reason
        break
      }
      if (conv.skip || !local) continue
      const current = plan.kind === 'custom' ? local.custom_fields?.[plan.customKey ?? plan.column] : local[plan.column]
      if (!sameValue(plan, current, conv.value)) changed.push(plan.sf)
    }
    if (failure) {
      out.unmappable++
      sample({ object: input.sobject, sfId, kind: 'unmappable', reason: failure })
    } else if (!local) {
      out.create++
      sample({ object: input.sobject, sfId, kind: 'create' })
    } else if (changed.length > 0) {
      out.rewrite++
      if (match.kind === 'matched' && match.csv) out.csvRewrite++
      sample({ object: input.sobject, sfId, kind: 'rewrite', fields: changed })
    } else {
      out.same++
    }
  }
  out.ownerUnmapped = tally.ownerUnmapped
  out.unresolvedRefs = tally.unresolvedRefs
  return out
}

export type DiffSummary = Omit<ObjectDiff, 'samples'> & {
  samples: DiffSample[]
  byObject: Partial<Record<SyncObject, Omit<ObjectDiff, 'samples'>>>
}

/** オブジェクトごとの結果を足す。見本は先頭から 20 件 */
export function sumDiffs(byObject: Partial<Record<SyncObject, ObjectDiff>>): DiffSummary {
  const total: DiffSummary = { ...emptyDiff(0, false), byObject: {} }
  for (const [name, d] of Object.entries(byObject) as Array<[SyncObject, ObjectDiff]>) {
    const { samples, ...rest } = d
    total.byObject[name] = rest
    total.sfTotal += d.sfTotal
    total.checked += d.checked
    total.truncated = total.truncated || d.truncated
    for (const k of ['create', 'rewrite', 'csvRewrite', 'same', 'deleted', 'unmappable', 'ownerUnmapped', 'unresolvedRefs'] as const) total[k] += d[k]
    for (const s of samples) if (total.samples.length < MAX_SAMPLES) total.samples.push(s)
  }
  return total
}
