'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

/**
 * 一覧の選択モード（タスク一覧と同じ型）。「選択」を押しているあいだだけ行を選べる。Esc で抜ける。
 * 選んだ行のうち、絞り込みで見えなくなった行は数にも変更の対象にも入れない
 * （見えていない行を知らないうちに書き換えないため）。
 *
 * - enabled が false（編集できなくなった）なら選択モードを終える
 * - まとめて変えている間は setLocked(true) でロックし、選び直し・抜けるのを止める
 *   （途中で抜けて入り直すと、先の変更が後の変更を上書きするため）。変えられた行を外す deselect だけは通す
 */
export function useCrmSelection(visibleIds: readonly string[], { enabled = true }: { enabled?: boolean } = {}) {
  const [modeState, setSelectMode] = useState(false)
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set())
  const [locked, setLockedState] = useState(false)
  // ロックはすぐ効かせる（同じ描画の間に押された Esc などにも）
  const lockedRef = useRef(false)
  const setLocked = useCallback((next: boolean) => {
    lockedRef.current = next
    setLockedState(next)
  }, [])

  const selectMode = enabled && modeState

  const visibleSet = useMemo(() => new Set(visibleIds), [visibleIds])
  // 一覧に見えている順にそろえる
  const selectedIds = useMemo(
    () => (selectMode ? visibleIds.filter((id) => picked.has(id)) : []),
    [selectMode, visibleIds, picked]
  )
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const allChecked = visibleIds.length > 0 && selectedIds.length === visibleIds.length

  const exit = useCallback(() => {
    if (lockedRef.current) return
    setSelectMode(false)
    setPicked(new Set())
  }, [])

  const toggleMode = useCallback(() => {
    if (lockedRef.current) return
    setSelectMode((prev) => !prev)
    setPicked(new Set())
  }, [])

  // 編集できなくなったら、選んでいた行も捨てる（もう一度できるようになっても前の選択を持ち越さない）。
  // effect で直すと一度古い選択で描くので、描画中に前の値と比べて直す（React の推奨の形）
  const [prevEnabled, setPrevEnabled] = useState(enabled)
  if (prevEnabled !== enabled) {
    setPrevEnabled(enabled)
    if (!enabled) {
      setSelectMode(false)
      setPicked(new Set())
    }
  }

  const toggle = useCallback(
    (id: string) => {
      if (!selectMode || lockedRef.current) return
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
    if (!selectMode || lockedRef.current) return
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

  return {
    selectMode,
    selectedIds,
    allChecked,
    isChecked,
    toggle,
    toggleAll,
    toggleMode,
    exit,
    deselect,
    locked,
    setLocked,
  }
}
