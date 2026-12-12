/**
 * 同期する項目の計画（純粋関数）。SF の項目名 → TaskApp の列・カスタム項目。
 *
 * - 標準の項目は `@/lib/crm/sf/schema` の対応表（CSV の取り込みと同じ正本）を使う。
 * - カスタム項目は、crm_custom_field_defs に同じ API 名（大文字小文字を除く）の定義があるものだけ。
 * - Id・関連をたどる名前（Parent.Name など）・SF が決める値（SystemModstamp など）は選べない。
 * - 取引先は Name、責任者は LastName が必須（これが無いと行を作れない）。
 */
import type { CustomFieldDefShape } from '@/lib/crm/customFields'
import { SF_SCHEMAS, type SfFieldType } from '@/lib/crm/sf/schema'
import type { SyncObject } from './ids'
import { DB_REF_COLUMNS, DB_VALUE_COLUMNS } from './resolvedMap'

export const REQUIRED_FIELDS: Readonly<Record<SyncObject, readonly string[]>> = {
  Account: ['Name'],
  Contact: ['LastName'],
}

/** 定義の行。id は承認した対応表（resolved_map）に入れる定義の id（読み込み側が付ける） */
export type CustomFieldDefRow = CustomFieldDefShape & { id?: string }

export type FieldPlan = {
  /** SF の API 名（選ばれたときの綴り） */
  sf: string
  kind: 'column' | 'owner' | 'ref' | 'custom'
  /** TaskApp の列（custom は custom_fields の中の鍵と同じ API 名） */
  column: string
  label: string
  type: SfFieldType
  /** ref のとき、参照先のオブジェクト */
  refObject?: SyncObject
  /** custom のとき、custom_fields の鍵（定義の API 名） */
  customKey?: string
  def?: CustomFieldDefShape
  /** custom のとき、TaskApp のカスタム項目の定義 id */
  defId?: string
}

/** 参照の列。SF の項目名 → [TaskApp の列, 参照先] */
const REFS: Readonly<Record<SyncObject, Readonly<Record<string, readonly [string, SyncObject]>>>> = {
  Account: { ParentId: ['parent_id', 'Account'] },
  Contact: { AccountId: ['account_id', 'Account'] },
}

function standardIndex(sobject: SyncObject): Map<string, FieldPlan> {
  const map = new Map<string, FieldPlan>()
  for (const f of SF_SCHEMAS[sobject].fields) {
    if (f.sf === 'Id' || f.sf.includes('.')) continue
    if (map.has(f.sf)) continue
    // 書き込み（crm_sf_apply）が受け付ける列だけ（CSV・SF への書き出しにだけある列、例: アーカイブ日時は、同期の項目にしない）
    const refColumn = REFS[sobject][f.sf]?.[0]
    const accepted = refColumn ? DB_REF_COLUMNS[sobject].includes(refColumn) : DB_VALUE_COLUMNS[sobject].includes(f.column)
    if (!accepted) continue
    if (f.column === 'owner_id') {
      map.set(f.sf, { sf: f.sf, kind: 'owner', column: 'owner_id', label: f.label, type: f.type })
      continue
    }
    const ref = REFS[sobject][f.sf]
    if (ref) {
      map.set(f.sf, { sf: f.sf, kind: 'ref', column: ref[0], label: f.label, type: f.type, refObject: ref[1] })
      continue
    }
    map.set(f.sf, { sf: f.sf, kind: 'column', column: f.column, label: f.label, type: f.type })
  }
  return map
}

function customPlan(name: string, defs: readonly CustomFieldDefShape[]): FieldPlan | null {
  const def = defs.find((d) => d.api_name.toLowerCase() === name.toLowerCase())
  if (!def) return null
  return { sf: name, kind: 'custom', column: def.api_name, label: def.label, type: 'text', customKey: def.api_name, def, defId: (def as CustomFieldDefRow).id }
}

/**
 * 選ばれた SF の項目名を、同期の計画にする。計画にできない名前は外す。並びは選んだ順（重複は先の 1 つ）。
 * 名前の大文字小文字は区別しない（保存時の綴りの揺れを吸収する）。実際に SOQL へ書く名前は、
 * describe が返した正規の API 名にそろえる（canonicalizePlans）
 */
export function planFields(sobject: SyncObject, selected: readonly string[], defs: readonly CustomFieldDefShape[]): FieldPlan[] {
  const standard = new Map<string, FieldPlan>()
  for (const [name, plan] of standardIndex(sobject)) standard.set(name.toLowerCase(), plan)
  const seen = new Set<string>()
  const out: FieldPlan[] = []
  for (const name of selected) {
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    const plan = standard.get(key) ?? (key.endsWith('__c') ? customPlan(name, defs) : null)
    if (!plan) continue
    seen.add(key)
    out.push(plan)
  }
  return out
}

/**
 * 計画の sf を、describe が返した正規の API 名にそろえる。SOQL の SELECT・値の取り出し（SF は JSON のキーを正規名で返す）・
 * 指紋が、保存時の綴りに左右されないようにする。describe に無い名前はそのまま残す（解決できるかは呼び出し側が別に確かめる）
 */
export function canonicalizePlans(plans: readonly FieldPlan[], describedNames: readonly string[]): FieldPlan[] {
  const canonical = new Map<string, string>()
  for (const n of describedNames) canonical.set(n.toLowerCase(), n)
  return plans.map((p) => ({ ...p, sf: canonical.get(p.sf.toLowerCase()) ?? p.sf }))
}

/** describe の選択肢 1 件。active が false のものは、いま選べない値 */
export type PicklistValue = { active: boolean; value: string; label: string }

export type DescribeField = { name: string; label: string; type: string; picklistValues?: PicklistValue[] }

export type CatalogField = {
  name: string
  label: string
  /** SF の項目の種類（string・picklist など） */
  type: string
  selectable: boolean
  required: boolean
  mapping: 'standard' | 'custom' | null
  defaultSelected: boolean
}

/** SF の describe の項目を、画面に出す一覧にする。SF に無い項目は出さない */
export function buildFieldCatalog(
  sobject: SyncObject,
  fields: readonly DescribeField[],
  defs: readonly CustomFieldDefShape[],
): CatalogField[] {
  const standard = standardIndex(sobject)
  const required = new Set(REQUIRED_FIELDS[sobject])
  const out: CatalogField[] = []
  for (const f of fields) {
    if (f.name === 'Id') continue
    const std = standard.has(f.name)
    const custom = !std && f.name.endsWith('__c') && customPlan(f.name, defs) !== null
    const mapping = std ? 'standard' : custom ? 'custom' : null
    out.push({
      name: f.name,
      label: f.label,
      type: f.type,
      selectable: mapping !== null,
      required: required.has(f.name),
      mapping,
      defaultSelected: mapping !== null,
    })
  }
  return out
}
