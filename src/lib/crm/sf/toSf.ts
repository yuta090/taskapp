/**
 * CRM の表の 1 行を、SF の REST API が返す形のレコード（`{ attributes: { type }, Id, ... }`）に変える。
 * MCP・CLI の crm_query / crm_describe が使う。項目名と対応は schema.ts が正本。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 *
 * - 日付（date）は `YYYY-MM-DD`、日時（datetime）は ISO 8601 の UTC（`…Z`）。
 *   日付は文字列のまま扱う（toISOString は日時にだけ使う。日付に使うと日本時間で 1 日ずれる）
 * - 参照（`*_ref`）は表の実際の列（`*_id`）に直して読む。Task の WhatId / WhoId は、商談・取引先 / 責任者・リード の
 *   どちらか入っているほうの uuid にする
 * - `Parent.Name` のような関連をたどる名前は、行に無いので出さない
 * - 行に無い列は出さない（必要な列だけ読んだ行でも使える）。null は null のまま出す
 * - sf_id が入っていれば `SfId__c` に、custom_fields は最上位の項目として足す（標準の項目名と重なるものは足さない）
 */
import { SF_SCHEMAS, type SfFieldType, type SfObjectName } from '@/lib/crm/sf/schema'

export interface SfRecord {
  attributes: { type: SfObjectName }
  Id?: string
  [field: string]: unknown
}

/** 問い合わせ・変換で扱える項目 1 つ分 */
export interface SfColumnSpec {
  /** SF の項目名 */
  sf: string
  label: string
  type: SfFieldType
  /** 値を読む表の列。ふつうは 1 つ。Task の WhatId / WhoId だけ 2 つ（先に入っているほう） */
  columns: readonly string[]
  /** DB が決める値・SF が決める値（書き込めない） */
  readOnly: boolean
}

interface ReadOnlyColumn {
  column: string
  type: SfFieldType
}

/** どの種類にもある読み取り専用の項目。IsDeleted・LastActivityDate は表に列が無いので出さない */
const COMMON_READ_ONLY_COLUMNS: Readonly<Record<string, ReadOnlyColumn>> = {
  CreatedDate: { column: 'created_at', type: 'datetime' },
  CreatedById: { column: 'created_by', type: 'ref' },
  LastModifiedDate: { column: 'updated_at', type: 'datetime' },
  LastModifiedById: { column: 'updated_by', type: 'ref' },
  SystemModstamp: { column: 'updated_at', type: 'datetime' },
}

const OBJECT_READ_ONLY_COLUMNS: Readonly<Record<SfObjectName, Readonly<Record<string, ReadOnlyColumn>>>> = {
  Account: {},
  Contact: { Name: { column: 'name', type: 'text' } },
  Opportunity: {
    IsClosed: { column: 'is_closed', type: 'boolean' },
    IsWon: { column: 'is_won', type: 'boolean' },
  },
  Lead: {
    Name: { column: 'name', type: 'text' },
    IsConverted: { column: 'is_converted', type: 'boolean' },
    ConvertedDate: { column: 'converted_date', type: 'date' },
    ConvertedAccountId: { column: 'converted_account_id', type: 'ref' },
    ConvertedContactId: { column: 'converted_contact_id', type: 'ref' },
    ConvertedOpportunityId: { column: 'converted_opportunity_id', type: 'ref' },
  },
  Task: {
    IsClosed: { column: 'is_closed', type: 'boolean' },
    CompletedDateTime: { column: 'completed_at', type: 'datetime' },
    AccountId: { column: 'account_id', type: 'ref' },
  },
}

/** schema.ts の column（取り込み用の仮の名前を含む）を、表の実際の列にする */
function dbColumnsOf(column: string): readonly string[] {
  if (column === 'what_ref') return ['what_opportunity_id', 'what_account_id']
  if (column === 'who_ref') return ['who_contact_id', 'who_lead_id']
  if (column.endsWith('_ref')) return [`${column.slice(0, -'_ref'.length)}_id`]
  return [column]
}

const specCache = new Map<SfObjectName, readonly SfColumnSpec[]>()

