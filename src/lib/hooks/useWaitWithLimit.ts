'use client'

import { useEffect, useState } from 'react'

/**
 * pending の間だけ true を返す。ただし続けて limitMs を過ぎたら false にする（待つのをやめる）。
 * 一度上限を過ぎたら、その画面では待たない（応答が返らない読み込みで、ほかの表示まで止めないため）
 */
export function useWaitWithLimit(pending: boolean, limitMs: number): boolean {
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    if (!pending || expired) return
    const timer = setTimeout(() => setExpired(true), limitMs)
    return () => clearTimeout(timer)
  }, [pending, expired, limitMs])
  return pending && !expired
}
