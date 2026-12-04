/**
 * 責任者の絞り込み。手元に読み込んだ全件に対する純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 10,000 件を毎キー入力で舐めても足りる軽さにするため、比べる文字列は 1 行ごとに作って覚えておく
 * （取引先名が変わったときだけ作り直す）。呼び出し側は useMemo で、入力のたびに通信しない。
 */
import { normalizeSearchText, type OwnerFilter } from '@/lib/crm/accountSearch'

export interface ContactSearchRow {
  id: string
  /** 姓名をつないだ表示名（DB の生成列） */
  name: string
  last_name_kana: string | null
  first_name_kana: string | null
  account_id: string | null
  email: string | null
  phone: string | null
  mobile_phone: string | null
  phone_digits: string | null
  owner_id: string | null
}

export interface ContactFilterOptions {
  /** 'me' = 自分 / 'all' = 全員 / それ以外 = その人の user_id */
  ownerFilter: OwnerFilter
  meId: string | null
  query: string
  /** 取引先の id から取引先名を引く（取引先の全件キャッシュから作る） */
  accountNameOf: (accountId: string | null) => string | null | undefined
}

/** 姓と名のフリガナを半角空白でつなぐ（片方だけでも出す。無ければ空） */
export function kanaOf(row: Pick<ContactSearchRow, 'last_name_kana' | 'first_name_kana'>): string {
  return [row.last_name_kana, row.first_name_kana].filter((v): v is string => !!v && v.trim() !== '').join(' ')
}

function digitsOf(value: string | null | undefined): string {
  if (!value) return ''
  return value.normalize('NFKC').replace(/\D/g, '')
}

interface Haystack {
  accountName: string
  text: string
  digits: string
}

// 行の中身は更新のたびに別のオブジェクトになる（楽観更新が行を作り直す）ので、行をキーにして覚えて問題ない
const haystackCache = new WeakMap<object, Haystack>()

function haystackOf(row: ContactSearchRow, accountName: string): Haystack {
  const cached = haystackCache.get(row)
  if (cached && cached.accountName === accountName) return cached
  // 電話・携帯は文字では比べず、数字だけの列（digits）で比べる（1 桁の検索語が番号に当たらないように）
  const text = [row.name, kanaOf(row), accountName, row.email]
    .map(normalizeSearchText)
    .join('\u0000')
  const digits = row.phone_digits ?? `${digitsOf(row.phone)} ${digitsOf(row.mobile_phone)}`
  const built = { accountName, text, digits }
  haystackCache.set(row, built)
  return built
}

/**
 * 一覧の絞り込み（担当・検索語）。元の並び順を保つ。
 * 検索語は氏名・フリガナ・取引先名・メール・電話（数字だけ）のどれかに部分一致すれば当たり。
 */
export function filterContacts<T extends ContactSearchRow>(rows: readonly T[], options: ContactFilterOptions): T[] {
  const { ownerFilter, meId, accountNameOf } = options
  const needle = normalizeSearchText(options.query)
  const needleDigits = digitsOf(options.query)
  // 電話の数字検索は 2 桁以上のときだけ（1 桁だと番号のほとんどに当たってしまう）
  const useDigits = needleDigits.length >= 2 && /^[\d\s\-()+－]+$/.test(options.query.normalize('NFKC'))

  const wantedOwner = ownerFilter === 'all' ? null : ownerFilter === 'me' ? meId : ownerFilter

  return rows.filter((row) => {
    if (ownerFilter !== 'all' && (wantedOwner == null || row.owner_id !== wantedOwner)) return false
    if (needle === '') return true
    const { text, digits } = haystackOf(row, accountNameOf(row.account_id) ?? '')
    if (text.includes(needle)) return true
    return useDigits && digits.includes(needleDigits)
  })
}
