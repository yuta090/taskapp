/**
 * CSV（SF の取り込み・書き出しの形）の 1 行を、rpc_crm_import に渡す行に変える。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 日付は文字列で組む（toISOString は UTC に変換されて 1 日ずれるので使わない）。
 *
 * 決めごと:
 * - 空のセルは鍵ごと落とす（取り込みで既存の値を空にしない）
 * - 読めない日付・数値・真偽は、そのまま送る。DB が行ごとに「値の形が違います」で断る
 * - 同じ鍵に当たる列が複数あるときは、先に出た空でない列を使う
 * - 時差の無い日時は日本時間として読む
 * - 定義のあるカスタム項目の列（見出しが API 名と大文字小文字を除いて一致）は、定義の型にして送る
 *   （数・通貨・割合 → 数／チェック → 真偽／日付・日時 → 受け付ける形）。変えられないセルは送る前に行のエラーにする。
 *   定義の無い列は文字のまま
 * - 書き出し（toCsv.ts）が CSV インジェクション対策で文字列の先頭に付けた `'` は、取り込みで外す
 *   （`'` の直後が `=` `+` `-` `@` タブ・CR のときだけ）
 */
import { CUSTOM_FIELD_RESERVED_API_NAMES, validateCustomFieldValue, type CustomFieldDefShape } from '@/lib/crm/customFields'
import { unescapeCsvInjection } from '@/lib/crm/sf/csvInjection'
import { plainNumberText } from '@/lib/crm/sf/numberText'
import {
  findFieldByLabel,
  findFieldBySfName,
  findReadOnlyByName,
  TASKAPP_SF_ID_HEADER,
  type SfField,
  type SfObjectName,
} from '@/lib/crm/sf/schema'

/** 列ごとの取り込み先 */
export type MappingTarget =
  | { kind: 'field'; sf: string }
  | { kind: 'custom' }
  /** 外部 ID（sf_id）。値が uuid の形でも、id ではなく常に sf_id に入れる（書き出しの TaskAppSfId 列） */
  | { kind: 'sfid' }
  | { kind: 'skip' }

export const SKIP_TARGET: MappingTarget = { kind: 'skip' }
export const CUSTOM_TARGET: MappingTarget = { kind: 'custom' }
export const SFID_TARGET: MappingTarget = { kind: 'sfid' }
export const fieldTarget = (sf: string): MappingTarget => ({ kind: 'field', sf })

export type ImportRow = Record<string, unknown>

/** 送る前に変えられなかったセル（見出しと理由） */
export interface CellError {
  header: string
  message: string
  /** reference: 移すときに参照が外れる行（列を「取り込まない」にしても直らず、元のプロジェクトで書き出し直す） */
  kind?: 'reference'
}

/** 取り込み先の種類の、カスタム項目の定義（型に合わせて送るために使う） */
export type CustomDefs = readonly CustomFieldDefShape[]

// 行ごとに作り直さない（2,000 行 × 列の数だけ引くため）
const defIndexCache = new WeakMap<CustomDefs, Map<string, CustomFieldDefShape>>()

function defIndex(defs: CustomDefs): Map<string, CustomFieldDefShape> {
  let index = defIndexCache.get(defs)
  if (!index) {
    index = new Map(defs.map((d) => [d.api_name.toLowerCase(), d]))
    defIndexCache.set(defs, index)
  }
  return index
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 見出しの前後の空白と BOM を外し、書き出しが付けた先頭の ' も外す（見出しにも CSV インジェクション対策を付けるため） */
function cleanHeader(header: string): string {
  return unescapeCsvInjection(header.replace(/^﻿/, '').trim())
}

/** 全角の数字・記号を半角にし、ハイフンの仲間を - にそろえ、前後の空白を取る */
function fold(value: string): string {
  return value.normalize('NFKC').replace(/[‐-―−]/g, '-').trim()
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** 日付の部分を読む。日付のあとに続く文字（時刻など）も返す。読めなければ null */
function parseDatePart(value: string): { ymd: string; rest: string } | null {
  const folded = fold(value)
  const compact = /^(\d{4})(\d{2})(\d{2})$/.exec(folded)
  const m = compact ?? /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})日?/.exec(folded)
  if (!m) return null
  const rest = folded.slice(m[0].length)
  if (rest !== '' && !/^[T\s]/i.test(rest)) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (!isValidYmd(y, mo, d)) return null
  return { ymd: `${m[1]}-${pad2(mo)}-${pad2(d)}`, rest }
}

