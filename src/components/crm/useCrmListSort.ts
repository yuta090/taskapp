'use client'

import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useSearchParams } from 'next/navigation'
import { formatSort, nextSort, parseSort, type CrmSort, type SortDir } from '@/lib/crm/listSort'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { notifyUrlSearchChanged, readUrlParam, subscribeUrlSearch } from '@/components/crm/urlSearchStore'

const readSort = () => readUrlParam('sort')

/**
 * 一覧の並べ方を URL の ?sort= と合わせて持つ。正本はブラウザの URL。
 * 見出しを押すと URL を書き換える（Next.js には伝えない。伝えると処理中の画面の移動を Next.js が取り消す）。
 * タブの押し直し・戻るなど、外から URL の sort が変わったら（消えたときも）その値に戻る
 */
export function useCrmListSort<K extends string>(keys: readonly K[]) {
  // サーバーでの描画と、その直後の hydration だけは Next.js の値を使う
  const serverParam = useSearchParams()?.get('sort') ?? null
  const param = useSyncExternalStore(subscribeUrlSearch, readSort, () => serverParam)
  const sort = useMemo<CrmSort<K> | null>(() => parseSort(param, keys), [param, keys])

  // 次の並べ方の計算と URL の書き換えは押したときの処理で行う（状態の更新関数の中で書くと StrictMode で 2 回走る）
  const onSort = useCallback(
    (key: K, defaultDir: SortDir) => {
      replaceQuery('sort', formatSort(nextSort(sort, key, defaultDir)))
      notifyUrlSearchChanged()
    },
    [sort],
  )

  return { sort, onSort }
}
