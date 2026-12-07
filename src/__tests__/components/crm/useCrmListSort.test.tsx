import { describe, it, expect, vi, beforeEach } from 'vitest'
import { StrictMode } from 'react'
import { renderHook, act } from '@testing-library/react'
import { useCrmListSort } from '@/components/crm/useCrmListSort'

/**
 * 一覧の並べ方を URL の ?sort= と合わせて持つ hook。
 * 正本はブラウザの URL。見出しを押すと URL を書き換え（Next.js には伝えない）、
 * 外から URL が変わったら（Next.js の遷移・タブの押し直し・戻る）その値に戻る。
 */

const KEYS = ['name', 'amount'] as const
const searchParamsRef = { current: new URLSearchParams() }
vi.mock('next/navigation', () => ({ useSearchParams: () => searchParamsRef.current }))

function setUrl(search: string) {
  window.history.replaceState({ __NA: true }, '', `/crm${search}`)
}

beforeEach(() => {
  searchParamsRef.current = new URLSearchParams()
  setUrl('')
})

describe('useCrmListSort', () => {
  it('URL の ?sort= から初期値を読む', () => {
    setUrl('?sort=-amount')
    const { result } = renderHook(() => useCrmListSort(KEYS))
    expect(result.current.sort).toEqual({ key: 'amount', dir: 'desc' })
  })

  it('?sort= が無い・知らない列なら null', () => {
    const { result, unmount } = renderHook(() => useCrmListSort(KEYS))
    expect(result.current.sort).toBeNull()
    unmount()
    setUrl('?sort=bogus')
    expect(renderHook(() => useCrmListSort(KEYS)).result.current.sort).toBeNull()
  })

  it('onSort で並べ方と URL が変わる。同じ列をもう一度押すと向きが逆になる', async () => {
    const { result } = renderHook(() => useCrmListSort(KEYS))
    await act(async () => result.current.onSort('amount', 'desc'))
    expect(result.current.sort).toEqual({ key: 'amount', dir: 'desc' })
    expect(window.location.search).toBe('?sort=-amount')
    await act(async () => result.current.onSort('amount', 'desc'))
    expect(result.current.sort).toEqual({ key: 'amount', dir: 'asc' })
    expect(window.location.search).toBe('?sort=amount')
  })

  it('押しても Next.js には伝えない（履歴の状態を引き継ぐ。処理中の遷移を取り消さない）', async () => {
    const { result } = renderHook(() => useCrmListSort(KEYS))
    await act(async () => result.current.onSort('name', 'asc'))
    expect(window.history.state).toEqual({ __NA: true })
  })

  it('押したときの URL の書き換えは 1 回だけ（StrictMode でも二重にしない）', async () => {
    const spy = vi.spyOn(window.history, 'replaceState')
    const { result } = renderHook(() => useCrmListSort(KEYS), { wrapper: StrictMode })
    spy.mockClear()
    await act(async () => result.current.onSort('name', 'asc'))
    expect(spy).toHaveBeenCalledTimes(1)
    expect(result.current.sort).toEqual({ key: 'name', dir: 'asc' })
    spy.mockRestore()
  })

  it('URL の sort が外から消えたら（Next.js がタブの押し直しで URL を書き直したときなど）、並べ替えなしに戻る', async () => {
    setUrl('?sort=name')
    const { result } = renderHook(() => useCrmListSort(KEYS))
    expect(result.current.sort).toEqual({ key: 'name', dir: 'asc' })
    await act(async () => setUrl(''))
    expect(result.current.sort).toBeNull()
  })

  it('URL の sort が外から別の値に変わったら、その値に合わせる（pushState でも）', async () => {
    setUrl('?sort=name')
    const { result } = renderHook(() => useCrmListSort(KEYS))
    await act(async () => window.history.pushState({ __NA: true }, '', '/crm?sort=-amount'))
    expect(result.current.sort).toEqual({ key: 'amount', dir: 'desc' })
  })

  it('ブラウザの戻る（popstate）でも URL の値に合わせる', async () => {
    const { result } = renderHook(() => useCrmListSort(KEYS))
    await act(async () => {
      setUrl('?sort=-name')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(result.current.sort).toEqual({ key: 'name', dir: 'desc' })
  })
})