/** 日付: `2026/10/5`・`2026-10-05`・`2026年10月5日` → `2026-10-05`。読めなければそのまま返す */
export function normalizeDate(value: string): string {
  return parseDatePart(value)?.ymd ?? value
}

/** 日時: `2026-10-05T09:00:00.000+0000` → `2026-10-05T09:00:00+00:00`（小数秒は残す: `.123Z` → `:00.123+00:00`）。読めなければそのまま返す */
export function normalizeDatetime(value: string): string {
  const parsed = parseDatePart(value)
  if (!parsed) return value
  const { ymd, rest } = parsed
  if (rest === '') return `${ymd}T00:00:00+09:00`
  const t = /^[T\s]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(rest)
  if (!t) return value
  const h = Number(t[1])
  const mi = Number(t[2])
  const s = t[3] == null ? 0 : Number(t[3])
  if (h > 23 || mi > 59 || s > 59) return value
  let tz = '+09:00'
  if (t[5]) {
    if (t[5].toUpperCase() === 'Z') tz = '+00:00'
    else {
      const digits = t[5].slice(1).replace(':', '')
      tz = `${t[5][0]}${digits.slice(0, 2)}:${digits.slice(2, 4) || '00'}`
    }
  }
  // 小数秒は残す（全部 0 の .000 だけは値が変わらないので落とす）
  const fraction = t[4] && /[1-9]/.test(t[4]) ? `.${t[4]}` : ''
  return `${ymd}T${pad2(h)}:${t[2]}:${pad2(s)}${fraction}${tz}`
}

/** 数値: `,` `¥` `円` `%` と空白を除き、全角数字を半角にして数にする。読めなければそのまま返す */
export function normalizeNumber(value: string): number | string {
  const cleaned = fold(value).replace(/[,¥円%\s]/g, '')
  return /^[+-]?(\d+(\.\d+)?|\.\d+)$/.test(cleaned) ? Number(cleaned) : value
}

/** 十進の数の文字を、符号・先頭の 0・小数の末尾の 0 をそろえた形にする（0 は符号なし） */
function canonicalDecimal(sign: string, int: string, frac: string): string {
  const i = int.replace(/^0+/, '') || '0'
  const f = frac.replace(/0+$/, '')
  const body = f === '' ? i : `${i}.${f}`
  return body === '0' ? '0' : `${sign === '-' ? '-' : ''}${body}`
}

/**
 * 数にすると桁が落ちるセルか（落ちるなら、取り込まずに行のエラーにする）。
 * 文字を数にして、書き出しと同じ書き方（plainNumberText）で文字に戻し、十進の表記が元と同じかで決める。
 * 画面で保存できる数（0.3333333333333333 など。JavaScript が戻せる最短の表記）は、書き出して取り込んでも落ちない。
 */
export function losesNumberPrecision(value: string): boolean {
  const cleaned = fold(value).replace(/[,¥円%\s]/g, '')
  const m = /^([+-]?)(\d*)(?:\.(\d+))?$/.exec(cleaned)
  if (!m || (m[2] === '' && m[3] === undefined)) return false
  const number = Number(cleaned)
  if (!Number.isFinite(number)) return true
  const back = /^(-?)(\d+)(?:\.(\d+))?$/.exec(plainNumberText(number))
  if (!back) return true
  return canonicalDecimal(m[1], m[2], m[3] ?? '') !== canonicalDecimal(back[1], back[2], back[3] ?? '')
}

const TRUE_WORDS = new Set(['true', '1', 'はい', '○', '〇', 'yes', 'y'])
const FALSE_WORDS = new Set(['false', '0', 'いいえ', '×', 'no', 'n'])

