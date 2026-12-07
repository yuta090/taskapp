import { describe, it, expect } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { isListTruncated, markTruncated, shareTruncatedMark } from '@/lib/crm/fetchTruncated'

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}` }))

describe('isListTruncated', () => {
  it('印が付いていればそれ（配列の長さより優先）。印が無ければ長さが上限以上か', () => {
    expect(isListTruncated(markTruncated(rows(4999), true), 5000)).toBe(true)
    expect(isListTruncated(markTruncated(rows(5000), false), 5000)).toBe(false)
    expect(isListTruncated(rows(4999), 5000)).toBe(false)
    expect(isListTruncated(rows(5000), 5000)).toBe(true)
    expect(isListTruncated(undefined, 5000)).toBe(false)
  })

  it('markTruncated は同じ配列をそのまま返す（キャッシュの配列の形は変わらない）', () => {
    const list = rows(3)
    expect(markTruncated(list, true)).toBe(list)
    expect(Array.isArray(list)).toBe(true)
  })
})

describe('shareTruncatedMark（useQuery の structuralSharing）', () => {
  it('前回と同じ中身で印も同じなら、前回の配列が使われる', () => {
    const old = markTruncated(rows(10), true)
    const next = markTruncated(rows(10), true)
    const shared = shareTruncatedMark(old, next) as unknown[]
    expect(shared).toBe(old)
    expect(isListTruncated(shared, 5000)).toBe(true)
  })

  it('前回と同じ中身で印だけ変わるときは、前回の配列を使い回さず新しい配列にする（参照の変化で更新を知る画面に届くように）', () => {
    for (const [oldFlag, newFlag] of [
      [true, false],
      [false, true],
    ]) {
      const old = markTruncated(rows(10), oldFlag)
      const next = markTruncated(rows(10), newFlag)
      const shared = shareTruncatedMark(old, next) as unknown[]
      expect(shared).not.toBe(old)
      expect(shared).toEqual(old)
      expect(isListTruncated(shared, 5000)).toBe(newFlag)
      expect(isListTruncated(old, 5000)).toBe(oldFlag) // 前回の配列の印は変えない
    }
  })

  it('前回の配列に印が無く（復元したキャッシュ）、取得した配列に印があるときも、新しい配列にして印を付ける', () => {
    const old = rows(10)
    const next = markTruncated(rows(10), true)
    const shared = shareTruncatedMark(old, next) as unknown[]
    expect(shared).not.toBe(old)
    expect(isListTruncated(shared, 5000)).toBe(true)
  })

  it('中身が違うとき（TanStack がコピーを作る）も、使われる配列に印が付く。取得し直して切れなくなったら外れる', () => {
    const old = markTruncated(rows(10), true)
    const next = markTruncated(rows(11), false)
    const shared = shareTruncatedMark(old, next) as unknown[]
    expect(shared).not.toBe(next)
    expect(isListTruncated(shared, 5000)).toBe(false)
  })

  it('取得した配列に印が無いとき（画面での書き換え）は、直前の配列の印を引き継ぐ', () => {
    const old = markTruncated(rows(5000), true)
    const shared = shareTruncatedMark(old, [{ id: 'new' }, ...old]) as unknown[]
    expect(isListTruncated(shared, 5000)).toBe(true)
  })

  it('どちらにも印が無ければ印は付かず、配列の長さで決まる', () => {
    const shared = shareTruncatedMark(rows(2), rows(3)) as unknown[]
    expect(isListTruncated(shared, 3)).toBe(true)
    expect(isListTruncated(shared, 5000)).toBe(false)
  })

  it('QueryClient の structuralSharing に渡すと、setQueryData しても印が残る', () => {
    const qc = new QueryClient()
    qc.setQueryDefaults(['x'], { structuralSharing: shareTruncatedMark })
    qc.setQueryData(['x'], markTruncated(rows(4999), true))
    qc.setQueryData(['x'], markTruncated(rows(4999), true)) // 同じ中身
    const got = qc.getQueryData<unknown[]>(['x'])
    expect(isListTruncated(got, 5000)).toBe(true)
  })
})
