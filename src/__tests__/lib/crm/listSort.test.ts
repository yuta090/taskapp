import { describe, expect, it } from 'vitest'
import { formatSort, nextSort, parseSort, sortRows } from '@/lib/crm/listSort'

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
