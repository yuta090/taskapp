/**
 * crm_query の入力を、DB に投げる前の「問い合わせの計画」にする純関数。
 *
 * SOQL（SF の問い合わせ文）は解釈しない。決まった形（項目・条件・並び・件数・続きの印）だけを受け、
 * - 使えるのは crmSf.ts の項目（schema.ts にある SF の項目名）だけ
 * - 条件は AND でつなぐ。演算子は決まったものだけ。値は項目の型に合うものだけ
 * - 並べる・絞れるのは、表の列が 1 つに決まる項目だけ（WhatId / WhoId は表示だけ）
 * に絞る。space の絞り込みと CRM の権限は呼び出し側（tools/crm.ts）が必ず付ける。
 * 入力の誤りは ToolUserError(400) で、直し方が分かる日本語にする。
 */

import { createHash } from 'node:crypto'
import { ToolUserError } from '../errors.js'
import {
  CRM_OBJECTS,
  CRM_OBJECT_NAMES,
  findCrmField,
  isCrmObjectName,
  type CrmFieldSpec,
  type CrmObjectName,
} from './crmSf.js'

export const CRM_OPERATORS = ['=', '!=', '<', '<=', '>', '>=', 'LIKE'] as const
export type CrmOperator = (typeof CRM_OPERATORS)[number]

export const CRM_QUERY_DEFAULT_LIMIT = 50
export const CRM_QUERY_MAX_LIMIT = 200
export const CRM_QUERY_MAX_CONDITIONS = 10
export const CRM_QUERY_MAX_FIELDS = 60
const MAX_OFFSET = 100_000
const MAX_LIKE_LENGTH = 200

export type CrmConditionValue = string | number | boolean | null

export interface CrmCondition {
  field: string
  operator: string
  value: CrmConditionValue
}

export interface CrmQueryInput {
  object: string
  fields?: string[]
  conditions?: CrmCondition[]
  order?: string
  limit?: number
  cursor?: string
}

export type CrmFilterOp = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'ilike' | 'is_null' | 'not_null'

export interface CrmFilter {
  column: string
  op: CrmFilterOp
  value?: string | number | boolean
}

export interface CrmQueryPlan {
  object: CrmObjectName
  table: string
  /** 返す SF の項目名（Id を必ず含む）。定義のあるカスタム項目を頼まれたときは、その API 名も入る */
  fields: string[]
  /** fields のうち、カスタム項目（custom_fields から読む）のもの */
  customFields: string[]
  /** 表から読む列 */
  columns: string[]
  filters: CrmFilter[]
  order: { column: string; ascending: boolean }[]
  limit: number
  offset: number
  /** 続きの印を作る・確かめるための、問い合わせの指紋（件数は含めない） */
  signature: string
}

const bad = (message: string) => new ToolUserError(message, 400)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/i

const objectNamesText = () => CRM_OBJECT_NAMES.join(' / ')

/** 定義のあるカスタム項目の名前（大文字小文字は区別しない）に当たるか */
const isCustomName = (custom: readonly string[], name: string) => custom.some((c) => c.toLowerCase() === name.toLowerCase())

function queryableField(
  object: CrmObjectName,
  name: string,
  purpose: string,
  custom: readonly string[]
): CrmFieldSpec & { column: string } {
  const spec = findCrmField(object, name)
  if (!spec) {
    if (isCustomName(custom, name)) throw bad(`カスタム項目は絞り込みに使えません（${name}）。条件・並び順には標準の項目を使ってください`)
    throw bad(`項目「${name}」は${object}にありません。crm_describe で使える項目を確かめてください`)
  }
  if (spec.columns.length !== 1) {
    throw bad(`項目「${name}」は${purpose}に使えません`)
  }
  return { ...spec, column: spec.columns[0] }
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
}

