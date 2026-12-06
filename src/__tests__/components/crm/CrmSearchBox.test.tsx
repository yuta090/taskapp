import React from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { CrmSearchBox } from '@/components/crm/CrmSearchBox'
import { groupSearchHits, type CrmSearchHit } from '@/lib/crm/globalSearch'

/**
 * 営業の検索欄（タブの行の右）。
 * 250ms 待ってから検索・種類ごとの上位をドロップダウンで出す（モーダルにしない）・行を押すとその種類のタブへ・
 * Enter で検索結果ページへ（日本語の変換中の Enter では動かさない）。
 */

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }))

const mockSearch = vi.fn()
vi.mock('@/lib/hooks/useCrmSearch', () => ({ useCrmSearch: (...a: unknown[]) => mockSearch(...a) }))

const HITS: CrmSearchHit[] = [
  { kind: 'account', id: 'a1', title: '山田商事', subtitle: '03-1234-5678', extra: '製造' },
  { kind: 'contact', id: 'c1', title: '山田 太郎', subtitle: '山田商事', extra: 'taro@example.invalid' },
  { kind: 'lead', id: 'l1', title: '山田 花子', subtitle: '花子商会', extra: '' },
  { kind: 'opportunity', id: 'o1', title: '山田商事 DX 導入', subtitle: '山田商事', extra: '見積提出' },
]

function found(hits: CrmSearchHit[]) {
  return { grouped: groupSearchHits(hits), isLoading: false, isError: false, isPlaceholderData: false, isFetching: false }
}
const idle = { grouped: undefined, isLoading: false, isError: false, isPlaceholderData: false, isFetching: false }

function setup() {
  render(<CrmSearchBox orgId="o1" spaceId="s1" />)
  return screen.getByRole('searchbox', { name: '営業を検索' })
}

function type(input: HTMLElement, value: string) {
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value } })
}

function settle() {
  act(() => {
    vi.advanceTimersByTime(250)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  mockSearch.mockImplementation((_space: string, q: string) => (q === '山田' ? found(HITS) : idle))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CrmSearchBox', () => {
  it('検索欄「営業を検索...」を出す。最初は何も開かない', () => {
    const input = setup()
    expect(input).toHaveAttribute('placeholder', '営業を検索...')
    expect(screen.queryByTestId('crm-search-dropdown')).toBeNull()
  })

  it('打ってから 250ms 待って検索する（待つ間は空の検索語のまま）', () => {
    const input = setup()
    type(input, '山田')
    expect(mockSearch).toHaveBeenLastCalledWith('s1', '')
    act(() => {
      vi.advanceTimersByTime(249)
    })
    expect(mockSearch).toHaveBeenLastCalledWith('s1', '')
    act(() => {
      vi.advanceTimersByTime(1)
    })
    expect(mockSearch).toHaveBeenLastCalledWith('s1', '山田')
  })

  it('1 文字では検索せず、2 文字以上と案内する', () => {
    const input = setup()
    type(input, '山')
    settle()
    expect(screen.getByTestId('crm-search-dropdown')).toHaveTextContent('2 文字以上')
    expect(mockSearch).not.toHaveBeenCalledWith('s1', '山')
  })

  it('種類ごとに見出しと行を出し、行は その種類のタブ ＋ Inspector を開く URL へのリンク', () => {
    const input = setup()
    type(input, '山田')
    settle()
    const dropdown = screen.getByTestId('crm-search-dropdown')
    for (const label of ['取引先', '責任者', 'リード', '商談']) {
      expect(within(dropdown).getByText(label)).toBeInTheDocument()
    }
    expect(within(dropdown).getByRole('link', { name: /山田 太郎/ })).toHaveAttribute('href', '/o1/project/s1/crm/contacts?contact=c1')
    expect(within(dropdown).getByRole('link', { name: /山田 花子/ })).toHaveAttribute('href', '/o1/project/s1/crm/leads?lead=l1')
    expect(within(dropdown).getByRole('link', { name: /山田商事 DX 導入/ })).toHaveAttribute(
      'href',
      '/o1/project/s1/crm/opportunities?opportunity=o1'
    )
    const hrefs = within(dropdown).getAllByRole('link').map((a) => a.getAttribute('href'))
    expect(hrefs).toContain('/o1/project/s1/crm/accounts?account=a1')
  })

  it('モーダルにしない（dialog の役割を持たない）', () => {
    const input = setup()
    type(input, '山田')
    settle()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('該当が無ければ「見つかりませんでした」', () => {
    mockSearch.mockImplementation((_s: string, q: string) => (q === 'なし' ? found([]) : idle))
    const input = setup()
    type(input, 'なし')
    settle()
    expect(screen.getByTestId('crm-search-dropdown')).toHaveTextContent('見つかりませんでした')
  })

  it('読み込み中は「検索中」、失敗したら「検索できませんでした」', () => {
    mockSearch.mockImplementation((_s: string, q: string) =>
      q === 'ろーど' ? { ...idle, isLoading: true } : q === 'えらー' ? { ...idle, isError: true } : idle
    )
    const input = setup()
    type(input, 'ろーど')
    settle()
    expect(screen.getByTestId('crm-search-dropdown')).toHaveTextContent('検索中')
    type(input, 'えらー')
    settle()
    expect(screen.getByTestId('crm-search-dropdown')).toHaveTextContent('検索できませんでした')
  })

  it('Enter で検索結果ページへ（検索語は URL エンコード）', () => {
    const input = setup()
    type(input, ' 山田 商事 ')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(push).toHaveBeenCalledWith(`/o1/project/s1/crm/search?q=${encodeURIComponent('山田 商事')}`)
    expect(screen.queryByTestId('crm-search-dropdown')).toBeNull()
  })

  it('日本語の変換中の Enter では動かさない', () => {
    const input = setup()
    type(input, '山田')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(push).not.toHaveBeenCalled()
  })

  it('2 文字未満の Enter では動かさない', () => {
    const input = setup()
    type(input, '山')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(push).not.toHaveBeenCalled()
  })

  it('Escape で閉じる。欄の外を押しても閉じる', () => {
    const input = setup()
    type(input, '山田')
    settle()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByTestId('crm-search-dropdown')).toBeNull()
    fireEvent.focus(input)
    expect(screen.getByTestId('crm-search-dropdown')).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('crm-search-dropdown')).toBeNull()
  })

  it('行を押したら閉じる', () => {
    const input = setup()
    type(input, '山田')
    settle()
    fireEvent.click(within(screen.getByTestId('crm-search-dropdown')).getByRole('link', { name: /山田 太郎/ }))
    expect(screen.queryByTestId('crm-search-dropdown')).toBeNull()
  })

  it('下に「すべての結果を見る」のリンク（検索結果ページ）', () => {
    const input = setup()
    type(input, '山田')
    settle()
    expect(within(screen.getByTestId('crm-search-dropdown')).getByRole('link', { name: /すべての結果を見る/ })).toHaveAttribute(
      'href',
      `/o1/project/s1/crm/search?q=${encodeURIComponent('山田')}`
    )
  })
})
