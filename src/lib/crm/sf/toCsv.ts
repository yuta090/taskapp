/**
 * CRM の行を、SF の項目名を見出しにした CSV の文字列にする（一覧の「CSV で書き出す」）。
 * 書き出したものは、取り込み画面（parseCsv → autoMapHeaders → convertRows）でそのまま取り込める。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない
 * （ファイルとして保存する処理は download.ts）。
 *
 * - 列: Id → schema.ts の書ける項目 → 参照先の名前の列 → SfId__c → カスタム項目。
 *   読み取り専用の項目（CreatedDate・IsClosed など）は、取り込めないので出さない
 *   値の形は toSf.ts と同じ（日付 YYYY-MM-DD・日時は ISO の UTC・真偽は true / false）
 * - 参照は uuid の列（ParentId / AccountId / WhatId / WhoId）と、名前の列（Parent.Name / Account.Name / Opportunity.Name / Who.Email）の
 *   両方を出す。uuid の列を左に置く（取り込みは先の列を使うので、同じ space には uuid で正確に結ばれる）
 * - ToDo の関連先が商談のときは WhatId を出さず Opportunity.Name だけを出す（取り込みは WhatId の uuid を取引先として探すため）。
 *   相手がリードのときも WhoId を出さない（責任者として探すため）。この 2 つは、取り込むと名前・メールでだけ結ばれる
 * - RFC 4180（カンマ・改行・引用符を含むセルは引用符で囲み、" は ""）・改行は CRLF・先頭に UTF-8 の BOM（Excel の文字化け対策）
 * - CSV インジェクション対策: 文字列のセルが `=` `+` `-` `@` タブ・CR で始まるときは、先頭に `'` を付ける
 *   （数値はそのまま。取り込み側 fromSf.ts の unescapeCsvInjection が外す）
 */
import type { CustomFieldDefShape } from '@/lib/crm/customFields'
import { sortCustomFieldDefs } from '@/lib/crm/customFields'
import type { SfObjectName } from '@/lib/crm/sf/schema'
import { sfColumnSpecs, toSfRecord } from '@/lib/crm/sf/toSf'

/** 参照先の名前を引く表（無ければ名前の列は空） */
export interface CsvLookups {
  accountNameById?: ReadonlyMap<string, string>
  opportunityNameById?: ReadonlyMap<string, string>
  /** 責任者 id → メール */
  contactEmailById?: ReadonlyMap<string, string>
}

export interface ToCsvOptions {
  /** その種類のカスタム項目の定義（無い __c の鍵も、行にあれば列に足す） */
  defs?: readonly CustomFieldDefShape[]
  lookups?: CsvLookups
}

const BOM = '﻿'
const CRLF = '\r\n'

const INJECTION_NEEDS_QUOTE = /^'*[=+\-@\t\r]/

/**
 * 先頭が数式として読まれる文字（その前に ' が何個あってもよい）の文字列に、先頭の ' を付ける。
 * ' が前にある値にも付けるのは、取り込み側が外す 1 つで元の値に戻るようにするため
 */
export function escapeCsvInjection(value: string): string {
  return INJECTION_NEEDS_QUOTE.test(value) ? `'${value}` : value
}

function quoteCell(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** セルの値を文字にする。文字列だけが数式として読まれうるので、数値・真偽には付けない */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return quoteCell(escapeCsvInjection(value))
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return quoteCell(escapeCsvInjection(JSON.stringify(value)))
}

type Row = Readonly<Record<string, unknown>>

/** 参照先の名前の列（その種類ごと）。get は行から値を出す */
interface NameColumn {
  header: string
  get: (row: Row, lookups: CsvLookups) => string | undefined
}

const idOf = (row: Row, column: string): string | null => {
  const v = row[column]
  return typeof v === 'string' && v !== '' ? v : null
}

const accountName = (column: string): NameColumn['get'] => (row, lookups) => {
  const id = idOf(row, column)
  return id ? lookups.accountNameById?.get(id) : undefined
}

