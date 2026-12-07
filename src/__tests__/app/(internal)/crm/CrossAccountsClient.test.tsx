import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { groupCompanies } from '@/lib/crm/crossAccounts'

const mocks = vi.hoisted(() => ({
  cross: vi.fn(),
  details: vi.fn(),
  // 仮想化の窓（描く行の範囲）。null なら全行
  range: null as null | [number, number],
  measure: vi.fn(),
}))

vi.mock('@/components/announcement/AnnouncementBell', () => ({ AnnouncementBell: () => null }))
// jsdom には高さが無く、仮想化すると 1 行も描かれない。ここでは窓（mocks.range）の中の行だけを描く
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 44,
    getVirtualItems: () => {
      const [from, to] = mocks.range ?? [0, count]
      return Array.from({ length: Math.max(0, Math.min(to, count) - from) }, (_, i) => ({
        key: from + i,
        index: from + i,
        start: (from + i) * 44,
        size: 44,
      }))
    },
    measureElement: (el: Element | null) => mocks.measure(el),
    measure: () => {},
  }),
}))
vi.mock('@/lib/hooks/useCrmCrossAccounts', () => ({
  useCrmCrossAccounts: (...a: unknown[]) => mocks.cross(...a),
  useCrmCompanyDetails: (...a: unknown[]) => mocks.details(...a),
}))

import { CrossAccountsClient } from '@/app/(internal)/[orgId]/crm/accounts/CrossAccountsClient'

const retry = vi.fn()

function companies() {
  return groupCompanies([
    {
      spaceId: 's1',
      spaceName: '営業A',
      accounts: [
        { id: 'a1', name: '株式会社ソレカラ', corporate_number: null, archived_at: null },
        { id: 'a2', name: 'ヤマダ商事', corporate_number: '1234567890123', archived_at: null },
      ],
    },
    { spaceId: 's2', spaceName: '営業B', accounts: [{ id: 'b1', name: 'ソレカラ（株）', corporate_number: null, archived_at: null }] },
  ])
}

function ready(overrides: Record<string, unknown> = {}) {
  mocks.cross.mockReturnValue({ status: 'ready', companies: companies(), hasError: false, spaceCount: 2, retry, ...overrides })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.range = null
  ready()
  mocks.details.mockReturnValue(
    new Map([
      [
        's1',
        {
          opportunities: [
            { id: 'o1', account_id: 'a1', name: '導入商談', is_closed: false, amount: 100000 },
            { id: 'o2', account_id: 'a1', name: '終わった商談', is_closed: true, amount: 5 },
          ],
          openActivities: [{ id: 't1', account_id: 'a1', subject: '見積を送る', activity_date: '2026-12-20', is_closed: false }],
          isPending: false,
          isError: false,
        },
      ],
      ['s2', { opportunities: [], openActivities: [], isPending: false, isError: false }],
    ])
  )
})

