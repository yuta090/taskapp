/**
 * CRM の行を、SF の項目名を見出しにした CSV の文字列にする（一覧の「CSV で書き出す」）。
 * 書き出したものは、取り込み画面（parseCsv → autoMapHeaders → convertRows）でそのまま取り込める。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない
 * （ファイルとして保存する処理は download.ts）。
 *
 * - 列: Id → schema.ts の書ける項目 → 参照先の名前の列 → TaskAppSfId → カスタム項目。
 *   sf_id の列は `TaskAppSfId`（カスタム項目の `SfId__c` とは別の列。行の custom_fields に `SfId__c` があればカスタム列として出す）
 *   読み取り専用の項目（CreatedDate・IsClosed など）は、取り込めないので出さない
 *   値の形は toSf.ts と同じ（日付 YYYY-MM-DD・日時は ISO の UTC・真偽は true / false）
 * - 参照は uuid の列（ParentId / AccountId / WhatId / WhoId）と、名前の列（Parent.Name / Account.Name / Opportunity.Name / Who.Email）の
 *   両方を出す。uuid の列を左に置く（取り込みは先の列を使うので、同じ space には uuid で正確に結ばれる）
 * - ToDo の WhatId / WhoId は、取引先・商談 / 責任者・リード のどちらか入っているほうの uuid。何を指すかは
 *   What.Type（Account / Opportunity）・Who.Type（Contact / Lead）の列に出す（取り込みはこの列で行き先を決める）。
 *   別の space へ移すときは uuid が使えないので、Opportunity.Name・Who.Email（責任者もリードもメール）で結ぶ
 * - 取引先は、親を子より先に並べる（取り込みは上から順に入れるので、親が後だと結べない）。循環していれば元の順のまま
 * - 取り込みの 1 回の上限（IMPORT_MAX_ROWS）を超える行数は、exportCsvFiles で上限ごとのファイルに分ける
 * - RFC 4180（カンマ・改行・引用符を含むセルは引用符で囲み、" は ""）・改行は CRLF・先頭に UTF-8 の BOM（Excel の文字化け対策）
 * - CSV インジェクション対策: 見出しと文字列のセルが `=` `+` `-` `@`・タブ・CR・LF・全角の `＝＋－＠` で始まるときは、
 *   先頭に `'` を付ける（数値はそのまま。取り込み側 fromSf.ts の unescapeCsvInjection が外す。規則は csvInjection.ts）
 * - 数値は指数表記（1e-7・1e+21）にしない（取り込みは `-?\d+(\.\d+)?` の形だけ読むため。numberText.ts）
 */
import type { CustomFieldDefShape } from '@/lib/crm/customFields'
import { sortCustomFieldDefs } from '@/lib/crm/customFields'
import { escapeCsvInjection } from '@/lib/crm/sf/csvInjection'
import { IMPORT_MAX_ROWS } from '@/lib/crm/sf/importResult'
import { plainNumberText } from '@/lib/crm/sf/numberText'
import { TASKAPP_SF_ID_HEADER, type SfObjectName } from '@/lib/crm/sf/schema'
import { sfColumnSpecs, toSfRecord } from '@/lib/crm/sf/toSf'

/** 参照先の名前を引く表（無ければ名前の列は空） */
export interface CsvLookups {
  accountNameById?: ReadonlyMap<string, string>
  opportunityNameById?: ReadonlyMap<string, string>
  /** 責任者 id → メール */
  contactEmailById?: ReadonlyMap<string, string>
  /** リード id → メール */
  leadEmailById?: ReadonlyMap<string, string>
}

export interface ToCsvOptions {
  /** その種類のカスタム項目の定義（無い __c の鍵も、行にあれば列に足す） */
  defs?: readonly CustomFieldDefShape[]
  lookups?: CsvLookups
}

const BOM = '﻿'
const CRLF = '\r\n'

export { escapeCsvInjection }

function quoteCell(text: string): string {
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** セルの値を文字にする。文字列だけが数式として読まれうるので、数値・真偽には付けない */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return quoteCell(escapeCsvInjection(value))
  if (typeof value === 'number') return plainNumberText(value)
  if (typeof value === 'boolean') return String(value)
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
      header: 'What.Type',
      get: (row) => (idOf(row, 'what_opportunity_id') ? 'Opportunity' : idOf(row, 'what_account_id') ? 'Account' : undefined),
    },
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
      header: 'Who.Type',
      get: (row) => (idOf(row, 'who_contact_id') ? 'Contact' : idOf(row, 'who_lead_id') ? 'Lead' : undefined),
    },
    {
      // 責任者のメール。相手がリードならリードのメール（取り込みは Who.Type で責任者かリードかを決める）
      header: 'Who.Email',
      get: (row, lookups) => {
        const contactId = idOf(row, 'who_contact_id')
        if (contactId) return lookups.contactEmailById?.get(contactId)
        const leadId = idOf(row, 'who_lead_id')
        return leadId ? lookups.leadEmailById?.get(leadId) : undefined
      },
    },
  ],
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

