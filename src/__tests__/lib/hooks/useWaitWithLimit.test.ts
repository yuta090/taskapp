import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'
import { useWaitWithLimit } from '@/lib/hooks/useWaitWithLimit'

/**
 * 待つ時間に上限を付ける。マイタスクは初回だけ営業の ToDo の読み込みを待つが、
 * 応答が返らないときに通常のタスクまで出なくならないよう、上限を過ぎたら待つのをやめる。
 */
describe('useWaitWithLimit', () => {
  afterEach(() => vi.useRealTimers())

  it('上限までは待ち、上限を過ぎたら false を返す', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useWaitWithLimit(true, 3000))
    expect(result.current).toBe(true)
    act(() => vi.advanceTimersByTime(2999))
    expect(result.current).toBe(true)
    act(() => vi.advanceTimersByTime(1))
    expect(result.current).toBe(false)
  })

  it('待つ必要が無ければ最初から false', () => {
    const { result } = renderHook(() => useWaitWithLimit(false, 3000))
    expect(result.current).toBe(false)
  })

  it('上限より前に済めば false になり、そのあと上限が来ても変わらない', () => {
    vi.useFakeTimers()
    const { result, rerender } = renderHook(({ p }) => useWaitWithLimit(p, 3000), { initialProps: { p: true } })
    rerender({ p: false })
    expect(result.current).toBe(false)
    act(() => vi.advanceTimersByTime(5000))
    expect(result.current).toBe(false)
  })
})