/** 条件の値を、項目の型に合わせる。合わなければ 400 */
function coerceValue(spec: CrmFieldSpec, operator: CrmOperator, value: CrmConditionValue): string | number | boolean {
  const name = spec.sf
  if (operator === 'LIKE') {
    if (spec.type !== 'text') throw bad(`LIKE が使えるのは文字の項目だけです（${name}）`)
    if (typeof value !== 'string' || value === '') throw bad(`LIKE の値は空でない文字にしてください（${name}）`)
    if (value.length > MAX_LIKE_LENGTH) throw bad(`LIKE の値は ${MAX_LIKE_LENGTH} 文字までです（${name}）`)
    return value
  }
  switch (spec.type) {
    case 'text': {
      if (typeof value !== 'string') throw bad(`項目「${name}」の値は文字にしてください`)
      return value
    }
    case 'number': {
      const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
      if (!Number.isFinite(n)) throw bad(`項目「${name}」の値は数値にしてください`)
      return n
    }
    case 'date': {
      const m = typeof value === 'string' ? YMD_RE.exec(value) : null
      if (!m || !isValidYmd(Number(m[1]), Number(m[2]), Number(m[3]))) {
        throw bad(`項目「${name}」の値は 2026-10-05 の形の日付にしてください`)
      }
      return value as string
    }
    case 'datetime': {
      if (typeof value !== 'string' || !ISO_DATETIME_RE.test(value) || Number.isNaN(new Date(value).getTime())) {
        throw bad(`項目「${name}」の値は 2026-10-05T09:00:00Z の形の日時（時差つき）にしてください`)
      }
      return new Date(value).toISOString()
    }
    case 'boolean': {
      if (typeof value === 'boolean') return value
      if (value === 'true') return true
      if (value === 'false') return false
      throw bad(`項目「${name}」の値は true か false にしてください`)
    }
    case 'ref': {
      if (typeof value !== 'string' || !UUID_RE.test(value)) throw bad(`項目「${name}」の値は ID（uuid）にしてください`)
      return value.toLowerCase()
    }
  }
}

const OPERATOR_TO_OP: Record<Exclude<CrmOperator, 'LIKE'>, CrmFilterOp> = {
  '=': 'eq',
  '!=': 'neq',
  '<': 'lt',
  '<=': 'lte',
  '>': 'gt',
  '>=': 'gte',
}

function normalizeOperator(raw: string): CrmOperator {
  const op = raw.trim().toUpperCase()
  if (op === '<>') return '!='
  if ((CRM_OPERATORS as readonly string[]).includes(op)) return op as CrmOperator
  throw bad(`演算子「${raw}」は使えません。使えるのは ${CRM_OPERATORS.join(' ')} です`)
}

function planFilters(object: CrmObjectName, conditions: readonly CrmCondition[], custom: readonly string[]): CrmFilter[] {
  if (conditions.length > CRM_QUERY_MAX_CONDITIONS) {
    throw bad(`条件は ${CRM_QUERY_MAX_CONDITIONS} 個までです`)
  }
  return conditions.map((c) => {
    if (!c || typeof c.field !== 'string' || typeof c.operator !== 'string') {
      throw bad('条件は { field, operator, value } の形にしてください')
    }
    const spec = queryableField(object, c.field, '条件', custom)
    const operator = normalizeOperator(c.operator)
    const value = c.value === undefined ? null : c.value

    if (value === null) {
      if (operator === '=') return { column: spec.column, op: 'is_null' as const }
      if (operator === '!=') return { column: spec.column, op: 'not_null' as const }
      throw bad(`値が null のときの演算子は = か != だけです（${spec.sf}）`)
    }
    if (operator === 'LIKE') {
      return { column: spec.column, op: 'ilike' as const, value: coerceValue(spec, operator, value) }
    }
    return { column: spec.column, op: OPERATOR_TO_OP[operator], value: coerceValue(spec, operator, value) }
  })
}

function planOrder(object: CrmObjectName, order: string | undefined, custom: readonly string[]): { column: string; ascending: boolean }[] {
  const out: { column: string; ascending: boolean }[] = []
  if (order !== undefined && order.trim() !== '') {
    const m = /^\s*([A-Za-z][A-Za-z0-9_]*)(?:\s+(asc|desc))?\s*$/i.exec(order)
    if (!m) throw bad('order は「項目名」か「項目名 desc」の形にしてください')
    const spec = queryableField(object, m[1], '並び順', custom)
    out.push({ column: spec.column, ascending: (m[2] ?? 'asc').toLowerCase() !== 'desc' })
  } else {
    out.push({ column: 'updated_at', ascending: false })
  }
  // 続きを取るとき行がずれないように、最後に id で順番を確定させる
  if (!out.some((o) => o.column === 'id')) out.push({ column: 'id', ascending: true })
  return out
}

