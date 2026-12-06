/**
 * 営業機能（CRM）の一覧で、読み込みの上限を超えた space のときだけ使うサーバー検索の条件づくり。純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 手元の全件で足りる space では使わない（手元で絞るほうが速い）。
 * 手元の検索（accountSearch.ts の normalizeSearchText）は全角半角・大文字小文字・空白・かな種を無視する。
 * SQL の ilike にはそれが無いので、検索語を「そのまま・全角半角をそろえた形・ひらがな・カタカナ」の
 * 4 通りにして OR で当てる（取りこぼしを減らす超集合）。画面側は返ってきた行に手元の絞り込みを重ねる。
 */

/** サーバー検索を始める検索語の最短の長さ（1 文字だと該当が多すぎる） */
export const CRM_SEARCH_MIN_LENGTH = 2
/** サーバー検索で出す最大の件数。これを超えるとき hasMore を立てる（201 件取る） */
export const CRM_SEARCH_LIMIT = 200
/** 打鍵の切れ目を待つ時間（ミリ秒） */
export const CRM_SEARCH_DEBOUNCE_MS = 300
/** 商談・責任者で取引先名から引く取引先の id の最大数（URL が長くなりすぎないように） */
export const CRM_SEARCH_MAX_ACCOUNT_IDS = 50

import { normalizeSearchText } from '@/lib/crm/accountSearch'

export type CrmSearchKind = 'accounts' | 'contacts' | 'leads' | 'opportunities'

export interface CrmSearchTarget {
  table: 'crm_accounts' | 'crm_contacts' | 'crm_leads' | 'crm_opportunities'
  /** ilike で当てる列 */
  columns: readonly string[]
  /** 電話の数字だけの列（検索語が電話番号の形のときだけ当てる）。無ければ null */
  digitsColumn: string | null
}