describe('CrossAccountsClient', () => {
  it('見出し「顧客（横断）」と、会社の一覧（表示名順）を出す。編集の入力欄・保存ボタンは無い', () => {
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByRole('heading', { name: '顧客（横断）' })).toBeInTheDocument()
    const rows = screen.getAllByTestId('crm-cross-company')
    expect(rows.map((r) => within(r).getByRole('button').textContent)).toEqual([
      expect.stringContaining('ヤマダ商事'),
      expect.stringContaining('ソレカラ'),
    ])
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('名前だけで寄せた会社には「名前が同じ」が出て、法人番号がある会社には出ない', () => {
    render(<CrossAccountsClient orgId="org1" />)
    const [yamada, sorekara] = screen.getAllByTestId('crm-cross-company')
    expect(within(sorekara).getByText('名前が同じ')).toBeInTheDocument()
    expect(within(yamada).queryByText('名前が同じ')).toBeNull()
  })

  it('行を開くまでは商談・ToDo を取りに行かず、開くとプロジェクトごとに並べる', () => {
    render(<CrossAccountsClient orgId="org1" />)
    expect(mocks.details).not.toHaveBeenCalled()
    expect(screen.queryByText('導入商談')).toBeNull()

    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[1]).getByRole('button'))

    expect(mocks.details).toHaveBeenCalledWith(['s1', 's2'], true)
    expect(screen.getByText('営業A')).toBeInTheDocument()
    expect(screen.getByText('営業B')).toBeInTheDocument()
    expect(screen.getByText('導入商談')).toBeInTheDocument()
    expect(screen.queryByText('終わった商談')).toBeNull()
    expect(screen.getByText('見積を送る')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '株式会社ソレカラ' })).toHaveAttribute('href', '/org1/project/s1/crm/accounts?account=a1')
    expect(screen.getByRole('link', { name: 'ソレカラ（株）' })).toHaveAttribute('href', '/org1/project/s2/crm/accounts?account=b1')
  })

  it('開いた行の高さを測る（行は measureElement に渡される）', () => {
    render(<CrossAccountsClient orgId="org1" />)
    expect(mocks.measure).toHaveBeenCalledWith(expect.any(HTMLElement))
  })

  it('開いている会社は、行が窓の外に出ても閉じない（親が持つ）', () => {
    const { rerender } = render(<CrossAccountsClient orgId="org1" />)
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[0]).getByRole('button'))
    expect(screen.getAllByTestId('crm-cross-company')[0].querySelector('[aria-expanded="true"]')).not.toBeNull()

    // 先頭の行が窓の外へ出る
    mocks.range = [1, 2]
    rerender(<CrossAccountsClient orgId="org1" />)
    expect(screen.getAllByTestId('crm-cross-company')).toHaveLength(1)

    // 戻ると、開いたままになっている
    mocks.range = null
    rerender(<CrossAccountsClient orgId="org1" />)
    const first = screen.getAllByTestId('crm-cross-company')[0]
    expect(within(first).getByRole('button')).toHaveAttribute('aria-expanded', 'true')
    expect(within(first).getAllByRole('link').length).toBeGreaterThan(0)
  })

  it('検索欄で会社名を手元で絞り込む。該当が無ければ 0 件の表示', () => {
    render(<CrossAccountsClient orgId="org1" />)
    const input = screen.getByRole('searchbox', { name: '会社名で絞り込み' })
    fireEvent.change(input, { target: { value: 'ヤマダ' } })
    expect(screen.getAllByTestId('crm-cross-company')).toHaveLength(1)
    fireEvent.change(input, { target: { value: 'ありません' } })
    expect(screen.getByText('条件に合う会社はありません')).toBeInTheDocument()
  })

  it('読み込み中は骨組みを出す（権限なし・エラーは出さない）', () => {
    mocks.cross.mockReturnValue({ status: 'loading', companies: [], hasError: false, spaceCount: 0, retry })
    const { container } = render(<CrossAccountsClient orgId="org1" />)
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(screen.queryByText(/権限がありません/)).toBeNull()
  })

  it('失敗したら読み直すボタンを出し、押すと取り直す', () => {
    mocks.cross.mockReturnValue({ status: 'error', companies: [], hasError: true, spaceCount: 0, retry })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('顧客を読み込めませんでした。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '読み直す' }))
    expect(retry).toHaveBeenCalled()
  })

  it('一部だけ失敗したときは、読めた会社を出したうえで読み直すボタンを出す', () => {
    ready({ hasError: true })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getAllByTestId('crm-cross-company')).toHaveLength(2)
    expect(screen.getByRole('button', { name: '読み直す' })).toBeInTheDocument()
  })

  it('取引先が 1 つも無ければ 0 件の表示', () => {
    ready({ companies: [] })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('取引先はまだありません')).toBeInTheDocument()
  })

  it('チェックが無い・許可リスト外なら「権限がありません」。一覧も検索欄も出さない', () => {
    for (const status of ['noAccess', 'disabled']) {
      mocks.cross.mockReturnValue({ status, companies: [], hasError: false, spaceCount: 0, retry })
      const { unmount } = render(<CrossAccountsClient orgId="org1" />)
      expect(screen.getByText(/権限がありません/)).toBeInTheDocument()
      expect(screen.queryByRole('searchbox')).toBeNull()
      unmount()
    }
  })

  it('ほかのプロジェクトの存在や件数をほのめかす文言を出さない', () => {
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.queryByText(/ほかのプロジェクト/)).toBeNull()
  })
})
