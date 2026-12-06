/**
 * 営業機能（CRM）の横断検索（rpc_crm_search）の、画面側の取り決め。純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 1 つの space の中で、取引先・責任者・リード（未変換のみ）・商談を種類ごとに上位 10 件まで探す。
 * 各一覧の検索欄（手元の全件を絞る・上限を超えた space だけ serverSearch.ts）とは別の入口。
 */

/** 検索を始める検索語の最短の長さ（DB 側の rpc_crm_search も同じ。1 文字だと該当が多すぎる） */
export const CRM_GLOBAL_SEARCH_MIN_LENGTH = 2
/** 打鍵の切れ目を待つ時間（ミリ秒） */
export const CRM_GLOBAL_SEARCH_DEBOUNCE_MS = 250
/** 種類ごとの最大の件数（DB 側の limit 10 と同じ。これと同数なら、まだ該当があるかもしれない） */
export const CRM_GLOBAL_SEARCH_PER_KIND = 10

export type CrmGlobalSearchKind = 'account' | 'contact' | 'lead' | 'opportunity'

/** rpc_crm_search の 1 行。subtitle / extra は表に出す補足（種類ごとの中身は下の COLUMNS） */
export interface CrmSearchHit {
  kind: CrmGlobalSearchKind
  id: string
  title: string
  subtitle: string
  extra: string
}

export interface CrmGlobalSearchKindMeta {
  kind: CrmGlobalSearchKind
  /** 節の見出し・タブの名前 */
  label: string
  /** 行き先のタブ（/crm/<tab>） */
  tab: 'accounts' | 'contacts' | 'leads' | 'opportunities'
  /** そのタブで Inspector を開く URL のクエリ名（各一覧の ?account= など） */
  param: 'account' | 'contact' | 'lead' | 'opportunity'
  /** 結果の表の列の見出し（名前・subtitle・extra の順） */
  columns: readonly [string, string, string]
}

/** 並びは 取引先 / 責任者 / リード / 商談（検索結果ページの節の順でもある） */
export const CRM_GLOBAL_SEARCH_KINDS: readonly CrmGlobalSearchKindMeta[] = [
  { kind: 'account', label: '取引先', tab: 'accounts', param: 'account', columns: ['取引先名', '電話', '業種'] },
  { kind: 'contact', label: '責任者', tab: 'contacts', param: 'contact', columns: ['名前', '取引先', 'メール'] },
  { kind: 'lead', label: 'リード', tab: 'leads', param: 'lead', columns: ['名前', '会社', 'メール'] },
  { kind: 'opportunity', label: '商談', tab: 'opportunities', param: 'opportunity', columns: ['商談名', '取引先', 'フェーズ'] },
]

const META_BY_KIND = new Map(CRM_GLOBAL_SEARCH_KINDS.map((meta) => [meta.kind, meta]))

/** 前後の空白（全角を含む）を除く */
export function trimSearchQuery(raw: string): string {
  return raw.replace(/^[\s　]+|[\s　]+$/g, '')
}

/** 検索語が、問い合わせる条件（前後の空白を除いて 2 文字以上）を満たすか */
export function isGlobalSearchQuery(raw: string): boolean {
  return Array.from(trimSearchQuery(raw)).length >= CRM_GLOBAL_SEARCH_MIN_LENGTH
}

/** 行を押したときの行き先。その種類のタブへ移り、その行の Inspector を開く（各一覧が ?account= などを読む） */
export function searchHitHref(basePath: string, hit: Pick<CrmSearchHit, 'kind' | 'id'>): string {
  const meta = META_BY_KIND.get(hit.kind)
  if (!meta) return `${basePath}/crm/search`
  return `${basePath}/crm/${meta.tab}?${meta.param}=${encodeURIComponent(hit.id)}`
}

/** Enter を押したときの行き先（検索結果ページ） */
export function searchPageHref(basePath: string, query: string): string {
  return `${basePath}/crm/search?q=${encodeURIComponent(trimSearchQuery(query))}`
}

/** 結果を種類ごとにまとめる。4 種類すべてのキーを持つ。知らない種類は捨てる。種類の中の並びは返ってきた順 */
export function groupSearchHits(hits: readonly CrmSearchHit[]): Record<CrmGlobalSearchKind, CrmSearchHit[]> {
  const grouped: Record<CrmGlobalSearchKind, CrmSearchHit[]> = { account: [], contact: [], lead: [], opportunity: [] }
  for (const hit of hits) {
    if (META_BY_KIND.has(hit.kind)) grouped[hit.kind].push(hit)
  }
  return grouped
}