export const CRM_SEARCH_TARGETS: Record<CrmSearchKind, CrmSearchTarget> = {
  accounts: {
    table: 'crm_accounts',
    columns: ['name', 'name_kana', 'account_number', 'phone'],
    digitsColumn: 'phone_digits',
  },
  contacts: {
    table: 'crm_contacts',
    columns: ['name', 'last_name', 'first_name', 'last_name_kana', 'first_name_kana', 'email', 'phone', 'mobile_phone'],
    digitsColumn: 'phone_digits',
  },
  leads: {
    table: 'crm_leads',
    columns: [
      'name',
      'last_name',
      'first_name',
      'last_name_kana',
      'first_name_kana',
      'company',
      'company_kana',
      'email',
      'phone',
      'mobile_phone',
    ],
    digitsColumn: 'phone_digits',
  },
  opportunities: {
    table: 'crm_opportunities',
    columns: ['name', 'next_step'],
    digitsColumn: null,
  },
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * 検索語 1 つを、PostgREST の `.or()` に入れても条件が壊れない形にする。
 * `,` `(` `)` `"` `\` と、LIKE のワイルドカード `%` `_`、`*`、空白は、すべて `*`（任意の文字列）に置き換える。
 * 取りこぼしは増えず（広めに当たるだけ）、文字列の注入では何も変えられない。連続する `*` は 1 つにし、前後の `*` は落とす。
 * 何も残らないときは空文字を返す。
 */
export function sanitizeSearchTerm(raw: string): string {
  return raw
    .replace(/[\s,()"'\\*%_\u0000-\u001f]/g, '*')
    .replace(/\*+/g, '*')
    .replace(/^\*|\*$/g, '')
}

function toHiragana(value: string): string {
  return value.replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
}

function toKatakana(value: string): string {
  return value.replace(/[ぁ-ゖ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0x60))
}

/** 検索語の言い換え（そのまま・全角半角をそろえた形・ひらがな・カタカナ）。安全な形にして、重複と空を除く */
export function searchTermVariants(raw: string): string[] {
  const trimmed = raw.trim()
  const nfkc = trimmed.normalize('NFKC')
  const candidates = [trimmed, nfkc, toHiragana(nfkc), toKatakana(nfkc)]
  const out: string[] = []
  for (const candidate of candidates) {
    const safe = sanitizeSearchTerm(candidate)
    if (safe !== '' && !out.includes(safe)) out.push(safe)
  }
  return out
}

/** 検索語が、サーバーに問い合わせる条件を満たすか（空白を除いて 2 文字以上で、条件に使える文字が残る） */
export function isServerSearchQuery(query: string): boolean {
  const trimmed = query.trim()
  if (Array.from(trimmed).length < CRM_SEARCH_MIN_LENGTH) return false
  return searchTermVariants(trimmed).length > 0
}

/** 電話番号の形の検索語から数字だけを取り出す（手元の検索と同じ。2 桁未満・電話の形でないときは null） */
function phoneDigitsOf(query: string): string | null {
  const nfkc = query.normalize('NFKC')
  if (!/^[\d\s\-()+－]+$/.test(nfkc)) return null
  const digits = nfkc.replace(/\D/g, '')
  return digits.length >= 2 ? digits : null
}

export interface BuildSearchFilterOptions {
  /** 商談・責任者で、取引先名が検索語に当たった取引先の id（account_id.in.(...) で足す）。uuid 以外は捨てる */
  accountIds?: readonly string[]
}

/**
 * `.or()` に渡す条件の文字列。検索語がサーバー検索の条件を満たさないときは null。
 * 例: `name.ilike.*山田*,name_kana.ilike.*山田*,...`
 */
export function buildCrmSearchFilter(
  kind: CrmSearchKind,
  query: string,
  options: BuildSearchFilterOptions = {}
): string | null {
  if (!isServerSearchQuery(query)) return null
  const target = CRM_SEARCH_TARGETS[kind]
  const terms = searchTermVariants(query)

  const conditions: string[] = []
  for (const column of target.columns) {
    for (const term of terms) conditions.push(`${column}.ilike.*${term}*`)
  }

  const digits = target.digitsColumn ? phoneDigitsOf(query) : null
  if (target.digitsColumn && digits) conditions.push(`${target.digitsColumn}.ilike.*${digits}*`)

  const ids = (options.accountIds ?? []).filter((id) => UUID_RE.test(id)).slice(0, CRM_SEARCH_MAX_ACCOUNT_IDS)
  if ((kind === 'opportunities' || kind === 'contacts') && ids.length > 0) conditions.push(`account_id.in.(${ids.join(',')})`)

  return conditions.join(',')
}

/**
 * 手元の取引先のうち、名前が検索語に当たるものの id（商談・責任者の「取引先名でも探す」用）。
 * 手元の取引先は上限（5,000 件）までなので、取りこぼしがありうる（商談の名前の検索は別に効く）。
 */
export function matchingAccountIds(
  accounts: ReadonlyArray<{ id: string; name: string }>,
  query: string
): string[] {
  const needle = normalizeSearchText(query)
  if (needle === '') return []
  const ids: string[] = []
  for (const account of accounts) {
    if (normalizeSearchText(account.name).includes(needle)) {
      ids.push(account.id)
      if (ids.length >= CRM_SEARCH_MAX_ACCOUNT_IDS) break
    }
  }
  return ids
}

/**
 * サーバーの結果の各行を、手元の一覧に同じ id の行があればそちらに差し替える。
 * 手元の行は画面での直しをすぐ反映しているので、検索結果に出ている行も古い値に戻らない。
 */
export function overlayLocalRows<T extends { id: string }>(serverRows: readonly T[], localRows: readonly T[]): T[] {
  if (serverRows.length === 0 || localRows.length === 0) return serverRows.slice()
  const byId = new Map(localRows.map((row) => [row.id, row]))
  return serverRows.map((row) => byId.get(row.id) ?? row)
}