const NAME_COLUMNS: Readonly<Record<SfObjectName, readonly NameColumn[]>> = {
  Account: [{ header: 'Parent.Name', get: accountName('parent_id') }],
  Contact: [{ header: 'Account.Name', get: accountName('account_id') }],
  Opportunity: [{ header: 'Account.Name', get: accountName('account_id') }],
  Lead: [],
  Task: [
    {
      header: 'Account.Name',
      // 関連先が取引先のときだけ（商談のときは Opportunity.Name で結ぶ）
      get: (row, lookups) => (idOf(row, 'what_opportunity_id') ? undefined : accountName('what_account_id')(row, lookups)),
    },
    {
      header: 'Opportunity.Name',
      get: (row, lookups) => {
        const id = idOf(row, 'what_opportunity_id')
        return id ? lookups.opportunityNameById?.get(id) : undefined
      },
    },
    {
      header: 'Who.Email',
      get: (row, lookups) => {
        const id = idOf(row, 'who_contact_id')
        return id ? lookups.contactEmailById?.get(id) : undefined
      },
    },
  ],
}

/** ToDo の WhatId / WhoId は、取り込みで正しく結ばれるほうだけ出す（取引先・責任者） */
function importableTaskRef(sf: string, row: Row): unknown {
  if (sf === 'WhatId') return idOf(row, 'what_opportunity_id') ? null : (row.what_account_id ?? null)
  return row.who_contact_id ?? null
}

/** 行のカスタム項目を、鍵の小文字で引く表にする（綴りの大文字小文字が違う鍵も拾う。完全に一致する鍵を先に採る） */
function customValues(row: Row): Map<string, unknown> {
  const out = new Map<string, unknown>()
  const bag = row.custom_fields
  if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return out
  const entries = Object.entries(bag as Record<string, unknown>)
  for (const [key, value] of entries) {
    const lower = key.toLowerCase()
    if (!out.has(lower)) out.set(lower, value)
  }
  return out
}

export function toCsv(sobject: SfObjectName, rows: readonly object[], options: ToCsvOptions = {}): string {
  const lookups = options.lookups ?? {}
  const typedRows = rows as readonly Row[]
  const specs = sfColumnSpecs(sobject).filter((s) => !s.readOnly)
  const nameColumns = NAME_COLUMNS[sobject]

  const headers: string[] = [...specs.map((s) => s.sf), ...nameColumns.map((c) => c.header), 'SfId__c']
  const taken = new Set(headers.map((h) => h.toLowerCase()))

  // カスタム項目の列: 定義の並び → 定義に無い __c の鍵（行に出てきた順）。標準の列と同じ名前の鍵は足さない
  const customHeaders: string[] = []
  for (const def of sortCustomFieldDefs(options.defs ?? [])) {
    const lower = def.api_name.toLowerCase()
    if (taken.has(lower)) continue
    taken.add(lower)
    customHeaders.push(def.api_name)
  }
  // 定義に無い __c の鍵は、行に出てきた順に足す（綴りは最初に出たもの）
  for (const row of typedRows) {
    const bag = row.custom_fields
    if (!bag || typeof bag !== 'object' || Array.isArray(bag)) continue
    for (const key of Object.keys(bag as Record<string, unknown>)) {
      const lower = key.toLowerCase()
      if (!lower.endsWith('__c') || taken.has(lower)) continue
      taken.add(lower)
      customHeaders.push(key)
    }
  }
  const perRowCustom = typedRows.map(customValues)

  const lines: string[] = [[...headers, ...customHeaders].map(quoteCell).join(',')]

  typedRows.forEach((row, index) => {
    const record = toSfRecord(sobject, row)
    const cells: string[] = []
    for (const spec of specs) {
      const value = sobject === 'Task' && (spec.sf === 'WhatId' || spec.sf === 'WhoId') ? importableTaskRef(spec.sf, row) : record[spec.sf]
      cells.push(cellText(value))
    }
    for (const column of nameColumns) cells.push(cellText(column.get(row, lookups)))
    cells.push(cellText(record.SfId__c))
    const bag = perRowCustom[index]
    for (const header of customHeaders) cells.push(cellText(bag.get(header.toLowerCase())))
    lines.push(cells.join(','))
  })

  return `${BOM}${lines.join(CRLF)}${CRLF}`
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** `crm-<種類の英名の小文字>-<YYYYMMDD-HHmm>.csv`（ローカル時刻） */
export function crmExportFileName(sobject: SfObjectName, at: Date): string {
  const date = `${at.getFullYear()}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}`
  const time = `${pad2(at.getHours())}${pad2(at.getMinutes())}`
  return `crm-${sobject.toLowerCase()}-${date}-${time}.csv`
}
