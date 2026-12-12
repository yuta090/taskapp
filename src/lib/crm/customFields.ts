/**
 * CRM のカスタム項目（SF の「カスタム項目」）の規則。
 * DB（crm_custom_field_defs の check 制約・crm_merge_custom_fields の値の検査）と同じ規則を、画面の入力検査・表示に使う。
 * 本体の検査は DB がする。ここは、送る前に分かりやすい言葉で知らせるためのもの。
 *
 * スマホアプリと共有する（React・Next.js・ブラウザに依存しない）。
 */

import { localTimestamp } from '@/lib/crm/time'
import { sfLockedText } from './sfLocked'

export const CUSTOM_FIELD_DATA_TYPES = [
  'text',
  'textarea',
  'number',
  'currency',
  'percent',
  'date',
  'datetime',
  'checkbox',
  'picklist',
  'email',
  'phone',
  'url',
] as const

export type CustomFieldDataType = (typeof CUSTOM_FIELD_DATA_TYPES)[number]

export const CUSTOM_FIELD_TYPE_LABELS: Record<CustomFieldDataType, string> = {
  text: 'テキスト',
  textarea: 'テキスト（長文）',
  number: '数値',
  currency: '通貨',
  percent: 'パーセント',
  date: '日付',
  datetime: '日時',
  checkbox: 'チェック',
  picklist: '選択リスト',
  email: 'メール',
  phone: '電話',
  url: 'URL',
}

/** カスタム項目を付けられる種類（DB の crm_cfd_sobject_check と同じ）。 */
export const CUSTOM_FIELD_SOBJECTS = ['Account', 'Contact', 'Opportunity', 'Lead', 'Task'] as const
export type CustomFieldSobject = (typeof CUSTOM_FIELD_SOBJECTS)[number]

export const CUSTOM_FIELD_SOBJECT_LABELS: Record<CustomFieldSobject, string> = {
  Account: '取引先',
  Contact: '責任者',
  Opportunity: '商談',
  Lead: 'リード',
  Task: 'ToDo',
}

/**
 * 標準の項目が使っている API 名（小文字）。カスタム項目には使えない。
 * DB の crm_cfd_api_name_reserved と同じ並び（テストで突き合わせる）。
 */
export const CUSTOM_FIELD_RESERVED_API_NAMES: readonly string[] = [
  'namekana__c',
  'corporatenumber__c',
  'archivedat__c',
  'lastnamekana__c',
  'firstnamekana__c',
  'companykana__c',
  'ispostwin__c',
  'isdefault__c',
  'sfid__c',
  'taskapp_id__c',
]

/** 定義のうち、検査・表示に使う列。 */
export interface CustomFieldDefShape {
  api_name: string
  label: string
  data_type: CustomFieldDataType
  picklist_values: string[]
  sort_order: number
}

const API_NAME_PATTERN = /^[A-Za-z]([A-Za-z0-9]|_[A-Za-z0-9])*__c$/
const API_NAME_MAX = 40
const LABEL_MAX = 80
const PICKLIST_MAX_COUNT = 200
const PICKLIST_MAX_LENGTH = 255
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/

const charLength = (s: string) => Array.from(s).length

function isRealDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false
  const last = new Date(y, m, 0).getDate()
  return d <= last
}

// ---------------------------------------------------------------------------
// 定義（API 名・表示名・選択肢）
// ---------------------------------------------------------------------------

/** 入力欄の API 名に、無ければ __c を付ける。空は空のまま。 */
export function apiNameFromInput(input: string): string {
  const t = input.trim()
  if (!t) return ''
  return /__c$/i.test(t) ? t : `${t}__c`
}

/** API 名として使えなければ理由を返す。使えれば null。 */
export function validateApiName(apiName: string): string | null {
  if (!apiName) return 'API 名を入れてください'
  if (charLength(apiName) > API_NAME_MAX) return `API 名は ${API_NAME_MAX} 文字までです`
  if (!API_NAME_PATTERN.test(apiName)) {
    return 'API 名は、英字で始まり、英数字と _（続けて使えません）だけで、最後を __c にしてください'
  }
  if (CUSTOM_FIELD_RESERVED_API_NAMES.includes(apiName.toLowerCase())) {
    return 'この API 名は標準の項目が使っています'
  }
  return null
}

/** 表示名（前後の空白を除いて 1〜80 文字）。使えなければ理由を返す。 */
export function validateLabel(label: string): string | null {
  const t = label.trim()
  if (!t) return '表示名を入れてください'
  if (charLength(t) > LABEL_MAX) return `表示名は ${LABEL_MAX} 文字までです`
  return null
}

/** 選択肢の入力欄（1 行 1 つ）を配列にする。前後の空白と空行は除く。 */
export function parsePicklistText(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s !== '')
}

export function picklistText(values: readonly string[]): string {
  return values.join('\n')
}