/** その種類で問い合わせ・変換できる項目（並びは schema.ts の項目 → 読み取り専用の項目） */
export function sfColumnSpecs(sobject: SfObjectName): readonly SfColumnSpec[] {
  const cached = specCache.get(sobject)
  if (cached) return cached

  const schema = SF_SCHEMAS[sobject]
  const seen = new Set<string>()
  const specs: SfColumnSpec[] = []

  for (const field of schema.fields) {
    // 関連をたどる名前（Parent.Name など）は、行に無いので扱わない
    if (field.sf.includes('.')) continue
    if (seen.has(field.sf)) continue
    seen.add(field.sf)
    // Id・OwnerId は schema.ts では text だが、表では uuid（問い合わせで uuid として確かめるため ref にする）
    const type: SfFieldType = field.sf === 'Id' || field.column === 'owner_id' ? 'ref' : field.type
    specs.push({ sf: field.sf, label: field.label, type, columns: dbColumnsOf(field.column), readOnly: false })
  }

  const readOnlyColumns = { ...COMMON_READ_ONLY_COLUMNS, ...OBJECT_READ_ONLY_COLUMNS[sobject] }
  for (const ro of schema.readOnly) {
    const spec = readOnlyColumns[ro.sf]
    if (!spec || seen.has(ro.sf)) continue
    seen.add(ro.sf)
    specs.push({ sf: ro.sf, label: ro.label, type: spec.type, columns: [spec.column], readOnly: true })
  }

  specCache.set(sobject, specs)
  return specs
}

/** SF の項目名から項目を引く（大文字小文字は区別する。SF と同じく名前は正確に） */
export function findColumnSpec(sobject: SfObjectName, sf: string): SfColumnSpec | undefined {
  return sfColumnSpecs(sobject).find((s) => s.sf === sf)
}

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})/
const pad2 = (n: number) => String(n).padStart(2, '0')

function toDateString(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const m = YMD_RE.exec(value)
    return m ? `${m[1]}-${m[2]}-${m[3]}` : value
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`
  }
  return value
}

function toDatetimeString(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || value instanceof Date) {
    const d = new Date(value)
    // 日時は UTC の ISO 8601 にそろえる（日付ではないので toISOString を使ってよい）
    return Number.isNaN(d.getTime()) ? value : d.toISOString()
  }
  return value
}

function toNumber(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : value
  }
  return value
}

/** 表の 1 つの値を、SF の項目の型に合わせる */
export function toSfValue(type: SfFieldType, value: unknown): unknown {
  switch (type) {
    case 'date':
      return toDateString(value)
    case 'datetime':
      return toDatetimeString(value)
    case 'number':
      return toNumber(value)
    default:
      return value === undefined ? null : value
  }
}

const hasValue = (v: unknown) => v !== null && v !== undefined

/**
 * 表の 1 行を SF の形のレコードにする。
 * row は PostgREST が返す行（列名は DB の列名）。sobject は行の種類（Task は sobject='Task' の行だけを渡す）。
 */
export function toSfRecord(sobject: SfObjectName, row: Readonly<Record<string, unknown>>): SfRecord {
  const record: SfRecord = { attributes: { type: sobject } }
  const taken = new Set<string>(['attributes'])

  for (const spec of sfColumnSpecs(sobject)) {
    taken.add(spec.sf.toLowerCase())
    const present = spec.columns.filter((c) => c in row)
    if (present.length === 0) continue
    // 複数の列のうち、先に入っているものを採る（WhatId = 商談 → 取引先、WhoId = 責任者 → リード）
    const found = present.find((c) => hasValue(row[c]))
    record[spec.sf] = toSfValue(spec.type, found ? row[found] : null)
  }

  if (typeof row.sf_id === 'string' && row.sf_id !== '') record.SfId__c = row.sf_id

  const custom = row.custom_fields
  if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
    for (const [key, value] of Object.entries(custom as Record<string, unknown>)) {
      if (taken.has(key.toLowerCase()) || key in record) continue
      record[key] = value
    }
  }

  return record
}

export function toSfRecords(sobject: SfObjectName, rows: readonly Readonly<Record<string, unknown>>[]): SfRecord[] {
  return rows.map((row) => toSfRecord(sobject, row))
}
