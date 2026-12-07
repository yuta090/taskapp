/**
 * CRM の一覧の並べ替え（列の見出しを押して並べる。SF の一覧と同じ）。手元に読み込んだ行に対する純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * URL には `?sort=name`（昇順）・`?sort=-amount`（降順）の形で残す。
 * 空の値（null・空文字）は向きにかかわらず末尾に置く（SF と同じ。降順で空の行が先頭に並ぶのを避ける）。
 */

export type SortDir = 'asc' | 'desc'

export interface CrmSort<K extends string = string> {
  key: K
  dir: SortDir
}

export type SortValue = string | number | null | undefined

export function parseSort<K extends string>(param: string | null, keys: readonly K[]): CrmSort<K> | null {
  if (!param) return null
  const desc = param.startsWith('-')
  const key = desc ? param.slice(1) : param
  if (!(keys as readonly string[]).includes(key)) return null
  return { key: key as K, dir: desc ? 'desc' : 'asc' }
}

export function formatSort(sort: CrmSort | null): string | null {
  if (!sort) return null
  return sort.dir === 'desc' ? `-${sort.key}` : sort.key
}

/** 見出しを押したときの次の並べ方。別の列なら既定の向き、同じ列なら向きを逆にする */
export function nextSort<K extends string>(current: CrmSort<K> | null, key: K, defaultDir: SortDir): CrmSort<K> {
  if (current && current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' }
  return { key, dir: defaultDir }
}

const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' })

function isEmpty(v: SortValue): v is null | undefined | '' {
  return v === null || v === undefined || v === ''
}

function compare(a: Exclude<SortValue, null | undefined>, b: Exclude<SortValue, null | undefined>): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return collator.compare(String(a), String(b))
}

/** 並べ替えた新しい配列を返す（元の配列は変えない）。同じ値どうしは元の順を保つ */
export function sortRows<T>(rows: readonly T[], sort: CrmSort | null, valueOf: (row: T) => SortValue): T[] {
  if (!sort) return rows.slice()
  const sign = sort.dir === 'asc' ? 1 : -1
  return rows
    .map((row, index) => ({ row, index, value: valueOf(row) }))
    .sort((x, y) => {
      const xe = isEmpty(x.value)
      const ye = isEmpty(y.value)
      if (xe || ye) return xe === ye ? x.index - y.index : xe ? 1 : -1
      const c = compare(x.value as string | number, y.value as string | number)
      return c !== 0 ? sign * c : x.index - y.index
    })
    .map((e) => e.row)
}

/**
 * 日時（created_at・updated_at）を並べ替え用の数（マイクロ秒）にする。文字のまま比べると、
 * 小数秒の桁数やタイムゾーンの書き方の違いで前後が逆になる。Date.parse はミリ秒までしか持たないので、
 * DB が持つ 6 桁のうち下 3 桁を小数秒の文字から足す。読めない値は空（末尾）にする
 */
export function timeSortKey(iso: string | null | undefined): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  const frac = /[T ]\d{2}:\d{2}:\d{2}\.(\d+)/.exec(iso)?.[1] ?? ''
  const micro = Number(frac.slice(3, 6).padEnd(3, '0'))
  return t * 1000 + micro
}