/** 真偽: true / 1 / はい / ○ → true。false / 0 / いいえ / × → false。読めなければそのまま返す */
export function normalizeBoolean(value: string): boolean | string {
  const key = fold(value).toLowerCase()
  if (TRUE_WORDS.has(key)) return true
  if (FALSE_WORDS.has(key)) return false
  return value
}

function normalizeByType(field: SfField, raw: string): unknown {
  switch (field.type) {
    case 'number':
      return normalizeNumber(raw)
    case 'date':
      return normalizeDate(raw)
    case 'datetime':
      return normalizeDatetime(raw)
    case 'boolean':
      return normalizeBoolean(raw)
    default:
      return raw
  }
}

/** 定義のあるカスタム項目のセルを、定義の型の値にする。変えられなければ理由を返す（値は読めた形のまま） */
function convertCustomCell(def: CustomFieldDefShape, raw: string): { value: unknown; error: string | null } {
  let value: unknown = raw
  switch (def.data_type) {
    case 'number':
    case 'currency':
    case 'percent':
      if (losesNumberPrecision(raw)) {
        return { value: raw, error: '桁数が多く、数にすると値が変わります（有効桁はおよそ 15〜17 桁までです）' }
      }
      value = normalizeNumber(raw)
      break
    case 'checkbox':
      value = normalizeBoolean(raw)
      break
    case 'date':
      value = normalizeDate(raw)
      break
    case 'datetime':
      value = normalizeDatetime(raw)
      break
    default:
      break
  }
  return { value, error: validateCustomFieldValue(def, value) }
}

export { unescapeCsvInjection }

/** 別の space に移すとき、取り込まない列（Id と、space 固有の行を指す uuid の参照列。OwnerId は人の uuid なので含めない）。見出しは小文字で比べる */
const UUID_COLUMN_HEADERS = new Set(['id', 'parentid', 'accountid', 'whatid', 'whoid', 'contactid', 'opportunityid'])

/**
 * 「別のプロジェクトから移す」: Id と uuid の参照列（ParentId / AccountId / WhatId / WhoId / ContactId / OpportunityId）を「取り込まない」にする。
 * uuid は元の space の行を指すので、移した先では使えない。名前の列（Parent.Name など）で結ばれ、行は新規になる。
 * TaskAppSfId（書き出しの sf_id の列。外部 ID の項目に対応づけた列）は見出しで判定するので残る。もとの配列は書き換えない。
 * オフに戻すときは autoMapHeaders をやり直す。
 */
export function skipUuidColumns(headers: readonly string[], targets: readonly MappingTarget[]): MappingTarget[] {
  return targets.map((target, i) =>
    UUID_COLUMN_HEADERS.has(cleanHeader(headers[i] ?? '').toLowerCase()) ? SKIP_TARGET : target
  )
}

/** 対応表の初期値。見出しが SF 名（大文字小文字は無視）か日本語ラベルに一致した項目を選ぶ */
export function autoMapHeader(sobject: SfObjectName, header: string): MappingTarget {
  const h = cleanHeader(header)
  if (h === '') return SKIP_TARGET
  // 書き出しの sf_id の列。値が uuid の形でも常に sf_id に入れる（`SfId__c` は、これまでどおりカスタム項目）
  if (h.toLowerCase() === TASKAPP_SF_ID_HEADER.toLowerCase()) return SFID_TARGET
  const field = findFieldBySfName(sobject, h) ?? findFieldByLabel(sobject, h)
  if (field) return fieldTarget(field.sf)
  if (findReadOnlyByName(sobject, h)) return SKIP_TARGET
  if (/__c$/i.test(h)) return CUSTOM_TARGET
  return SKIP_TARGET
}

export function autoMapHeaders(sobject: SfObjectName, headers: readonly string[]): MappingTarget[] {
  return headers.map((h) => autoMapHeader(sobject, h))
}

/**
 * CSV の 1 行（見出しとセルを並びで対応させる）を、RPC の行にする。
 * targets は列ごとの取り込み先（headers と同じ並び）。defs を渡すと、定義のあるカスタム項目を定義の型にする。
 */
