/**
 * 一覧の「保存する見方」（crm_saved_views）の決まりごと。
 *
 * 見方 = 一覧が今の表示に使っている絞り込みと並べ方を、名前付きで残したもの。
 * 一覧の状態（URL ではない。URL だけ外から変わったときに食い違うため）から拾う。
 * 開いている行（?account= など）や検索語は残さない。どのキーを残すかは種類ごとにここで決める。
 * DB は形だけ見る（文字列だけの object・キーは英小文字と _ で 20 文字まで・10 個まで・値は 200 文字まで）。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・ブラウザに依存しない。
 */

export type SavedViewSobject = 'Account' | 'Contact' | 'Opportunity' | 'Lead' | 'Task'

export type SavedViewFilters = Record<string, string>

/** 1 人・1 space・1 種類で保存できる数（DB の crm_saved_views_limit と同じ） */
export const SAVED_VIEW_MAX = 30

/** 見方の名前の長さの上限（DB の crm_saved_views_name_check と同じ） */
export const SAVED_VIEW_NAME_MAX = 40

const VALUE_MAX = 200

/** 種類ごとに見方へ残す URL のキー */
export const SAVED_VIEW_KEYS: Record<SavedViewSobject, readonly string[]> = {
  Account: ['owner', 'archived', 'sort'],
  Contact: ['owner', 'sort'],
  Lead: ['owner', 'status', 'converted', 'sort'],
  Opportunity: ['owner', 'view', 'attention', 'sort'],
  Task: ['owner', 'status', 'sort'],
}

/**
 * 種類ごとの既定の値（一覧で何も選んでいないときの値）。見方には残さない（無いときと同じに扱う）。
 * 一覧の useState の初期値と合わせる
 */
export const SAVED_VIEW_DEFAULTS: Record<SavedViewSobject, Readonly<Record<string, string>>> = {
  Account: { owner: 'all' },
  Contact: { owner: 'all' },
  Lead: { owner: 'all', status: 'all' },
  Opportunity: { owner: 'all', view: 'open_all', attention: 'all' },
  Task: { owner: 'me', status: 'open' },
}

/**
 * 一覧の今の値（キー → 値）から、その種類の見方に残すキーだけを拾う（空の値・既定の値・長すぎる値は捨てる）。
 * 一覧は自分が表示に使っている値（並べ方は formatSort した形）を渡す
 */
export function pickViewFilters(
  sobject: SavedViewSobject,
  values: Readonly<Record<string, string | null | undefined>>
): SavedViewFilters {
  const out: SavedViewFilters = {}
  for (const key of SAVED_VIEW_KEYS[sobject]) {
    const value = values[key]
    if (value && value.length <= VALUE_MAX && value !== SAVED_VIEW_DEFAULTS[sobject][key]) out[key] = value
  }
  return out
}

/**
 * 見方を当てるときの URL の書き換え（キー → 値、null は消す）。
 * その種類のキーは全部書き換える（見方に無いキーは既定に戻すため消す）。知らないキー・文字列でない値は使わない
 */
export function viewQueryPatch(sobject: SavedViewSobject, filters: Readonly<Record<string, unknown>>): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const key of SAVED_VIEW_KEYS[sobject]) {
    const value = filters[key]
    out[key] = typeof value === 'string' && value !== '' ? value : null
  }
  return out
}

/** 2 つの見方の条件が同じか（キーの順番は問わない） */
export function isSameViewFilters(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  const ak = Object.keys(a)
  const bk = Object.keys(b)
  if (ak.length !== bk.length) return false
  return ak.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k])
}

// DB の btrim(name, E' \t\r\n　') と同じ文字
const TRIM_RE = /^[ \t\r\n　]+|[ \t\r\n　]+$/g

/** 名前を保存する形に直す。空・長すぎるときは null（文字数は DB の char_length と同じくコードポイントで数える） */
export function normalizeSavedViewName(raw: string): string | null {
  const name = raw.replace(TRIM_RE, '')
  const length = Array.from(name).length
  if (length === 0 || length > SAVED_VIEW_NAME_MAX) return null
  return name
}

/** 保存・名前の変更が断られたときに出す文 */
export function savedViewErrorMessage(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  if (code === '23505') return '同じ名前の見方があります'
  if (code === '54000') return `保存できる見方は ${SAVED_VIEW_MAX} 件までです`
  if (code === '42501') return '見方を保存する権限がありません'
  return '見方を保存できませんでした'
}
