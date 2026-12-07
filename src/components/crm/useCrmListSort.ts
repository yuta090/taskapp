'use client'

import { useCallback, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { formatSort, nextSort, parseSort, type CrmSort, type SortDir } from '@/lib/crm/listSort'
import { replaceQuerySynced } from '@/components/crm/replaceQuery'

/**
 * 一覧の並べ方を URL の ?sort= と合わせて持つ。
 * タブを押し直すなど、画面の外から URL の sort が変わったら（消えたときも）その値に戻す
 */
export function useCrmListSort<K extends string>(keys: readonly K[]) {
  const param = useSearchParams()?.get('sort') ?? null
  const [sort, setSort] = useState<CrmSort<K> | null>(() => parseSort(param, keys))
  const [seenParam, setSeenParam] = useState(param)
  if (param !== seenParam) {
    // 描画中に前の値と比べて直す（React の推奨の形。effect にすると 1 回古い順で描く）
    setSeenParam(param)
    setSort(parseSort(param, keys))
  }

  // 次の並べ方の計算と URL の書き換えは押したときの処理で行う。
  // setSort の更新関数の中で書き換えると、描画中にルーターを更新し、StrictMode では 2 回走る
  const onSort = useCallback(
    (key: K, defaultDir: SortDir) => {
      const next = nextSort(sort, key, defaultDir)
      setSort(next)
      replaceQuerySynced('sort', formatSort(next))
    },
    [sort],
  )

  return { sort, onSort }
}
