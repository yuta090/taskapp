/**
 * 取引先の絞り込みと、似た取引先の検出。手元に読み込んだ全件に対する純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 5,000 件を毎キー入力で舐めても足りる軽さにするため、比べる文字列は 1 行ごとに 1 回だけ正規化する
 * （呼び出し側は useMemo で、入力のたびに通信しない）。
 */

export interface AccountSearchRow {
  id: string
  name: string
  name_kana: string | null
  account_number: string | null
  phone: string | null
  phone_digits: string | null
  owner_id: string | null
  archived_at: string | null
}

/** 全角→半角・大文字→小文字・空白除去・カタカナ→ひらがな。検索と類似判定で同じ形にそろえる */
export function normalizeSearchText(value: string | null | undefined): string {
  if (!value) return ''
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[ァ-ヶ]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
}

/** 電話番号は数字だけにして比べる（ハイフン・括弧・全角の違いを越える） */
function digitsOf(value: string | null | undefined): string {
  if (!value) return ''
  return value.normalize('NFKC').replace(/\D/g, '')
}

// 「株式会社」「(株)」などは、同じ会社でも付け外しがまちまちなので類似判定では除く
const COMPANY_MARKERS = /株式会社|有限会社|合同会社|合資会社|合名会社|\(株\)|（株）|\(有\)|（有）|\(合\)|（合）|㈱|㈲/g

function coreName(value: string | null | undefined): string {
  if (!value) return ''
  return normalizeSearchText(value.normalize('NFKC').replace(COMPANY_MARKERS, ''))
}

export type OwnerFilter = 'me' | 'all' | (string & {})

export interface AccountFilterOptions {
  /** 'me' = 自分 / 'all' = 全員 / それ以外 = その人の user_id */
  ownerFilter: OwnerFilter
  meId: string | null
  query: string
  showArchived: boolean
}

/** 検索語の判定に使う、行ごとの検索用の文字列（正規化は 1 回だけ） */
function haystackOf(row: AccountSearchRow): { text: string; digits: string } {
  const text = [row.name, row.name_kana, row.account_number, row.phone].map(normalizeSearchText).join('\u0000')
  const digits = row.phone_digits ?? digitsOf(row.phone)
  return { text, digits }
}

/**
 * 一覧の絞り込み（担当・アーカイブ・検索語）。元の並び順を保つ。
 * 検索語は名前・かな・番号・電話（数字だけ）のどれかに部分一致すれば当たり。
 */
export function filterAccounts<T extends AccountSearchRow>(rows: readonly T[], options: AccountFilterOptions): T[] {
  const { ownerFilter, meId, showArchived } = options
  const needle = normalizeSearchText(options.query)
  const needleDigits = digitsOf(options.query)
  // 電話の数字検索は 2 桁以上のときだけ（1 桁だと番号のほとんどに当たってしまう）
  const useDigits = needleDigits.length >= 2 && /^[\d\s\-()+－]+$/.test(options.query.normalize('NFKC'))

  const wantedOwner = ownerFilter === 'all' ? null : ownerFilter === 'me' ? meId : ownerFilter

  return rows.filter((row) => {
    if (!showArchived && row.archived_at) return false
    if (ownerFilter !== 'all' && (wantedOwner == null || row.owner_id !== wantedOwner)) return false
    if (needle === '') return true
    const { text, digits } = haystackOf(row)
    if (text.includes(needle)) return true
    return useDigits && digits.includes(needleDigits)
  })
}

export interface SimilarInput {
  name: string
  kana?: string | null
  phone?: string | null
}

/**
 * 登録しようとしている取引先に似た、すでにある取引先（名前・かな・電話）。
 * 重複を知らせるためだけで、登録は止めない。アーカイブ済みは出さない。
 */
export function findSimilarAccounts<T extends AccountSearchRow>(
  rows: readonly T[],
  input: SimilarInput,
  limit = 5
): T[] {
  const name = coreName(input.name)
  const kana = normalizeSearchText(input.kana)
  const phone = digitsOf(input.phone)
  const usePhone = phone.length >= 8
  if (name.length < 2 && kana.length < 2 && !usePhone) return []

  const found: T[] = []
  for (const row of rows) {
    if (row.archived_at) continue
    const rowName = coreName(row.name)
    const rowKana = normalizeSearchText(row.name_kana)
    const rowPhone = row.phone_digits ?? digitsOf(row.phone)

    const nameHit =
      name.length >= 2 &&
      ((rowName.length >= 2 && (rowName.includes(name) || name.includes(rowName))) ||
        (rowKana.length >= 2 && rowKana.includes(name)))
    const kanaHit =
      kana.length >= 2 && rowKana.length >= 2 && (rowKana.includes(kana) || kana.includes(rowKana))
    const phoneHit = usePhone && rowPhone === phone

    if (nameHit || kanaHit || phoneHit) {
      found.push(row)
      if (found.length >= limit) break
    }
  }
  return found
}