export function convertRow(
  sobject: SfObjectName,
  headers: readonly string[],
  cells: readonly string[],
  targets: readonly MappingTarget[],
  defs?: CustomDefs
): ImportRow {
  return convertRowChecked(sobject, headers, cells, targets, defs).row
}

export interface ConvertOptions {
  /**
   * 別のプロジェクトから移す取り込み。次の 2 つを、送る前の行のエラーにする（黙って落とさない）
   * - 元の uuid（ParentId・AccountId・WhatId・WhoId）があるのに、引き直す列（Parent.Name・Account.Name・Opportunity.Name・Who.Email）が全部空で、参照が外れる行
   * - 移す先に定義の無い `__c` の列に値がある行（定義が無いと、型が変わって保存される）
   */
  move?: boolean
}

export const MOVE_NO_DEFINITION_MESSAGE = 'この項目は移行先に定義がありません。先に設定で作ってください'
/** 予約された API 名（SfId__c など）は、定義を作れない */
export const MOVE_RESERVED_NAME_MESSAGE =
  'この見出しは予約された API 名で、定義を作れません。見出しを予約されていない API 名に変え、移行先にその名前で定義を作ってください'

/** 元の WhatId / WhoId（移すときは取り込まない列）の値。見出しの綴りの大文字小文字は問わない */
function sourceRefValue(headers: readonly string[], cells: readonly string[], name: MoveRefCheck['source']): string {
  for (let i = 0; i < headers.length; i += 1) {
    if (cleanHeader(headers[i]).toLowerCase() !== name) continue
    const raw = unescapeCsvInjection((cells[i] ?? '').trim())
    if (raw !== '') return raw
  }
  return ''
}

interface MoveRefCheck {
  /** 元の uuid の列の見出し（小文字） */
  source: 'parentid' | 'accountid' | 'whatid' | 'whoid'
  header: string
  /** 引き直した参照の鍵。どれか 1 つでもあれば、外れない */
  keys: readonly string[]
  message: string
}

const NO_REF_CHECKS: readonly MoveRefCheck[] = []

/** 移すときに、元の uuid があるのに引き直す列が全部空だと外れる参照（Id を外す参照は、この表の 4 つで全部） */
const MOVE_REF_CHECKS: Readonly<Record<SfObjectName, readonly MoveRefCheck[]>> = {
  Account: [
    { source: 'parentid', header: 'ParentId', keys: ['parent_ref'], message: '親取引先を引き直す列（Parent.Name）が空で、親が外れます' },
  ],
  Contact: [
    { source: 'accountid', header: 'AccountId', keys: ['account_ref'], message: '取引先を引き直す列（Account.Name）が空で、取引先が外れます' },
  ],
  Opportunity: [
    { source: 'accountid', header: 'AccountId', keys: ['account_ref'], message: '取引先を引き直す列（Account.Name）が空で、取引先が外れます' },
  ],
  Lead: NO_REF_CHECKS,
  Task: [
    {
      source: 'whatid',
      header: 'WhatId',
      keys: ['what_account_ref', 'what_opportunity_ref'],
      message: '関連先を引き直す列（Account.Name・Opportunity.Name）が空で、関連先が外れます',
    },
    {
      source: 'whoid',
      header: 'WhoId',
      keys: ['who_contact_ref', 'who_lead_ref'],
      message: '相手を引き直す列（Who.Email）が空で、責任者・リードが外れます（メールの無い相手は、先にメールを入れてください）',
    },
  ],
}

