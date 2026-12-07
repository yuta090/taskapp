import { describe, it, expect, vi, beforeEach } from 'vitest'
import { replaceQuery } from '@/components/crm/replaceQuery'

/**
 * CRM の一覧は、URL のクエリ（並べ方・絞り込み・開いている行）を 1 通りの書き方で更新する。
 * Next.js の履歴の状態を引き継ぐと Next.js が URL の変化を知らず、あとで描き直したときに古い URL へ戻す。
 * 状態を null にして書くと、Next.js が新しい URL を取り込む
 */
beforeEach(() => {
  window.history.replaceState(null, '', '/crm?owner=me')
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

  it('Next.js に URL の変化を伝えるため、履歴の状態は引き継がず null で書く', () => {
    window.history.replaceState({ __NA: true }, '', '/crm')
    const spy = vi.spyOn(window.history, 'replaceState')
    replaceQuery('sort', '-amount')
    expect(spy).toHaveBeenCalledWith(null, '', '/crm?sort=-amount')
    spy.mockRestore()
  })
})
