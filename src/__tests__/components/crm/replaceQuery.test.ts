import { describe, it, expect, beforeEach } from 'vitest'
import { replaceQuery } from '@/components/crm/replaceQuery'

/**
 * CRM の一覧の URL のクエリの書き換え。
 * - replaceQuery: Next.js の履歴の状態を引き継ぐ（Next.js に伝えない）。遅れて書いても処理中の遷移を取り消さない
 */
beforeEach(() => {
  window.history.replaceState({ __NA: true }, '', '/crm?owner=me')
})

describe('replaceQuery', () => {
  it('値を足す・変える・消す。履歴は積まない', () => {
    const before = window.history.length
    replaceQuery('lead', 'l1')
    expect(window.location.search).toBe('?owner=me&lead=l1')
    replaceQuery('owner', null)
    expect(window.location.search).toBe('?lead=l1')
    expect(window.history.length).toBe(before)
  })

  it('Next.js の履歴の状態をそのまま引き継ぐ（Next.js に伝えない）', () => {
    replaceQuery('lead', 'l1')
    expect(window.history.state).toEqual({ __NA: true })
  })
})
