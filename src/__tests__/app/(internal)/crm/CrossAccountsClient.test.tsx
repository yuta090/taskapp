import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { groupCompanies } from '@/lib/crm/crossAccounts'

const mocks = vi.hoisted(() => ({
  // useVirtualizer に渡された getItemKey を毎回記録する
  getItemKeys: [] as Array<(index: number) => string | number>,
  cross: vi.fn(),
  details: vi.fn(),
  // 仮想化の窓（描く行の範囲）。null なら全行
  range: null as null | [number, number],
  measure: vi.fn(),
}))

vi.mock('@/components/announcement/AnnouncementBell', () => ({ AnnouncementBell: () => null }))
// jsdom には高さが無く、仮想化すると 1 行も描かれない。ここでは窓（mocks.range）の中の行だけを描く
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (index: number) => string | number }) => {
    mocks.getItemKeys.push(getItemKey)
    return {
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
    }
  },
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
  mocks.cross.mockReturnValue({ status: 'ready', companies: companies(), hasError: false, isLoadingMore: false, truncated: false, spaceCount: 2, retry, ...overrides })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.range = null
  mocks.getItemKeys.length = 0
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
          opportunitiesTruncated: false,
          openActivitiesTruncated: false,
          isPending: false,
          isError: false,
        },
      ],
      [
        's2',
        { opportunities: [], openActivities: [], opportunitiesTruncated: false, openActivitiesTruncated: false, isPending: false, isError: false },
      ],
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

  it('読み込み中で権限の確認が paused のときは「接続を待っています」を出す。checking のときは出さない（codex 15 回目）', () => {
    mocks.cross.mockReturnValue({ status: 'loading', companies: [], hasError: false, spaceCount: 0, mineStatus: 'paused', retry })
    const { container, unmount } = render(<CrossAccountsClient orgId="org1" />)
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull()
    expect(screen.getByText('接続を待っています')).toBeInTheDocument()
    unmount()

    mocks.cross.mockReturnValue({ status: 'loading', companies: [], hasError: false, spaceCount: 0, mineStatus: 'checking', retry })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.queryByText('接続を待っています')).toBeNull()
  })

  it('読み込み中でプロジェクト情報の取得が保留中（spacesPaused）のときも「接続を待っています」を出す（codex 17 回目）', () => {
    mocks.cross.mockReturnValue({ status: 'loading', companies: [], hasError: false, spaceCount: 0, mineStatus: 'confirmed', spacesPaused: true, retry })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('接続を待っています')).toBeInTheDocument()
  })

  it('初回の確認の失敗（status が error）では、失敗の案内を重ねて出さない（読み直すは 1 つ）', () => {
    mocks.cross.mockReturnValue({ status: 'error', companies: [], hasError: false, spaceCount: 0, mineStatus: 'failed', retry })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getAllByRole('button', { name: '読み直す' })).toHaveLength(1)
    expect(screen.queryByText(/最新の権限を確認できませんでした/)).toBeNull()
  })

  it('一覧がある画面で checking の間は、案内を何も出さない', () => {
    ready({ mineStatus: 'checking' })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getAllByTestId('crm-cross-company')).toHaveLength(2)
    expect(screen.queryByText(/権限を確認しています/)).toBeNull()
    expect(screen.queryByText(/最新の権限を確認できませんでした/)).toBeNull()
  })

  it('失敗したら読み直すボタンを出し、押すと取り直す', () => {
    mocks.cross.mockReturnValue({ status: 'error', companies: [], hasError: true, spaceCount: 0, retry })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('顧客を読み込めませんでした。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '読み直す' }))
    expect(retry).toHaveBeenCalled()
  })

  it('会社が 0 社で失敗が残るときは、「取引先はまだありません」を出さず、エラーと読み直すボタンだけを出す', () => {
    mocks.cross.mockReturnValue({ status: 'error', companies: [], hasError: true, spaceCount: 2, retry })
    const { unmount } = render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('顧客を読み込めませんでした。')).toBeInTheDocument()
    expect(screen.queryByText('取引先はまだありません')).toBeNull()
    expect(screen.getAllByRole('button', { name: '読み直す' })).toHaveLength(1)
    unmount()

    // 万一 ready のまま失敗が残っていても、空とは言わない（エラー案内が 2 か所に出ないよう、読み直すは 1 つ）
    mocks.cross.mockReturnValue({ status: 'ready', companies: [], hasError: true, spaceCount: 2, retry })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.queryByText('取引先はまだありません')).toBeNull()
    expect(screen.getByText('顧客を読み込めませんでした。')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: '読み直す' })).toHaveLength(1)
    expect(screen.queryByText('一部のプロジェクトを読み込めませんでした。')).toBeNull()
  })

  it('一部だけ失敗したときは、読めた会社を出したうえで読み直すボタンを出す', () => {
    ready({ hasError: true })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getAllByTestId('crm-cross-company')).toHaveLength(2)
    expect(screen.getByRole('button', { name: '読み直す' })).toBeInTheDocument()
  })

  it('権限の再確認に失敗したときは、一覧を残したまま案内と読み直すボタンを出し、押すと取り直す（codex 11 回目）', () => {
    ready({ mineStatus: 'failed' })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getAllByTestId('crm-cross-company')).toHaveLength(2)
    expect(screen.getByText(/最新の権限を確認できませんでした/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '読み直す' }))
    expect(retry).toHaveBeenCalled()
  })

  it('権限の再確認に失敗していなければ、その案内は出さない', () => {
    ready({ mineStatus: 'confirmed' })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.queryByText(/最新の権限を確認できませんでした/)).toBeNull()
  })

  it('チェック 0 件（noAccess）のあとの再確認に失敗したときも、案内と読み直すボタンを出す（codex 12 回目）', () => {
    mocks.cross.mockReturnValue({ status: 'noAccess', companies: [], hasError: false, spaceCount: 0, mineStatus: 'failed', retry })
    render(<CrossAccountsClient orgId="org1" />)
    // 確認に失敗している間は「権限がありません」を出さない（失敗の案内と読み直すだけ。codex 14 回目）
    expect(screen.queryByText(/権限がありません（/)).toBeNull()
    expect(screen.getAllByText(/最新の権限を確認できませんでした/)).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: '読み直す' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '読み直す' }))
    expect(retry).toHaveBeenCalled()
  })

  it('noAccess で再確認に失敗していなければ、案内は出さない', () => {
    mocks.cross.mockReturnValue({ status: 'noAccess', companies: [], hasError: false, spaceCount: 0, mineStatus: 'confirmed', retry })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.queryByText(/最新の権限を確認できませんでした/)).toBeNull()
  })

  it('商談はキャッシュあり・ToDo だけ取得中なら、商談は出し、ToDo は「なし」にせず読み込み中にする（codex 12 回目）', () => {
    const base = mocks.details()
    mocks.details.mockReturnValue(new Map([...base, ['s1', { ...base.get('s1'), openActivities: [], opportunitiesPending: false, todosPending: true }]]))
    render(<CrossAccountsClient orgId="org1" />)
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[1]).getByRole('button'))
    const row = within(screen.getByRole('link', { name: '株式会社ソレカラ' }).closest('li') as HTMLElement)
    expect(row.getByText('導入商談')).toBeInTheDocument()
    expect(row.getByText('読み込み中...')).toBeInTheDocument()
    expect(row.queryByText('なし')).toBeNull()
  })

  it('ToDo はキャッシュあり・商談だけ取得中なら、ToDo は出し、商談は「なし」にせず読み込み中にする（codex 12 回目）', () => {
    const base = mocks.details()
    mocks.details.mockReturnValue(new Map([...base, ['s1', { ...base.get('s1'), opportunities: [], opportunitiesPending: true, todosPending: false }]]))
    render(<CrossAccountsClient orgId="org1" />)
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[1]).getByRole('button'))
    const row = within(screen.getByRole('link', { name: '株式会社ソレカラ' }).closest('li') as HTMLElement)
    expect(row.getByText('見積を送る')).toBeInTheDocument()
    expect(row.getByText('読み込み中...')).toBeInTheDocument()
    expect(row.queryByText('なし')).toBeNull()
  })

  it('商談は成功・ToDo は失敗なら、商談は出したまま、ToDo にだけ「読み込めませんでした」と再試行を出す', () => {
    const base = mocks.details()
    const detailRetry = vi.fn()
    mocks.details.mockReturnValue(new Map([...base, ['s1', { ...base.get('s1'), openActivities: [], todosError: true, isError: true, retry: detailRetry }]]))
    render(<CrossAccountsClient orgId="org1" />)
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[1]).getByRole('button'))
    const row = within(screen.getByRole('link', { name: '株式会社ソレカラ' }).closest('li') as HTMLElement)
    expect(row.getByText('導入商談')).toBeInTheDocument()
    expect(row.getByText('読み込めませんでした')).toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: '再試行' }))
    expect(detailRetry).toHaveBeenCalledWith('todos')
  })

  it('ToDo は成功・商談は失敗なら、ToDo は出したまま、商談にだけ「読み込めませんでした」と再試行を出す', () => {
    const base = mocks.details()
    const detailRetry = vi.fn()
    mocks.details.mockReturnValue(new Map([...base, ['s1', { ...base.get('s1'), opportunities: [], opportunitiesError: true, isError: true, retry: detailRetry }]]))
    render(<CrossAccountsClient orgId="org1" />)
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[1]).getByRole('button'))
    const row = within(screen.getByRole('link', { name: '株式会社ソレカラ' }).closest('li') as HTMLElement)
    expect(row.getByText('見積を送る')).toBeInTheDocument()
    expect(row.getByText('読み込めませんでした')).toBeInTheDocument()
    fireEvent.click(row.getByRole('button', { name: '再試行' }))
    expect(detailRetry).toHaveBeenCalledWith('opportunities')
  })

  it('noAccess での再確認失敗の案内は「読み直すと、追加されたプロジェクトが表示される場合があります」。一覧がある画面は今の文面のまま', () => {
    mocks.cross.mockReturnValue({ status: 'noAccess', companies: [], hasError: false, spaceCount: 0, mineStatus: 'failed', retry })
    const { unmount } = render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('最新の権限を確認できませんでした。読み直すと、追加されたプロジェクトが表示される場合があります。')).toBeInTheDocument()
    expect(screen.queryByText(/直前に確認できた内容/)).toBeNull()
    unmount()

    ready({ mineStatus: 'failed' })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('最新の権限を確認できませんでした。表示は直前に確認できた内容です。')).toBeInTheDocument()
  })

  it('チェック 0 件の画面で読み直している間は「権限を確認しています…」。paused なら「接続を待っています」。「権限がありません」は出さない（codex 13 回目）', () => {
    mocks.cross.mockReturnValue({ status: 'noAccess', companies: [], hasError: false, spaceCount: 0, mineStatus: 'checking', retry })
    const { unmount } = render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('権限を確認しています…')).toBeInTheDocument()
    expect(screen.queryByText(/権限がありません/)).toBeNull()
    unmount()

    mocks.cross.mockReturnValue({ status: 'noAccess', companies: [], hasError: false, spaceCount: 0, mineStatus: 'paused', retry })
    const second = render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('接続を待っています')).toBeInTheDocument()
    expect(screen.queryByText(/権限がありません/)).toBeNull()
    second.unmount()

    // 確認が終わって 0 件なら「権限がありません」
    mocks.cross.mockReturnValue({ status: 'noAccess', companies: [], hasError: false, spaceCount: 0, mineStatus: 'confirmed', retry })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText(/権限がありません/)).toBeInTheDocument()
  })

  it('商談・ToDo の再試行中は、エラーと再試行ボタンを隠して「読み込み中」。paused なら「接続を待っています」（codex 13 回目）', () => {
    const base = mocks.details()
    const withTodos = (extra: Record<string, unknown>) =>
      new Map([...base, ['s1', { ...base.get('s1'), openActivities: [], todosError: false, todosRetrying: true, todosPending: true, ...extra }]])
    mocks.details.mockReturnValue(withTodos({}))
    const { unmount } = render(<CrossAccountsClient orgId="org1" />)
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[1]).getByRole('button'))
    let row = within(screen.getByRole('link', { name: '株式会社ソレカラ' }).closest('li') as HTMLElement)
    expect(row.getByText('導入商談')).toBeInTheDocument() // 商談は表示されたまま
    expect(row.getByText('読み込み中...')).toBeInTheDocument()
    expect(row.queryByText('読み込めませんでした')).toBeNull()
    expect(row.queryByRole('button', { name: '再試行' })).toBeNull()
    unmount()

    mocks.details.mockReturnValue(withTodos({ todosPaused: true }))
    render(<CrossAccountsClient orgId="org1" />)
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[1]).getByRole('button'))
    row = within(screen.getByRole('link', { name: '株式会社ソレカラ' }).closest('li') as HTMLElement)
    expect(row.getByText('接続を待っています')).toBeInTheDocument()
    expect(row.queryByRole('button', { name: '再試行' })).toBeNull()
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

  it('getItemKey は、同じ一覧のまま再描画しても同じ関数を渡す（変わるのは一覧が変わるときだけ）', () => {
    const { rerender } = render(<CrossAccountsClient orgId="org1" />)
    // 再描画（開閉の状態変化も含む）
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[0]).getByRole('button'))
    rerender(<CrossAccountsClient orgId="org1" />)
    expect(mocks.getItemKeys.length).toBeGreaterThanOrEqual(3)
    expect(new Set(mocks.getItemKeys).size).toBe(1)

    // 絞り込みで一覧が変わると、新しい関数になり、新しい一覧のキーを返す
    fireEvent.change(screen.getByRole('searchbox', { name: '会社名で絞り込み' }), { target: { value: 'ヤマダ' } })
    const last = mocks.getItemKeys[mocks.getItemKeys.length - 1]
    expect(last).not.toBe(mocks.getItemKeys[0])
    expect(last(0)).toBe('cn:1234567890123')
    expect(last(5)).toBe(5)
  })

  it('一部のプロジェクトで上限に達したら、案内を出し、会社の数を「以上」にする', () => {
    ready({ truncated: true })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText('一部のプロジェクトで件数の上限に達したため、すべては表示していません')).toBeInTheDocument()
    expect(screen.getByText(/2 社以上/)).toBeInTheDocument()
  })

  it('上限に達していなければ、案内を出さない', () => {
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.queryByText(/件数の上限に達した/)).toBeNull()
    expect(screen.queryByText(/社以上/)).toBeNull()
  })

  it('ほかのプロジェクトを取得中は、その印を出す', () => {
    ready({ isLoadingMore: true })
    render(<CrossAccountsClient orgId="org1" />)
    expect(screen.getByText(/ほかのプロジェクトを読み込み中/)).toBeInTheDocument()
  })

  it('商談・ToDo が上限に達した space では「なし」ではなく「取得範囲内にはありません」と出す', () => {
    mocks.details.mockReturnValue(
      new Map([
        ['s1', { opportunities: [], openActivities: [], opportunitiesTruncated: true, openActivitiesTruncated: true, isPending: false, isError: false }],
        ['s2', { opportunities: [], openActivities: [], opportunitiesTruncated: false, openActivitiesTruncated: false, isPending: false, isError: false }],
      ])
    )
    render(<CrossAccountsClient orgId="org1" />)
    fireEvent.click(within(screen.getAllByTestId('crm-cross-company')[1]).getByRole('button'))
    // 営業A（s1）は 2 つとも範囲外、営業B（s2）は本当に「なし」
    expect(screen.getAllByText('取得範囲内にはありません')).toHaveLength(2)
    expect(screen.getAllByText('なし')).toHaveLength(2)
  })
})
