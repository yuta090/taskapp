import { describe, it, expect, vi, beforeEach } from 'vitest'
import { StrictMode } from 'react'
import { renderHook, act } from '@testing-library/react'
import { useCrmListSort } from '@/components/crm/useCrmListSort'

/**
 * 一覧の並べ方を URL の ?sort= と合わせて持つ hook。
 * 初期値は URL から読み、見出しを押すと URL も書き換わる。外から URL の sort が変わったら（消えたときも）その値に戻る。
 */

const KEYS = ['name', 'amount'] as const
const searchParamsRef = { current: new URLSearchParams() }
vi.mock('next/navigation', () => ({ useSearchParams: () => searchParamsRef.current }))

beforeEach(() => {
  searchParamsRef.current = new URLSearchParams()
  window.history.replaceState(null, '', '/')
})

describe('useCrmListSort', () => {
  it('URL の ?sort= から初期値を読む', () => {
    searchParamsRef.current = new URLSearchParams('sort=-amount')
    const { result } = renderHook(() => useCrmListSort(KEYS))
    expect(result.current.sort).toEqual({ key: 'amount', dir: 'desc' })
  })

  it('?sort= が無い・知らない列なら null', () => {
    const { result, unmount } = renderHook(() => useCrmListSort(KEYS))
    expect(result.current.sort).toBeNull()
    unmount()
    searchParamsRef.current = new URLSearchParams('sort=bogus')
    expect(renderHook(() => useCrmListSort(KEYS)).result.current.sort).toBeNull()
  })

  it('onSort で並べ方と URL（window.location.search）が変わる。同じ列をもう一度押すと向きが逆になる', () => {
    const { result } = renderHook(() => useCrmListSort(KEYS))
    act(() => result.current.onSort('amount', 'desc'))
    expect(result.current.sort).toEqual({ key: 'amount', dir: 'desc' })
    expect(window.location.search).toBe('?sort=-amount')
    act(() => result.current.onSort('amount', 'desc'))
    expect(result.current.sort).toEqual({ key: 'amount', dir: 'asc' })
    expect(window.location.search).toBe('?sort=amount')
  })

  it('URL の sort が外から消えたら、並べ替えなし（null）に戻る', () => {
    searchParamsRef.current = new URLSearchParams('sort=name')
    const { result, rerender } = renderHook(() => useCrmListSort(KEYS))
    expect(result.current.sort).toEqual({ key: 'name', dir: 'asc' })
    searchParamsRef.current = new URLSearchParams()
    rerender()
    expect(result.current.sort).toBeNull()
  })

  it('URL の sort が外から別の値に変わったら、その値に合わせる', () => {
    searchParamsRef.current = new URLSearchParams('sort=name')
    const { result, rerender } = renderHook(() => useCrmListSort(KEYS))
    searchParamsRef.current = new URLSearchParams('sort=-amount')
    rerender()
    expect(result.current.sort).toEqual({ key: 'amount', dir: 'desc' })
  })

  it('押したときの URL の書き換えは 1 回だけ（StrictMode で状態の更新関数が 2 回呼ばれても二重にしない）', () => {
    const spy = vi.spyOn(window.history, 'replaceState')
    const { result } = renderHook(() => useCrmListSort(KEYS), { wrapper: StrictMode })
    spy.mockClear()
    act(() => result.current.onSort('name', 'asc'))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(result.current.sort).toEqual({ key: 'name', dir: 'asc' })
    spy.mockRestore()
  })
})
