import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { CrmBulkBar, CrmSelectModeButton } from '@/components/crm/CrmBulkBar'
import { BULK_UPDATE_MAX } from '@/lib/crm/bulkUpdate'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const owners = [
  { id: 'u1', name: '佐藤' },
  { id: 'u2', name: '鈴木' },
]

function renderBar(overrides: Partial<React.ComponentProps<typeof CrmBulkBar>> = {}) {
  const props: React.ComponentProps<typeof CrmBulkBar> = {
    selectedIds: ['a', 'b'],
    visibleCount: 3,
    allChecked: false,
    onToggleAll: vi.fn(),
    onExit: vi.fn(),
    onDeselect: vi.fn(),
    onBusyChange: vi.fn(),
    owners,
    updateOwner: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  }
  render(<CrmBulkBar {...props} />)
  return props
}

beforeEach(() => {
  vi.mocked(toast.success).mockClear()
  vi.mocked(toast.error).mockClear()
})

describe('CrmSelectModeButton', () => {
  it('押しているあいだは「選択中」と出る', () => {
    const onClick = vi.fn()
    const { rerender } = render(<CrmSelectModeButton active={false} onClick={onClick} />)
    const button = screen.getByRole('button', { name: 'まとめて変更' })
    expect(button).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalled()
    rerender(<CrmSelectModeButton active onClick={onClick} />)
    expect(screen.getByRole('button', { name: 'まとめて変更' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('選択中')).toBeInTheDocument()
  })
})

describe('CrmBulkBar', () => {
  it('選んだ件数を出す', () => {
    renderBar()
    expect(screen.getByText('2 件選択')).toBeInTheDocument()
  })

  it('担当を選ぶと、選んだ行の分だけ変え、変えられた行を選択から外す', async () => {
    const props = renderBar()
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: 'u2' } })
    await waitFor(() => expect(props.onDeselect).toHaveBeenCalledWith(['a', 'b']))
    expect(props.updateOwner).toHaveBeenCalledWith('a', 'u2', expect.objectContaining({ requireRow: true }))
    expect(props.updateOwner).toHaveBeenCalledWith('b', 'u2', expect.objectContaining({ requireRow: true }))
    expect(toast.success).toHaveBeenCalledWith('2 件の担当を「鈴木」にしました')
    // 選んだあとは「担当を変える」に戻る（同じ人をもう一度選べる）
    expect(screen.getByRole('combobox', { name: '担当をまとめて変える' })).toHaveValue('')
  })

  it('一部が失敗したら件数と理由をバーに出し、失敗した行は選んだまま残す', async () => {
    const updateOwner = vi.fn(async (id: string) => {
      if (id === 'b') throw new Error('権限がありません')
    })
    const props = renderBar({ updateOwner })
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: 'u1' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('1 件は変えられませんでした（権限がありません）')
    expect(props.onDeselect).toHaveBeenCalledWith(['a'])
    expect(toast.success).toHaveBeenCalledWith('1 件の担当を「佐藤」にしました')
  })

  it('すべて失敗したら成功の知らせは出さない', async () => {
    const props = renderBar({ updateOwner: vi.fn().mockRejectedValue(new Error('通信エラー')) })
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: 'u1' } })
    expect(await screen.findByRole('alert')).toHaveTextContent('2 件は変えられませんでした（通信エラー）')
    expect(toast.success).not.toHaveBeenCalled()
    expect(props.onDeselect).not.toHaveBeenCalled()
  })

  it('変えている間は選び直せない', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    renderBar({ updateOwner: vi.fn(() => gate) })
    const select = screen.getByRole('combobox', { name: '担当をまとめて変える' })
    fireEvent.change(select, { target: { value: 'u1' } })
    await waitFor(() => expect(select).toBeDisabled())
    expect(screen.getByRole('status')).toHaveTextContent('変更中')
    release()
    await waitFor(() => expect(select).not.toBeDisabled())
  })

  it('変えている間はロックを知らせ、終わったら外す。「選択をやめる」も押せない', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const props = renderBar({ updateOwner: vi.fn(() => gate) })
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: 'u1' } })
    await waitFor(() => expect(props.onBusyChange).toHaveBeenCalledWith(true))
    expect(screen.getByRole('button', { name: '選択をやめる' })).toBeDisabled()
    release()
    await waitFor(() => expect(props.onBusyChange).toHaveBeenLastCalledWith(false))
  })

  it('変えている間に絞り込みで見えなくなった行は送らず、件数を知らせる', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const updateOwner = vi.fn((id: string) => (id === 'e' ? Promise.resolve() : gate))
    const props: React.ComponentProps<typeof CrmBulkBar> = {
      selectedIds: ['a', 'b', 'c', 'd', 'e'],
      visibleCount: 5,
      allChecked: true,
      onToggleAll: vi.fn(),
      onExit: vi.fn(),
      onDeselect: vi.fn(),
      onBusyChange: vi.fn(),
      owners,
      updateOwner,
    }
    const { rerender } = render(<CrmBulkBar {...props} />)
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: 'u1' } })
    await waitFor(() => expect(updateOwner).toHaveBeenCalledTimes(4))
    // 4 件を送っている間に絞り込みが変わり、e が見えなくなった
    rerender(<CrmBulkBar {...props} selectedIds={['a', 'b', 'c', 'd']} />)
    release()
    expect(await screen.findByRole('alert')).toHaveTextContent('送るのを見送った 1 件は変えていません（対象から外れた・前の保存が失敗したなど）')
    expect(updateOwner).not.toHaveBeenCalledWith('e', 'u1')
    expect(toast.success).toHaveBeenCalledWith('4 件の担当を「佐藤」にしました')
  })

  it('変えている間にバーが消えたら、まだ送っていない行は送らず、結果は toast で知らせる', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const updateOwner = vi.fn((id: string) => (id === 'e' ? Promise.resolve() : gate))
    const { unmount } = render(
      <CrmBulkBar
        selectedIds={['a', 'b', 'c', 'd', 'e']}
        visibleCount={5}
        allChecked
        onToggleAll={vi.fn()}
        onExit={vi.fn()}
        onDeselect={vi.fn()}
        onBusyChange={vi.fn()}
        owners={owners}
        updateOwner={updateOwner}
      />
    )
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: 'u1' } })
    await waitFor(() => expect(updateOwner).toHaveBeenCalledTimes(4))
    unmount()
    release()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('送るのを見送った 1 件は変えていません（対象から外れた・前の保存が失敗したなど）'))
    expect(updateOwner).not.toHaveBeenCalledWith('e', 'u1')
    expect(toast.success).toHaveBeenCalledWith('4 件の担当を「佐藤」にしました')
  })

  it('更新関数に渡す shouldSend は、バーが消えたら false を返す（更新関数の中で待っている行も送らない）', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const seen: Array<() => boolean> = []
    const updateOwner = vi.fn((_id: string, _owner: string, options: { shouldSend?: () => boolean }) => {
      if (options.shouldSend) seen.push(options.shouldSend)
      return gate
    })
    const { unmount } = render(
      <CrmBulkBar
        selectedIds={['a']}
        visibleCount={1}
        allChecked
        onToggleAll={vi.fn()}
        onExit={vi.fn()}
        onDeselect={vi.fn()}
        onBusyChange={vi.fn()}
        owners={owners}
        updateOwner={updateOwner}
      />
    )
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: 'u1' } })
    await waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]()).toBe(true)
    unmount()
    expect(seen[0]()).toBe(false)
    release()
  })

  it('更新関数に渡す shouldSend は、行が選択から外れたら false（待っている間に検索で外した行は送らない）', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const seen: Array<() => boolean> = []
    const updateOwner = vi.fn((_id: string, _owner: string, options: { shouldSend?: () => boolean }) => {
      if (options.shouldSend) seen.push(options.shouldSend)
      return gate
    })
    const props: React.ComponentProps<typeof CrmBulkBar> = {
      selectedIds: ['a'],
      visibleCount: 1,
      allChecked: true,
      onToggleAll: vi.fn(),
      onExit: vi.fn(),
      onDeselect: vi.fn(),
      onBusyChange: vi.fn(),
      owners,
      updateOwner,
    }
    const { rerender } = render(<CrmBulkBar {...props} />)
    fireEvent.change(screen.getByRole('combobox', { name: '担当をまとめて変える' }), { target: { value: 'u1' } })
    await waitFor(() => expect(seen).toHaveLength(1))
    // 待っている間に、利用者が検索で行を外した
    rerender(<CrmBulkBar {...props} selectedIds={[]} visibleCount={0} allChecked={false} />)
    expect(seen[0]()).toBe(false)
    release()
  })

  it('1 件も選んでいないときは変えられない', () => {
    renderBar({ selectedIds: [] })
    expect(screen.getByRole('combobox', { name: '担当をまとめて変える' })).toBeDisabled()
  })

  it('上限を超えて選んだら変えられず、上限を知らせる', () => {
    const many = Array.from({ length: BULK_UPDATE_MAX + 1 }, (_, i) => `id${i}`)
    const props = renderBar({ selectedIds: many, visibleCount: many.length })
    const select = screen.getByRole('combobox', { name: '担当をまとめて変える' })
    expect(select).toBeDisabled()
    expect(screen.getByText(`まとめて変えられるのは ${BULK_UPDATE_MAX} 件までです`)).toBeInTheDocument()
    fireEvent.change(select, { target: { value: 'u1' } })
    expect(props.updateOwner).not.toHaveBeenCalled()
  })

  it('上限ちょうどなら変えられる', () => {
    const ids = Array.from({ length: BULK_UPDATE_MAX }, (_, i) => `id${i}`)
    renderBar({ selectedIds: ids, visibleCount: ids.length })
    expect(screen.getByRole('combobox', { name: '担当をまとめて変える' })).not.toBeDisabled()
  })

  it('フェーズは渡したときだけ出し、選ぶと選んだ行のフェーズを変える', async () => {
    const updateStage = vi.fn().mockResolvedValue(undefined)
    const props = renderBar({
      stages: [
        { value: 'Prospecting', label: '見込み' },
        { value: 'ClosedWon', label: '受注' },
      ],
      updateStage,
    })
    fireEvent.change(screen.getByRole('combobox', { name: 'フェーズをまとめて変える' }), { target: { value: 'ClosedWon' } })
    await waitFor(() => expect(props.onDeselect).toHaveBeenCalledWith(['a', 'b']))
    expect(updateStage).toHaveBeenCalledWith('a', 'ClosedWon', expect.objectContaining({ requireRow: true }))
    expect(toast.success).toHaveBeenCalledWith('2 件のフェーズを「受注」にしました')
  })

  it('フェーズを渡さなければ出さない', () => {
    renderBar()
    expect(screen.queryByRole('combobox', { name: 'フェーズをまとめて変える' })).not.toBeInTheDocument()
  })

  it('「すべて選ぶ」と「選択をやめる」', () => {
    const props = renderBar()
    fireEvent.click(screen.getByRole('button', { name: '表示中の 3 件をすべて選ぶ' }))
    expect(props.onToggleAll).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '選択をやめる' }))
    expect(props.onExit).toHaveBeenCalled()
  })

  it('すべて選んでいるときは「すべて外す」になる', () => {
    renderBar({ allChecked: true, selectedIds: ['a', 'b', 'c'] })
    expect(screen.getByRole('button', { name: 'すべて外す' })).toBeInTheDocument()
  })
})