/** 選択リストの選択肢（前後の空白を除いたもの）を検査する。ほかの型では検査しない。 */
export function validatePicklistValues(type: CustomFieldDataType, values: readonly string[]): string | null {
  if (type !== 'picklist') return null
  if (values.length < 1) return '選択肢を 1 つ以上入れてください'
  if (values.length > PICKLIST_MAX_COUNT) return `選択肢は ${PICKLIST_MAX_COUNT} 個までです`
  if (values.some((v) => charLength(v) > PICKLIST_MAX_LENGTH)) return `選択肢は 1 つ ${PICKLIST_MAX_LENGTH} 文字までです`
  if (new Set(values).size !== values.length) return '同じ選択肢が重なっています'
  return null
}

export function sortCustomFieldDefs<T extends Pick<CustomFieldDefShape, 'api_name' | 'sort_order'>>(defs: readonly T[]): T[] {
  return [...defs].sort((a, b) => {
    if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order
    return a.api_name < b.api_name ? -1 : a.api_name > b.api_name ? 1 : 0
  })
}

// ---------------------------------------------------------------------------
// 値の検査（crm_merge_custom_fields と同じ規則・理由の文面）
// ---------------------------------------------------------------------------

const STRING_TYPES: readonly CustomFieldDataType[] = ['text', 'textarea', 'email', 'phone', 'url', 'picklist', 'date', 'datetime']

function isValidDateTimeText(text: string): boolean {
  const m = DATETIME_PATTERN.exec(text)
  if (!m) return false
  if (!isRealDate(Number(m[1]), Number(m[2]), Number(m[3]))) return false
  if (m[4] !== undefined) {
    if (Number(m[4]) > 23 || Number(m[5]) > 59) return false
    if (m[6] !== undefined && Number(m[6]) > 59) return false
  }
  return true
}

/** 値が型に合っていなければ理由を返す。合っていれば null。null（消す）は呼ぶ前に分ける。 */
export function validateCustomFieldValue(def: CustomFieldDefShape, value: unknown): string | null {
  const type = def.data_type
  if (STRING_TYPES.includes(type)) {
    if (typeof value !== 'string') return '文字で渡してください'
    if ((type === 'text' || type === 'email' || type === 'phone') && charLength(value) > 255) return '255 文字までです'
    if (type === 'url' && charLength(value) > 2048) return '2048 文字までです'
    if (type === 'textarea' && charLength(value) > 32768) return '32768 文字までです'
    if (type === 'picklist' && !def.picklist_values.includes(value)) {
      return `選択肢（${def.picklist_values.join(' / ')}）のどれかにしてください`
    }
    if (type === 'date') {
      const m = DATE_PATTERN.exec(value)
      if (!m || !isRealDate(Number(m[1]), Number(m[2]), Number(m[3]))) return 'YYYY-MM-DD の実在する日付で渡してください'
    }
    if (type === 'datetime' && !isValidDateTimeText(value)) return '日時（例 2026-10-05T09:00:00+09:00）で渡してください'
    return null
  }
  if (type === 'number' || type === 'currency' || type === 'percent') {
    return typeof value === 'number' && Number.isFinite(value) ? null : '数で渡してください'
  }
  if (type === 'checkbox') {
    return typeof value === 'boolean' ? null : 'true か false で渡してください'
  }
  return null
}

// ---------------------------------------------------------------------------
// 入力欄の文字 → 保存する値
// ---------------------------------------------------------------------------

export type ParsedCustomFieldInput = { ok: true; value: string | number | boolean | null } | { ok: false; message: string }

const FULL_NUMBER_PATTERN = /^-?\d+(\.\d+)?$/

/** 入力欄の中身を保存する値にする。空は null（消す）。チェックは true / false。 */
export function parseCustomFieldInput(def: CustomFieldDefShape, raw: string | boolean): ParsedCustomFieldInput {
  const type = def.data_type
  if (type === 'checkbox') {
    const value = typeof raw === 'boolean' ? raw : raw.trim() === 'true'
    return { ok: true, value }
  }
  const text = (typeof raw === 'string' ? raw : String(raw)).trim()
  if (text === '') return { ok: true, value: null }

  let value: string | number
  if (type === 'number' || type === 'currency' || type === 'percent') {
    const normalized = text.normalize('NFKC').replace(/,/g, '').replace(/\s/g, '')
    if (!FULL_NUMBER_PATTERN.test(normalized)) return { ok: false, message: '数で入れてください' }
    value = Number(normalized)
  } else if (type === 'datetime') {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(text)
    if (!m) return { ok: false, message: '日時で入れてください' }
    const [y, mo, d, h, mi] = m.slice(1).map(Number)
    if (!isRealDate(y, mo, d) || h > 23 || mi > 59) return { ok: false, message: '日時で入れてください' }
    value = localTimestamp(new Date(y, mo - 1, d, h, mi))
  } else {
    value = text
  }

  const reason = validateCustomFieldValue(def, value)
  return reason ? { ok: false, message: reason } : { ok: true, value }
}

// ---------------------------------------------------------------------------
// 値 → 入力欄・表示
// ---------------------------------------------------------------------------

const pad2 = (n: number) => String(n).padStart(2, '0')

function toLocalDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

function plainText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

/** 入力欄に入れる文字。 */
export function customFieldInputText(def: CustomFieldDefShape, value: unknown): string {
  if (value === null || value === undefined) return ''
  if (def.data_type === 'datetime') {
    const d = toLocalDate(value)
    if (!d) return ''
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  if (def.data_type === 'checkbox') return value === true ? 'true' : ''
  return plainText(value)
}

function formatNumber(n: number): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: 20 })
}

/** 読むだけのときの表示の文字。型に合わない値はそのまま文字にする。 */
export function formatCustomFieldValue(def: CustomFieldDefShape, value: unknown): string {
  if (value === null || value === undefined) return ''
  const type = def.data_type
  if ((type === 'number' || type === 'currency' || type === 'percent') && typeof value === 'number') {
    if (type === 'currency') return `${value < 0 ? '-' : ''}¥${formatNumber(Math.abs(value))}`
    if (type === 'percent') return `${formatNumber(value)}%`
    return formatNumber(value)
  }
  if (type === 'checkbox' && typeof value === 'boolean') return value ? 'はい' : 'いいえ'
  if (type === 'date' && typeof value === 'string' && DATE_PATTERN.test(value)) return value.replace(/-/g, '/')
  if (type === 'datetime') {
    const d = toLocalDate(value)
    if (d) return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  return plainText(value)
}

// ---------------------------------------------------------------------------
// 定義と値の突き合わせ
// ---------------------------------------------------------------------------

export interface SplitCustomFieldValues<T extends CustomFieldDefShape> {
  /** 定義のある項目（並びは定義の順）。値が無ければ value は undefined。 */
  defined: { def: T; value: unknown }[]
  /** 定義の無い __c の項目（読むだけで見せる）。キー順。 */
  orphans: { key: string; text: string }[]
}

function asRecord(values: unknown): Record<string, unknown> {
  return values !== null && typeof values === 'object' && !Array.isArray(values) ? (values as Record<string, unknown>) : {}
}

/**
 * custom_fields から、定義の API 名の項目の値を 1 つ選ぶ（表示と、保存失敗時の巻き戻しで共通）。
 * 定義の名前のキーを先に読み、無ければ綴りだけ違うキーを読む。綴り違いが複数あるときは、キーを並べ替えた先頭
 * （キーの並び順に左右されない）。どれも無ければ undefined。
 */
export function pickCustomFieldValue(values: unknown, apiName: string): unknown {
  const record = asRecord(values)
  if (Object.prototype.hasOwnProperty.call(record, apiName)) return record[apiName]
  const lower = apiName.toLowerCase()
  const key = Object.keys(record)
    .filter((k) => k.toLowerCase() === lower)
    .sort()[0]
  return key === undefined ? undefined : record[key]
}

export function splitCustomFieldValues<T extends CustomFieldDefShape>(
  defs: readonly T[],
  values: unknown
): SplitCustomFieldValues<T> {
  const record = asRecord(values)

  // 綴りだけ違うキーが複数あるときの選び方は pickCustomFieldValue（保存失敗時の巻き戻しと共通）
  const defined = sortCustomFieldDefs(defs).map((def) => ({ def, value: pickCustomFieldValue(record, def.api_name) }))

  const known = new Set(defs.map((d) => d.api_name.toLowerCase()))
  const orphans = Object.keys(record)
    .filter((key) => /__c$/i.test(key) && !known.has(key.toLowerCase()))
    .sort()
    .map((key) => ({ key, text: plainText(record[key]) }))

  return { defined, orphans }
}

/** custom_fields から 1 つのキーだけ足す・消す（null で消す）。元は変えない。 */
export function applyCustomFieldChange(
  current: unknown,
  key: string,
  value: string | number | boolean | null | undefined
): Record<string, unknown> {
  const lower = key.toLowerCase()
  const next: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(asRecord(current))) {
    if (k.toLowerCase() !== lower) next[k] = v
  }
  if (value !== null && value !== undefined) next[key] = value
  return next
}

// ---------------------------------------------------------------------------
// エラーの文言
// ---------------------------------------------------------------------------

const DEF_PREFIX = 'custom_field_def: '
const INVALID_PREFIX = 'custom_field_invalid: '

/** DB（PostgREST）のエラーを、画面に出す文にする。分からなければ fallback。 */
export function customFieldErrorMessage(error: unknown, fallback: string): string {
  if (error === null || typeof error !== 'object') return fallback
  const { code, message } = error as { code?: unknown; message?: unknown }
  const text = typeof message === 'string' ? message : ''
  const locked = sfLockedText(error)
  if (locked) return locked
  if (code === '42501') return 'この操作の権限がありません'
  if (code === '22023' || code === '23505') {
    if (text.startsWith(INVALID_PREFIX)) return text.slice(INVALID_PREFIX.length)
    if (text.startsWith(DEF_PREFIX)) return text.slice(DEF_PREFIX.length)
    if (code === '23505') return '同じ API 名の項目が既にあります'
  }
  return fallback
}
