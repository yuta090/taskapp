/**
 * crm_upsert の入力 1 件（SF の項目名のレコード）を、「どの列に何を書くか」の計画にする純関数。DB は触らない。
 *
 * - 使える項目は crmSf.ts（schema.ts の SF の項目名）だけ。読み取り専用の項目・知らない項目は 400。
 *   例外は `__c` で終わる独自の項目で、標準に無いものは custom_fields に入れる
 * - 値の型は厳しく見る（文字は文字だけ・数は数か数の文字・日付は YYYY-MM-DD・日時は ISO 8601）。
 *   時差の無い日時は日本時間（+09:00）として読む（Web の取り込み fromSf.ts と同じ決めごと）
 * - null は「空にする」。更新では列を空にし、作るときは呼び出し側が捨てる
 * - 参照（OwnerId・AccountId・ParentId・WhatId・WhoId）は、同じ space の行かどうかを DB で確かめる必要があるので、
 *   ここでは「要求」として返す。確かめるのは tools/crm.ts
 * - 入力の誤りは ToolUserError(400)。直し方が分かる日本語にする
 *
 * Web 側の変換（src/lib/crm/sf/fromSf.ts）とは、列の対応が同じであることをテストで見ている
 * （src/__tests__/lib/crm/sf/crmWriteParity.test.ts）。
 */

import { ToolUserError } from '../errors.js'
import {
  CRM_OBJECTS,
  CRM_OBJECT_NAMES,
  findCrmField,
  isCrmObjectName,
  type CrmFieldSpec,
  type CrmObjectName,
} from './crmSf.js'

export type CrmScalar = string | number | boolean | null

/** 1 回に渡せる項目の数・1 つの文字の長さの上限 */
export const CRM_WRITE_MAX_KEYS = 100
export const CRM_WRITE_MAX_STRING = 32000

export type CrmRefTarget = 'owner' | 'account' | 'what' | 'who'

export interface CrmRefRequest {
  /** SF の項目名 */
  sf: string
  target: CrmRefTarget
  /** 書き込む列。what / who は 2 つの列のどちらかに入るので null（呼び出し側が行き先で決める） */
  column: string | null
  /** uuid か SF の Id。null は参照を外す */
  value: string | null
}

export interface CrmWritePlan {
  object: CrmObjectName
  /** uuid の Id（小文字）。あれば更新（無ければ 404） */
  id?: string
  /** uuid でない Id（15 / 18 文字の SF の Id）。同じ space の sf_id で探し、無ければ作る */
  sfIdKey?: string
  /** 直接書く列。値は型を直してある */
  columns: Record<string, CrmScalar>
  refs: CrmRefRequest[]
  /** 独自の項目（__c）。null はその項目を消す印 */
  customFields: Record<string, CrmScalar>
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SF_ID_RE = /^(?:[A-Za-z0-9]{15}|[A-Za-z0-9]{18})$/
const CUSTOM_KEY_RE = /^[A-Za-z][A-Za-z0-9_]*__c$/
const CUSTOM_KEY_MAX = 80
const NUMBER_RE = /^[+-]?(\d+(\.\d+)?|\.\d+)$/
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?)?$/i

const pad2 = (n: number) => String(n).padStart(2, '0')

const bad = (message: string) => new ToolUserError(message, 400)

function isValidYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
}

const REF_TARGETS: Readonly<Record<string, CrmRefTarget>> = {
  OwnerId: 'owner',
  ParentId: 'account',
  AccountId: 'account',
  WhatId: 'what',
  WhoId: 'who',
}

/** 標準の項目名（小文字）。独自の項目がこれと重なると、読むときに隠れてしまうので断る */
function standardNamesLower(object: CrmObjectName): Set<string> {
  const names = new Set<string>(['sfid__c', 'attributes'])
  for (const f of CRM_OBJECTS[object].fields) names.add(f.sf.toLowerCase())
  return names
}

