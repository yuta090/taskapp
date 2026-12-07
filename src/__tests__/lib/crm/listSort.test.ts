import { describe, expect, it } from 'vitest'
import { formatSort, nextSort, parseSort, sortRows, timeSortKey } from '@/lib/crm/listSort'

const KEYS = ['name', 'amount', 'updated'] as const

describe('parseSort', () => {
  it('「key」は昇順、「-key」は降順として読む', () => {
    expect(parseSort('name', KEYS)).toEqual({ key: 'name', dir: 'asc' })
    expect(parseSort('-amount', KEYS)).toEqual({ key: 'amount', dir: 'desc' })
  })

  it('知らない列・空・null は並べ替えなし（null）にする', () => {
    expect(parseSort('owner', KEYS)).toBeNull()
    expect(parseSort('-', KEYS)).toBeNull()
    expect(parseSort('', KEYS)).toBeNull()
    expect(parseSort(null, KEYS)).toBeNull()
  })
})

describe('formatSort', () => {
  it('parseSort と往復できる', () => {
    expect(formatSort({ key: 'name', dir: 'asc' })).toBe('name')
    expect(formatSort({ key: 'amount', dir: 'desc' })).toBe('-amount')
    expect(formatSort(null)).toBeNull()
  })
})

describe('nextSort', () => {
  it('別の列を押すと、その列の既定の向きで並べる', () => {
    expect(nextSort(null, 'amount', 'desc')).toEqual({ key: 'amount', dir: 'desc' })
    expect(nextSort({ key: 'name', dir: 'asc' }, 'amount', 'desc')).toEqual({ key: 'amount', dir: 'desc' })
  })

  it('同じ列を押すと向きを逆にする', () => {
    expect(nextSort({ key: 'name', dir: 'asc' }, 'name', 'asc')).toEqual({ key: 'name', dir: 'desc' })
    expect(nextSort({ key: 'name', dir: 'desc' }, 'name', 'asc')).toEqual({ key: 'name', dir: 'asc' })
  })
})

describe('sortRows', () => {
  const rows = [
    { id: 'a', name: 'いろは商事', amount: 300 },
    { id: 'b', name: 'あおば工業', amount: null },
    { id: 'c', name: '', amount: 100 },
    { id: 'd', name: 'Acme', amount: 300 },
  ]

  it('並べ替えなし（null）なら元の順のまま、新しい配列を返す', () => {
    const out = sortRows(rows, null, () => null)
    expect(out.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd'])
    expect(out).not.toBe(rows)
  })

  it('数は数として並べ、空の値は向きにかかわらず末尾に置く', () => {
    const get = (r: (typeof rows)[number]) => r.amount
    expect(sortRows(rows, { key: 'amount', dir: 'asc' }, get).map((r) => r.id)).toEqual(['c', 'a', 'd', 'b'])
    expect(sortRows(rows, { key: 'amount', dir: 'desc' }, get).map((r) => r.id)).toEqual(['a', 'd', 'c', 'b'])
  })

  it('同じ値どうしは元の順を保つ（安定）', () => {
    const get = (r: (typeof rows)[number]) => r.amount
    const out = sortRows(rows, { key: 'amount', dir: 'desc' }, get)
    expect(out.indexOf(rows[0])).toBeLessThan(out.indexOf(rows[3]))
  })

  it('文字は日本語の辞書順で並べ、空文字は末尾に置く', () => {
    const get = (r: (typeof rows)[number]) => r.name
    expect(sortRows(rows, { key: 'name', dir: 'asc' }, get).map((r) => r.id)).toEqual(['d', 'b', 'a', 'c'])
    expect(sortRows(rows, { key: 'name', dir: 'desc' }, get).map((r) => r.id)).toEqual(['a', 'b', 'd', 'c'])
  })

  it('文字の中の数字は数の大きさで並べる（案件2 < 案件10）', () => {
    const items = [{ n: '案件10' }, { n: '案件2' }]
    expect(sortRows(items, { key: 'n', dir: 'asc' }, (r) => r.n).map((r) => r.n)).toEqual(['案件2', '案件10'])
  })
})

describe('timeSortKey', () => {
  it('小数秒の桁数が違っても、時刻どおりに並ぶ（文字のままだと逆になる）', () => {
    const a = '2026-12-07T01:00:00.1012+00:00'
    const b = '2026-12-07T01:00:00.12+00:00'
    expect(timeSortKey(b)!).toBeGreaterThan(timeSortKey(a)!)
    const rows = [{ t: a }, { t: b }]
    expect(sortRows(rows, { key: 'updated', dir: 'desc' }, (r) => timeSortKey(r.t)).map((r) => r.t)).toEqual([b, a])
  })

  it('+09:00 表記と UTC 表記が混ざっても、時刻どおり', () => {
    // 10:00+09:00 は 01:00Z。01:30Z はその 30 分あと
    expect(timeSortKey('2026-12-07T10:00:00+09:00')).toBe(timeSortKey('2026-12-07T01:00:00Z'))
    expect(timeSortKey('2026-12-07T01:30:00Z')!).toBeGreaterThan(timeSortKey('2026-12-07T10:00:00+09:00')!)
  })

  it('同じミリ秒の中でも、マイクロ秒の違いで並ぶ（DB は 6 桁まで持つ）', () => {
    const a = '2026-12-07T01:00:00.123100+00:00'
    const b = '2026-12-07T01:00:00.123900+00:00'
    expect(timeSortKey(b)!).toBeGreaterThan(timeSortKey(a)!)
    const rows = [{ t: b }, { t: a }]
    expect(sortRows(rows, { key: 'updated', dir: 'asc' }, (r) => timeSortKey(r.t)).map((r) => r.t)).toEqual([a, b])
    expect(timeSortKey('2026-12-07T10:00:00.5+09:00')).toBe(timeSortKey('2026-12-07T01:00:00.500000Z'))
  })

  it('null・空・読めない文字は null（並べ替えでは末尾）', () => {
    expect(timeSortKey(null)).toBeNull()
    expect(timeSortKey(undefined)).toBeNull()
    expect(timeSortKey('')).toBeNull()
    expect(timeSortKey('あいうえお')).toBeNull()
  })
})
