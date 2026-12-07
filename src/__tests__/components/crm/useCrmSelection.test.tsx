import { describe, it, expect } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { fireEvent } from '@testing-library/react'
import { useCrmSelection } from '@/components/crm/useCrmSelection'

describe('useCrmSelection', () => {
  it('選択モードの外では選べない', () => {
    const { result } = renderHook(() => useCrmSelection(['a', 'b']))
    act(() => result.current.toggle('a'))
    expect(result.current.selectMode).toBe(false)
    expect(result.current.selectedIds).toEqual([])
  })

  it('選択モードで行を選び、もう一度押すと外れる', () => {
    const { result } = renderHook(() => useCrmSelection(['a', 'b']))
    act(() => result.current.toggleMode())
    act(() => result.current.toggle('b'))
    act(() => result.current.toggle('a'))
    // 並びは一覧に見えている順
    expect(result.current.selectedIds).toEqual(['a', 'b'])
    expect(result.current.isChecked('a')).toBe(true)
    act(() => result.current.toggle('a'))
    expect(result.current.selectedIds).toEqual(['b'])
  })

  it('絞り込みで見えなくなった行は、選んだ数にも変更の対象にも入れない', () => {
    const { result, rerender } = renderHook(({ ids }) => useCrmSelection(ids), { initialProps: { ids: ['a', 'b', 'c'] } })
    act(() => result.current.toggleMode())
    act(() => result.current.toggle('a'))
    act(() => result.current.toggle('c'))
    rerender({ ids: ['a', 'b'] })
    expect(result.current.selectedIds).toEqual(['a'])
    expect(result.current.isChecked('c')).toBe(false)
  })

  it('見えている行をすべて選ぶ・すべて外す', () => {
    const { result } = renderHook(() => useCrmSelection(['a', 'b']))
    act(() => result.current.toggleMode())
    act(() => result.current.toggleAll())
    expect(result.current.selectedIds).toEqual(['a', 'b'])
    expect(result.current.allChecked).toBe(true)
    act(() => result.current.toggleAll())
    expect(result.current.selectedIds).toEqual([])
    expect(result.current.allChecked).toBe(false)
  })

  it('0 件の一覧では「すべて選んだ」にならない', () => {
    const { result } = renderHook(() => useCrmSelection([]))
    act(() => result.current.toggleMode())
    expect(result.current.allChecked).toBe(false)
  })

  it('選択モードを抜けると選んだ行も外れる', () => {
    const { result } = renderHook(() => useCrmSelection(['a']))
    act(() => result.current.toggleMode())
    act(() => result.current.toggle('a'))
    act(() => result.current.toggleMode())
    expect(result.current.selectMode).toBe(false)
    act(() => result.current.toggleMode())
    expect(result.current.selectedIds).toEqual([])
  })

  it('Esc で選択モードを抜ける', () => {
    const { result } = renderHook(() => useCrmSelection(['a']))
    act(() => result.current.toggleMode())
    act(() => result.current.toggle('a'))
    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' })
    })
    expect(result.current.selectMode).toBe(false)
    expect(result.current.selectedIds).toEqual([])
  })

  it('指定した行だけ外す（変更できた行を外し、失敗した行は残す）', () => {
    const { result } = renderHook(() => useCrmSelection(['a', 'b', 'c']))
    act(() => result.current.toggleMode())
    act(() => result.current.toggleAll())
    act(() => result.current.deselect(['a', 'c']))
    expect(result.current.selectedIds).toEqual(['b'])
    expect(result.current.selectMode).toBe(true)
  })

  it('ロック中は選択も抜けるのもできない（まとめて変えている間）', () => {
    const { result } = renderHook(() => useCrmSelection(['a', 'b']))
    act(() => result.current.toggleMode())
    act(() => result.current.toggle('a'))
    act(() => result.current.setLocked(true))
    act(() => result.current.toggle('b'))
    act(() => result.current.toggleAll())
    act(() => result.current.exit())
    act(() => result.current.toggleMode())
    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' })
    })
    expect(result.current.selectMode).toBe(true)
    expect(result.current.selectedIds).toEqual(['a'])
    // 変えられた行を外すのはロック中でもできる
    act(() => result.current.deselect(['a']))
    expect(result.current.selectedIds).toEqual([])
    act(() => result.current.setLocked(false))
    act(() => result.current.exit())
    expect(result.current.selectMode).toBe(false)
  })

  it('編集できなくなったら選択モードを終える', () => {
    const { result, rerender } = renderHook(({ enabled }) => useCrmSelection(['a'], { enabled }), {
      initialProps: { enabled: true },
    })
    act(() => result.current.toggleMode())
    act(() => result.current.toggle('a'))
    rerender({ enabled: false })
    expect(result.current.selectMode).toBe(false)
    expect(result.current.selectedIds).toEqual([])
    rerender({ enabled: true })
    expect(result.current.selectMode).toBe(false)
  })
})
