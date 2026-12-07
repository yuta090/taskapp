'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'

/**
 * 一覧の選択モード（タスク一覧と同じ型）。「選択」を押しているあいだだけ行を選べる。Esc で抜ける。
 * 選んだ行のうち、絞り込みで見えなくなった行は数にも変更の対象にも入れない
 * （見えていない行を知らないうちに書き換えないため）。
 */
export function useCrmSelection(visibleIds: readonly string[]) {
  const [selectMode, setSelectMode] = useState(false)
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set())

  const visibleSet = useMemo(() => new Set(visibleIds), [visibleIds])
  // 一覧に見えている順にそろえる
  const selectedIds = useMemo(
    () => (selectMode ? visibleIds.filter((id) => picked.has(id)) : []),
    [selectMode, visibleIds, picked]
  )
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const allChecked = visibleIds.length > 0 && selectedIds.length === visibleIds.length

  const exit = useCallback(() => {
    setSelectMode(false)
    setPicked(new Set())
  }, [])

  const toggleMode = useCallback(() => {
    setSelectMode((prev) => !prev)
    setPicked(new Set())
  }, [])

  const toggle = useCallback(
    (id: string) => {
      if (!selectMode) return
      setPicked((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    },
    [selectMode]
  )

  const toggleAll = useCallback(() => {
    if (!selectMode) return
    setPicked(allChecked ? new Set() : new Set(visibleIds))
  }, [selectMode, allChecked, visibleIds])

  const deselect = useCallback((ids: readonly string[]) => {
    setPicked((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.delete(id)
      return next
    })
  }, [])

  const isChecked = useCallback((id: string) => selectedSet.has(id) && visibleSet.has(id), [selectedSet, visibleSet])

  useEffect(() => {
    if (!selectMode) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') exit()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [selectMode, exit])

  return { selectMode, selectedIds, allChecked, isChecked, toggle, toggleAll, toggleMode, exit, deselect }
}