/** convertRow に加えて、定義の型に変えられなかったセルを返す（送る前に画面に出す） */
export function convertRowChecked(
  sobject: SfObjectName,
  headers: readonly string[],
  cells: readonly string[],
  targets: readonly MappingTarget[],
  defs?: CustomDefs,
  options: ConvertOptions = {}
): { row: ImportRow; errors: CellError[] } {
  const errors: CellError[] = []
  const index = defs && defs.length > 0 ? defIndex(defs) : null
  const out: ImportRow = {}
  const custom: Record<string, unknown> = {}
  const setOnce = (bag: Record<string, unknown>, key: string, value: unknown) => {
    if (!(key in bag)) bag[key] = value
  }

  // 関連先・相手の種類の列（What.Type / Who.Type）。WhatId / WhoId より右にあっても効かせるため、先に読む
  const typeOf = (sf: string): string => {
    for (let i = 0; i < headers.length; i += 1) {
      const target = targets[i]
      if (target?.kind !== 'field' || target.sf !== sf) continue
      const text = unescapeCsvInjection((cells[i] ?? '').trim()).toLowerCase()
      if (text !== '') return text
    }
    return ''
  }
  const whatType = sobject === 'Task' ? typeOf('What.Type') : ''
  const whoType = sobject === 'Task' ? typeOf('Who.Type') : ''

  for (let i = 0; i < headers.length; i += 1) {
    const raw = unescapeCsvInjection((cells[i] ?? '').trim())
    if (raw === '') continue
    const target = targets[i] ?? SKIP_TARGET
    if (target.kind === 'skip') continue
    if (target.kind === 'custom') {
      const key = cleanHeader(headers[i])
      if (key === '') continue
      const def = index?.get(key.toLowerCase())
      if (!def) {
        if (options.move) {
          const reserved = CUSTOM_FIELD_RESERVED_API_NAMES.includes(key.toLowerCase())
          errors.push({ header: key, message: reserved ? MOVE_RESERVED_NAME_MESSAGE : MOVE_NO_DEFINITION_MESSAGE })
        }
        setOnce(custom, key, raw)
        continue
      }
      const cell = convertCustomCell(def, raw)
      if (cell.error) errors.push({ header: key, message: cell.error })
      setOnce(custom, def.api_name, cell.value)
      continue
    }
    if (target.kind === 'sfid') {
      setOnce(out, 'sf_id', raw)
      continue
    }
    const field = findFieldBySfName(sobject, target.sf)
    if (!field) continue

    if (field.sf === 'Id') {
      if (UUID_RE.test(raw)) setOnce(out, 'id', raw.toLowerCase())
      else setOnce(out, 'sf_id', raw)
    } else if (field.column === 'owner_id') {
      if (UUID_RE.test(raw)) setOnce(out, 'owner_id', raw.toLowerCase())
      else setOnce(custom, 'OwnerId__orig', raw)
    } else if (field.column === 'what_type' || field.column === 'who_type') {
      // 関連先・相手の種類。WhatId / WhoId の行き先を決めるだけで、行には載せない
      continue
    } else if (field.column === 'what_ref') {
      // 種類（What.Type）があればそれに従う。無ければ、先頭 006 は商談（uuid は先頭が偶然 006 でも取引先として送る）
      const opportunity =
        whatType === 'opportunity' ? true : whatType === 'account' ? false : !UUID_RE.test(raw) && raw.startsWith('006')
      setOnce(out, opportunity ? 'what_opportunity_ref' : 'what_account_ref', raw)
    } else if (field.column === 'who_ref') {
      const lead = whoType === 'lead' ? true : whoType === 'contact' ? false : !UUID_RE.test(raw) && raw.startsWith('00Q')
      setOnce(out, lead ? 'who_lead_ref' : 'who_contact_ref', raw)
    } else if (field.column === 'who_contact_ref' && whoType === 'lead') {
      // 相手がリードなら、メールでリードを探す
      setOnce(out, 'who_lead_ref', raw)
    } else {
      setOnce(out, field.column, normalizeByType(field, raw))
    }
  }

  if (options.move) {
    for (const check of MOVE_REF_CHECKS[sobject]) {
      if (sourceRefValue(headers, cells, check.source) === '') continue
      if (check.keys.some((key) => key in out)) continue
      errors.push({ header: check.header, message: check.message, kind: 'reference' })
    }
  }

  if (Object.keys(custom).length > 0) out.custom_fields = custom
  return { row: out, errors }
}

export function convertRows(
  sobject: SfObjectName,
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  targets: readonly MappingTarget[],
  defs?: CustomDefs
): ImportRow[] {
  return rows.map((cells) => convertRow(sobject, headers, cells, targets, defs))
}