function toText(sf: string, value: CrmScalar): string | null {
  if (value === null) return null
  if (typeof value !== 'string') throw bad(`「${sf}」は文字で渡してください`)
  return value
}

function toNumber(sf: string, value: CrmScalar): number | null {
  if (value === null) return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw bad(`「${sf}」は数で渡してください（例: 1500）`)
    return value
  }
  if (typeof value === 'string' && NUMBER_RE.test(value.trim())) return Number(value.trim())
  throw bad(`「${sf}」は数で渡してください（例: 1500）`)
}

function toBoolean(sf: string, value: CrmScalar): boolean | null {
  if (value === null) return null
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (v === 'true') return true
    if (v === 'false') return false
  }
  throw bad(`「${sf}」は true か false で渡してください`)
}

function toDate(sf: string, value: CrmScalar): string | null {
  if (value === null) return null
  const m = typeof value === 'string' ? DATE_RE.exec(value.trim()) : null
  if (!m || !isValidYmd(Number(m[1]), Number(m[2]), Number(m[3]))) {
    throw bad(`「${sf}」は YYYY-MM-DD の形で渡してください（例: 2026-10-05）`)
  }
  return `${m[1]}-${m[2]}-${m[3]}`
}

function toDatetime(sf: string, value: CrmScalar): string | null {
  if (value === null) return null
  const fail = () => bad(`「${sf}」は ISO 8601 の日時で渡してください（例: 2026-10-05T09:00:00+09:00。時差が無ければ日本時間として読みます）`)
  if (typeof value !== 'string') throw fail()
  const m = DATETIME_RE.exec(value.trim())
  if (!m || !isValidYmd(Number(m[1]), Number(m[2]), Number(m[3]))) throw fail()
  const ymd = `${m[1]}-${m[2]}-${m[3]}`
  if (m[4] === undefined) return `${ymd}T00:00:00+09:00`
  const h = Number(m[4])
  const mi = Number(m[5])
  const s = m[6] === undefined ? 0 : Number(m[6])
  if (h > 23 || mi > 59 || s > 59) throw fail()
  let tz = '+09:00'
  if (m[7]) {
    if (m[7].toUpperCase() === 'Z') tz = '+00:00'
    else {
      const digits = m[7].slice(1).replace(':', '')
      const th = Number(digits.slice(0, 2))
      const tm = Number(digits.slice(2, 4) || '0')
      if (th > 23 || tm > 59) throw fail()
      tz = `${m[7][0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || '00'}`
    }
  }
  return `${ymd}T${pad2(h)}:${m[5]}:${pad2(s)}${tz}`
}

function convertByType(field: CrmFieldSpec, value: CrmScalar): CrmScalar {
  switch (field.type) {
    case 'number':
      return toNumber(field.sf, value)
    case 'boolean':
      return toBoolean(field.sf, value)
    case 'date':
      return toDate(field.sf, value)
    case 'datetime':
      return toDatetime(field.sf, value)
    default:
      return toText(field.sf, value)
  }
}

/** Id の項目。null・空は「指定なし」 */
function readId(value: CrmScalar, plan: CrmWritePlan): void {
  if (value === null || value === '') return
  if (typeof value !== 'string') throw bad('「Id」は uuid か 15 / 18 文字の SF の Id で渡してください')
  const v = value.trim()
  if (UUID_RE.test(v)) {
    plan.id = v.toLowerCase()
  } else if (SF_ID_RE.test(v)) {
    plan.sfIdKey = v
  } else {
    throw bad('「Id」は uuid か 15 / 18 文字の SF の Id で渡してください')
  }
}