function planFields(object: CrmObjectName, fields: readonly string[] | undefined, custom: readonly string[]): string[] {
  if (fields === undefined || fields.length === 0) return CRM_OBJECTS[object].fields.map((f) => f.sf)
  if (fields.length > CRM_QUERY_MAX_FIELDS) throw bad(`fields は ${CRM_QUERY_MAX_FIELDS} 個までです`)
  const out: string[] = ['Id']
  for (const name of fields) {
    if (typeof name !== 'string') throw bad('fields は項目名（文字）の並びにしてください')
    if (!findCrmField(object, name)) {
      // 定義のあるカスタム項目は、定義の名前（API 名）にそろえて返す
      const defined = custom.find((c) => c.toLowerCase() === name.toLowerCase())
      if (!defined) {
        throw bad(`項目「${name}」は${object}にありません。crm_describe で使える項目を確かめてください`)
      }
      if (!out.includes(defined)) out.push(defined)
      continue
    }
    if (!out.includes(name)) out.push(name)
  }
  return out
}

function planLimit(limit: number | undefined): number {
  if (limit === undefined) return CRM_QUERY_DEFAULT_LIMIT
  if (!Number.isInteger(limit) || limit < 1 || limit > CRM_QUERY_MAX_LIMIT) {
    throw bad(`limit は 1〜${CRM_QUERY_MAX_LIMIT} の整数にしてください`)
  }
  return limit
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)

/** 続きの印: 開始位置と、問い合わせの指紋。別の問い合わせの印を使い回すと 400 */
export function encodeCursor(offset: number, signature: string): string {
  return Buffer.from(JSON.stringify({ o: offset, s: signature }), 'utf8').toString('base64url')
}

export function decodeCursor(cursor: string, signature: string): number {
  const invalid = () => bad('続きの印（cursor）が正しくありません。最初から検索し直してください')
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    throw invalid()
  }
  const p = parsed as { o?: unknown; s?: unknown } | null
  if (!p || typeof p.o !== 'number' || !Number.isInteger(p.o) || p.o < 0 || p.o > MAX_OFFSET || typeof p.s !== 'string') {
    throw invalid()
  }
  if (p.s !== signature) throw bad('この続きの印（cursor）は、別の検索のものです。最初から検索し直してください')
  return p.o
}

/**
 * 入力に出てくる、標準の項目に無い名前（fields・条件・並び順）。カスタム項目かもしれないので、
 * 定義を DB で確かめる必要があるかを呼び出し側が決めるのに使う（標準の項目だけなら定義は読まない）
 */
export function nonStandardFieldNames(input: CrmQueryInput): string[] {
  if (!isCrmObjectName(input.object)) return []
  const object = input.object
  const names: unknown[] = [...(input.fields ?? []), ...(input.conditions ?? []).map((c) => c?.field)]
  const m = typeof input.order === 'string' ? /^\s*([A-Za-z][A-Za-z0-9_]*)/.exec(input.order) : null
  if (m) names.push(m[1])
  return names.filter((n): n is string => typeof n === 'string' && !findCrmField(object, n))
}

/**
 * crm_query の入力から、問い合わせの計画を作る。spaceId は続きの印の指紋にだけ使う（絞り込みは呼び出し側）。
 * customNames は、この space・この種類で定義されているカスタム項目の API 名（呼び出し側が DB から読む）。
 * fields には書けるが、条件・並び順には使えない（custom_fields は 1 つの JSON で、表の列ではないため）
 */
export function planCrmQuery(spaceId: string, input: CrmQueryInput, customNames: readonly string[] = []): CrmQueryPlan {
  if (!isCrmObjectName(input.object)) {
    throw bad(`object は ${objectNamesText()} のどれかにしてください`)
  }
  const object = input.object
  const fields = planFields(object, input.fields, customNames)
  const filters = planFilters(object, input.conditions ?? [], customNames)
  const order = planOrder(object, input.order, customNames)
  const limit = planLimit(input.limit)

  const customFields = fields.filter((name) => !findCrmField(object, name))
  const columns = new Set<string>(['id'])
  for (const name of fields) {
    for (const c of findCrmField(object, name)?.columns ?? []) columns.add(c)
  }
  if (customFields.length > 0) columns.add('custom_fields')

  const signature = hash({ spaceId, object, fields, filters, order })
  const offset = input.cursor ? decodeCursor(input.cursor, signature) : 0

  return {
    object,
    table: CRM_OBJECTS[object].table,
    fields,
    customFields,
    columns: [...columns],
    filters,
    order,
    limit,
    offset,
    signature,
  }
}
