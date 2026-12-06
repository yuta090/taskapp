import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { SearchClient } from '@/app/(internal)/[orgId]/project/[spaceId]/crm/search/SearchClient'
import { groupSearchHits, type CrmSearchHit } from '@/lib/crm/globalSearch'

/**
 * 検索結果ページ（.../crm/search?q=）。
 * 種類ごとの節（取引先 / 責任者 / リード / 商談・件数つき）に表を出す。0 件なら「見つかりませんでした」。
 */

const mockParams = vi.fn()
vi.mock('next/navigation', () => ({ useSearchParams: () => ({ get: (k: string) => mockParams(k) }) }))

const mockSearch = vi.fn()
vi.mock('@/lib/hooks/useCrmSearch', () => ({ useCrmSearch: (...a: unknown[]) => mockSearch(...a) }))

const HITS: CrmSearchHit[] = [
  { kind: 'account', id: 'a1', title: '山田商事', subtitle: '03-1234-5678', extra: '製造' },
  { kind: 'account', id: 'a2', title: '山田工業', subtitle: '', extra: '' },
  { kind: 'contact', id: 'c1', title: '山田 太郎', subtitle: '山田商事', extra: 'taro@example.invalid' },
  { kind: 'opportunity', id: 'o1', title: '山田商事 DX 導入', subtitle: '山田商事', extra: '見積提出' },
]

function result(hits: CrmSearchHit[] | undefined, over: Record<string, unknown> = {}) {
  return {
    grouped: hits ? groupSearchHits(hits) : undefined,
    isLoading: false,
    isError: false,
    isPlaceholderData: false,
    isFetching: false,
    ...over,
  }
}

function setup() {
  return render(<SearchClient orgId="o1" spaceId="s1" />)
}

beforeEach(() => {
  vi.clearAllMocks()
  mockParams.mockImplementation((k: string) => (k === 'q' ? '山田' : null))
  mockSearch.mockReturnValue(result(HITS))
})

describe('SearchClient', () => {
  it('URL の q で検索し、見出しに検索語を出す', () => {
    setup()
    expect(mockSearch).toHaveBeenCalledWith('s1', '山田')
    expect(screen.getByRole('heading', { level: 2, name: /山田/ })).toBeInTheDocument()
  })

  it('4 つの節を 取引先 / 責任者 / リード / 商談 の順に、件数つきで出す', () => {
    setup()
    const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)
    expect(headings).toEqual(['取引先（2）', '責任者（1）', 'リード（0）', '商談（1）'])
  })

  it('各節に表を出し、名前は その種類のタブ ＋ Inspector を開く URL へのリンク', () => {
    setup()
    const accounts = screen.getByRole('region', { name: /^取引先（/ })
    const rows = within(accounts).getAllByRole('row')
    // 見出しの行 + 2 件
    expect(rows).toHaveLength(3)
    expect(within(accounts).getByRole('link', { name: '山田商事' })).toHaveAttribute('href', '/o1/project/s1/crm/accounts?account=a1')
    expect(within(accounts).getByText('03-1234-5678')).toBeInTheDocument()
    expect(within(accounts).getByText('製造')).toBeInTheDocument()
    const contacts = screen.getByRole('region', { name: /^責任者（/ })
    expect(within(contacts).getByRole('link', { name: '山田 太郎' })).toHaveAttribute('href', '/o1/project/s1/crm/contacts?contact=c1')
    expect(within(contacts).getByText('taro@example.invalid')).toBeInTheDocument()
    const opps = screen.getByRole('region', { name: /^商談（/ })
    expect(within(opps).getByRole('link', { name: '山田商事 DX 導入' })).toHaveAttribute(
      'href',
      '/o1/project/s1/crm/opportunities?opportunity=o1'
    )
  })

  it('該当が無い節は「該当なし」', () => {
    setup()
    expect(within(screen.getByRole('region', { name: /^リード（/ })).getByText('該当なし')).toBeInTheDocument()
  })

  it('全部で 0 件なら「見つかりませんでした」だけを出す', () => {
    mockSearch.mockReturnValue(result([]))
    setup()
    expect(screen.getByText('見つかりませんでした')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /^取引先（/ })).toBeNull()
  })

  it('10 件ちょうどの節には「上位 10 件」と案内を出す', () => {
    const many: CrmSearchHit[] = Array.from({ length: 10 }, (_, i) => ({
      kind: 'account',
      id: `a${i}`,
      title: `山田${i}`,
      subtitle: '',
      extra: '',
    }))
    mockSearch.mockReturnValue(result(many))
    setup()
    expect(within(screen.getByRole('region', { name: /^取引先（/ })).getByText(/上位 10 件/)).toBeInTheDocument()
  })

  it('検索語が 2 文字未満なら、検索せず 2 文字以上と案内する', () => {
    mockParams.mockImplementation(() => '山')
    mockSearch.mockReturnValue(result(undefined))
    setup()
    expect(screen.getByText(/2 文字以上/)).toBeInTheDocument()
  })

  it('q が無いときも案内を出す', () => {
    mockParams.mockImplementation(() => null)
    mockSearch.mockReturnValue(result(undefined))
    setup()
    expect(mockSearch).toHaveBeenCalledWith('s1', '')
    expect(screen.getByText(/2 文字以上/)).toBeInTheDocument()
  })

  it('読み込み中は「検索中」、失敗したら「検索できませんでした」', () => {
    mockSearch.mockReturnValue(result(undefined, { isLoading: true }))
    const { unmount } = setup()
    expect(screen.getByText(/検索中/)).toBeInTheDocument()
    unmount()
    mockSearch.mockReturnValue(result(undefined, { isError: true }))
    setup()
    expect(screen.getByText(/検索できませんでした/)).toBeInTheDocument()
  })
})