function readRef(field: CrmFieldSpec, value: CrmScalar, plan: CrmWritePlan): void {
  const target = REF_TARGETS[field.sf]
  const column = target === 'what' || target === 'who' ? null : field.columns[0]
  if (value === null) {
    plan.refs.push({ sf: field.sf, target, column, value: null })
    return
  }
  if (target === 'owner') {
    if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
      throw bad(`「${field.sf}」は uuid で渡してください（担当者の uuid）`)
    }
    plan.refs.push({ sf: field.sf, target, column, value: value.trim().toLowerCase() })
    return
  }
  if (typeof value !== 'string' || !(UUID_RE.test(value.trim()) || SF_ID_RE.test(value.trim()))) {
    throw bad(`「${field.sf}」は uuid か 15 / 18 文字の SF の Id で渡してください`)
  }
  const v = value.trim()
  plan.refs.push({ sf: field.sf, target, column, value: UUID_RE.test(v) ? v.toLowerCase() : v })
}

/**
 * レコード 1 件を計画にする。object は Account / Contact / Opportunity / Lead / Task。
 * record は SF の項目名 → スカラー（文字・数・真偽・null）。
 */
export function planCrmWrite(object: string, record: Readonly<Record<string, CrmScalar>>): CrmWritePlan {
  if (!isCrmObjectName(object)) {
    throw bad(`object は ${CRM_OBJECT_NAMES.join(' / ')} のどれかにしてください`)
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw bad('record は「項目名: 値」の形で 1 件だけ渡してください')
  }

  const keys = Object.keys(record)
  if (keys.length > CRM_WRITE_MAX_KEYS) {
    throw bad(`1 回に渡せる項目は ${CRM_WRITE_MAX_KEYS} までです`)
  }

  const plan: CrmWritePlan = { object, columns: {}, refs: [], customFields: {} }
  const standard = standardNamesLower(object)
  let idKeyRaw: string | null = null

  for (const key of keys) {
    const value = record[key]
    if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw bad(`「${key}」の値は、文字・数・true / false・null のどれかにしてください（配列やオブジェクトは渡せません）`)
    }
    if (typeof value === 'string' && value.length > CRM_WRITE_MAX_STRING) {
      throw bad(`「${key}」が長すぎます（最大 ${CRM_WRITE_MAX_STRING} 文字）`)
    }

    if (key === 'SfId__c') {
      if (value !== null && (typeof value !== 'string' || value.trim() === '' || value.length > 255)) {
        throw bad('「SfId__c」は 1〜255 文字の文字で渡してください')
      }
      plan.columns.sf_id = value === null ? null : (value as string).trim()
      continue
    }

    const field = findCrmField(object, key)
    if (field) {
      if (field.readOnly) {
        throw bad(`「${key}」は読み取り専用で、書き込めません（DB が決める値です）`)
      }
      if (field.sf === 'Id') {
        readId(value, plan)
        idKeyRaw = plan.sfIdKey ?? null
        continue
      }
      if (field.type === 'ref') {
        readRef(field, value, plan)
        continue
      }
      let converted = convertByType(field, value)
      // 説明は not null の列。空にするときは空の文字にする
      if (field.columns[0] === 'description' && converted === null) converted = ''
      plan.columns[field.columns[0]] = converted
      continue
    }

    if (key === 'attributes') {
      throw bad('「attributes」は付けないでください')
    }
    if (key.endsWith('__c') && CUSTOM_KEY_RE.test(key) && key.length <= CUSTOM_KEY_MAX) {
      if (standard.has(key.toLowerCase())) {
        throw bad(`「${key}」は標準の項目と名前が重なります。別の名前にしてください`)
      }
      plan.customFields[key] = value
      continue
    }
    if (key.endsWith('__c')) {
      throw bad(`「${key}」は独自の項目の名前として使えません（英字で始まり、英数字と _ だけ。最後は __c）`)
    }
    throw bad(`「${key}」は使えない項目です。使える項目は crm_describe で確かめてください`)
  }

  if (idKeyRaw !== null && plan.columns.sf_id !== undefined && plan.columns.sf_id !== idKeyRaw) {
    throw bad('「Id」と「SfId__c」が食い違っています。同じ SF の Id にするか、どちらかを外してください')
  }

  return plan
}