/**
 * 取引先を、親が子より先になるように並べ替える（親が一覧に無い行は元の位置。ほかの順は元のまま）。
 * 親をたどって循環に着く行は、並べ替えずに元の順のまま出す
 */
function parentsFirst(rows: readonly Row[]): readonly Row[] {
  const byId = new Map<string, number>()
  rows.forEach((row, i) => {
    const id = idOf(row, 'id')
    if (id && !byId.has(id)) byId.set(id, i)
  })
  const parentIndex = (i: number): number | undefined => {
    const parent = idOf(rows[i], 'parent_id')
    const at = parent ? byId.get(parent) : undefined
    return at === i ? undefined : at
  }
  // 親をたどって循環に着く行
  const cyclic = new Set<number>()
  rows.forEach((_, start) => {
    const chain: number[] = []
    const seen = new Set<number>()
    let at: number | undefined = start
    while (at !== undefined && !seen.has(at) && !cyclic.has(at)) {
      seen.add(at)
      chain.push(at)
      at = parentIndex(at)
    }
    if (at !== undefined && (seen.has(at) || cyclic.has(at))) for (const i of chain) cyclic.add(i)
  })

  const done = new Set<number>()
  const out: Row[] = []
  rows.forEach((_, start) => {
    if (done.has(start)) return
    // 先に出していない親をさかのぼり、いちばん上から出す
    const stack: number[] = []
    let at: number | undefined = start
    while (at !== undefined && !done.has(at)) {
      stack.push(at)
      at = cyclic.has(at) ? undefined : parentIndex(at)
    }
    while (stack.length > 0) {
      const i = stack.pop() as number
      done.add(i)
      out.push(rows[i])
    }
  })
  return out
}

export function toCsv(sobject: SfObjectName, rows: readonly object[], options: ToCsvOptions = {}): string {
  const lookups = options.lookups ?? {}
  const typedRows = sobject === 'Account' ? parentsFirst(rows as readonly Row[]) : (rows as readonly Row[])
  const specs = sfColumnSpecs(sobject).filter((s) => !s.readOnly)
  const nameColumns = NAME_COLUMNS[sobject]

  const headers: string[] = [...specs.map((s) => s.sf), ...nameColumns.map((c) => c.header), TASKAPP_SF_ID_HEADER]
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

  const lines: string[] = [[...headers, ...customHeaders].map((h) => quoteCell(escapeCsvInjection(h))).join(',')]

  typedRows.forEach((row, index) => {
    const record = toSfRecord(sobject, row)
    const cells: string[] = []
    for (const spec of specs) {
      cells.push(cellText(record[spec.sf]))
    }
    for (const column of nameColumns) cells.push(cellText(column.get(row, lookups)))
    cells.push(cellText(typeof row.sf_id === 'string' && row.sf_id !== '' ? row.sf_id : undefined))
    const bag = perRowCustom[index]
    for (const header of customHeaders) cells.push(cellText(bag.get(header.toLowerCase())))
    lines.push(cells.join(','))
  })

  return `${BOM}${lines.join(CRLF)}${CRLF}`
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** `crm-<種類の英名の小文字>-<YYYYMMDD-HHmm>.csv`（ローカル時刻）。分けるときは、拡張子の前に `-part<番号>` */
export function crmExportFileName(sobject: SfObjectName, at: Date, part?: number): string {
  const date = `${at.getFullYear()}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}`
  const time = `${pad2(at.getHours())}${pad2(at.getMinutes())}`
  return `crm-${sobject.toLowerCase()}-${date}-${time}${part === undefined ? '' : `-part${part}`}.csv`
}

export interface CsvFile {
  fileName: string
  text: string
}

/**
 * 書き出すファイルを作る。取り込みは 1 回 IMPORT_MAX_ROWS 行までなので、それを超えるときは上限ごとに分ける
 * （`-part1` `-part2` …。取引先は、親を先に並べ替えてから分ける）。0 件でも見出しだけの 1 ファイル
 */
export function exportCsvFiles(sobject: SfObjectName, rows: readonly object[], options: ToCsvOptions, at: Date): CsvFile[] {
  const ordered = sobject === 'Account' ? parentsFirst(rows as readonly Row[]) : rows
  if (ordered.length <= IMPORT_MAX_ROWS) return [{ fileName: crmExportFileName(sobject, at), text: toCsv(sobject, ordered, options) }]
  const files: CsvFile[] = []
  for (let from = 0; from < ordered.length; from += IMPORT_MAX_ROWS) {
    files.push({
      fileName: crmExportFileName(sobject, at, files.length + 1),
      text: toCsv(sobject, ordered.slice(from, from + IMPORT_MAX_ROWS), options),
    })
  }
  return files
}
