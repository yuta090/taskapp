/**
 * 対応表（resolved_map / approved_map）と指紋の材料（純粋関数）。予行（dryRun.ts）と同期（sync.ts）が同じ関数を使う。
 *
 * 形（DB の crm_sf_map_valid と同じ）:
 *   { Account: { columns, custom: [{ key, def_id, type }], refs, sf_fields }, Contact: {...} }
 * - columns: 計画の kind が column / owner の列。DB の crm_sf_value_columns の一覧に無い列が入ったら止める（column_unsupported）。
 * - refs: kind が ref の列（DB の crm_sf_ref_columns の一覧の中だけ）。
 * - custom: kind が custom の定義（key = 定義の API 名、def_id = 定義の id、type = data_type）。
 * - sf_fields: 計画の SF の API 名（describe の正規名にそろえたもの）。
 * - 並びはすべて決まった順（並べ替えて重複を除く）。選んだ順が違っても同じ対応表・同じ指紋になる。
 */
import type { FieldPlan } from './fields'
import { computeFingerprint } from './fingerprint'
import type { SyncObject } from './ids'

/** DB の crm_sf_logic_version() と同じ値。予行・書き込みの作りを変えたら、DB と一緒に上げる */
export const SF_LOGIC_VERSION = 2

/** DB の crm_sf_value_columns と同じ並び（テストで固定） */
export const DB_VALUE_COLUMNS: Readonly<Record<SyncObject, readonly string[]>> = {
  Account: [
    'name', 'name_kana', 'type', 'industry', 'rating', 'phone', 'website', 'account_number', 'account_source', 'corporate_number',
    'annual_revenue', 'number_of_employees', 'billing_postal_code', 'billing_state', 'billing_city', 'billing_street', 'billing_country',
    'description', 'owner_id',
  ],
  Contact: [
    'last_name', 'first_name', 'last_name_kana', 'first_name_kana', 'title', 'department', 'email', 'phone', 'mobile_phone',
    'lead_source', 'description', 'owner_id',
  ],
}

/** DB の crm_sf_ref_columns と同じ */
export const DB_REF_COLUMNS: Readonly<Record<SyncObject, readonly string[]>> = {
  Account: ['parent_id'],
  Contact: ['account_id'],
}

export type MapCustom = { key: string; def_id: string; type: string }
export type ObjectMap = { columns: string[]; custom: MapCustom[]; refs: string[]; sf_fields: string[] }
export type ResolvedMap = Partial<Record<SyncObject, ObjectMap>>

export type PlansByObject = Partial<Record<SyncObject, readonly FieldPlan[]>>

export type BuildMapResult = { ok: true; map: ResolvedMap } | { ok: false; reason: 'column_unsupported' }

const sortedUnique = (list: readonly string[]) => [...new Set(list)].sort()

export function buildResolvedMap(objects: readonly SyncObject[], plansByObject: PlansByObject): BuildMapResult {
  const map: ResolvedMap = {}
  for (const o of objects) {
    const columns: string[] = []
    const refs: string[] = []
    const custom = new Map<string, MapCustom>()
    const sfFields: string[] = []
    for (const plan of plansByObject[o] ?? []) {
      sfFields.push(plan.sf)
      if (plan.kind === 'column' || plan.kind === 'owner') {
        if (!DB_VALUE_COLUMNS[o].includes(plan.column)) return { ok: false, reason: 'column_unsupported' }
        columns.push(plan.column)
      } else if (plan.kind === 'ref') {
        if (!DB_REF_COLUMNS[o].includes(plan.column)) return { ok: false, reason: 'column_unsupported' }
        refs.push(plan.column)
      } else {
        // 定義の id が分からないと、「同じ定義にだけ書く」確認ができない
        const key = plan.customKey ?? plan.column
        if (!plan.defId || !plan.def) return { ok: false, reason: 'column_unsupported' }
        custom.set(key.toLowerCase(), { key, def_id: plan.defId, type: plan.def.data_type })
      }
    }
    map[o] = {
      columns: sortedUnique(columns),
      custom: [...custom.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
      refs: sortedUnique(refs),
      sf_fields: sortedUnique(sfFields),
    }
  }
  return { ok: true, map }
}

export type ResolveInput = {
  sfOrgId: string
  direction: 'import' | 'export' | 'both'
  conflictWinner: 'salesforce' | 'taskapp'
  objects: readonly SyncObject[]
  /** describe の正規名にそろえた計画（canonicalizePlans のあと） */
  plansByObject: PlansByObject
}

export type ResolveResult =
  | { ok: true; map: ResolvedMap; fingerprint: string }
  | { ok: false; reason: 'column_unsupported' }

/** 対応表と指紋を作る。指紋は、実際に比べる項目（describe の正規の API 名）と対応表から作る */
export function resolveMapAndFingerprint(input: ResolveInput): ResolveResult {
  const built = buildResolvedMap(input.objects, input.plansByObject)
  if (!built.ok) return built
  const fieldMap: Partial<Record<SyncObject, string[]>> = {}
  for (const o of input.objects) fieldMap[o] = (input.plansByObject[o] ?? []).map((p) => p.sf)
  const fingerprint = computeFingerprint({
    sfOrgId: input.sfOrgId,
    direction: input.direction,
    objects: input.objects,
    fieldMap,
    resolvedMap: built.map,
    conflictWinner: input.conflictWinner,
  })
  return { ok: true, map: built.map, fingerprint }
}
