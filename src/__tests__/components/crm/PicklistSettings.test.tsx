import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { PicklistSettings } from '@/components/crm/PicklistSettings'
import type { PicklistRow } from '@/lib/hooks/useCrmPicklistSettings'

/**
 * 設定の「営業」→「選択肢の設定」。商談のフェーズ・リードの状況・ToDo の状況のタブごとに、
 * 表示名・API 名・並び・既定・有効・属性をその場で直し（保存ボタンは無い）、足し、使われていないものを消す（その場の確認・モーダルにしない）。
 */

const mockHook = vi.fn()
const createRow = vi.fn()
const updateRow = vi.fn()
const deleteRow = vi.fn()
const moveRow = vi.fn()

vi.mock('@/lib/hooks/useCrmPicklistSettings', () => ({ useCrmPicklistSettings: (...a: unknown[]) => mockHook(...a) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

function stage(over: Record<string, unknown> = {}): PicklistRow {
  return {
    id: 'st1',
    space_id: 'space-1',
    org_id: 'org-1',
    created_by: 'u1',
    updated_by: null,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
    api_name: '提案',
    label: '提案',
    sort_order: 1,
    is_active: true,
    is_closed: false,
    is_won: false,
    is_post_win: false,
    is_default: false,
    default_probability: 40,
    forecast_category: 'Pipeline',
    ...over,
  } as PicklistRow
}

function lead(over: Record<string, unknown> = {}): PicklistRow {
  return {
    id: 'ls1',
    space_id: 'space-1',
    org_id: 'org-1',
    created_by: 'u1',
    updated_by: null,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
    api_name: '未対応',
    label: '未対応',
    sort_order: 1,
    is_default: false,
    is_converted: false,
    ...over,
  } as PicklistRow
}

function task(over: Record<string, unknown> = {}): PicklistRow {
  return {
    id: 'ts1',
    space_id: 'space-1',
    org_id: 'org-1',
    created_by: 'u1',
    updated_by: null,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
    api_name: '未着手',
    label: '未着手',
    sort_order: 1,
    is_default: false,
    is_closed: false,
    ...over,
  } as PicklistRow
}

type ByKind = { stage?: PicklistRow[]; lead_status?: PicklistRow[]; task_status?: PicklistRow[] }

function setup(byKind: ByKind = { stage: [stage()] }, extra: Record<string, unknown> = {}, canRead = true) {
  mockHook.mockImplementation(({ kind }: { kind: 'stage' | 'lead_status' | 'task_status' }) => ({
    rows: byKind[kind] ?? [],
    isPending: false,
    isLoadingError: false,
    error: null,
    createRow,
    updateRow,
    deleteRow,
    moveRow,
    ...extra,
  }))
  return render(<PicklistSettings spaceId="space-1" canRead={canRead} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  createRow.mockResolvedValue(stage())
  updateRow.mockResolvedValue(undefined)
  deleteRow.mockResolvedValue(undefined)
  moveRow.mockResolvedValue(undefined)
})

describe('PicklistSettings — 権限・タブ', () => {
  it('CRM を見られない人には断りだけ出し、取りに行かない', () => {
    setup({ stage: [stage()] }, {}, false)
    expect(screen.getByText('CRM の閲覧権限が必要です')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('提案')).toBeNull()
    expect(mockHook).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }))
  })

  it('開いたとき、ほかの 2 種類も先に取っておく（タブを切り替えてすぐ出す）', () => {
    setup({ stage: [stage()] })
    expect(mockHook).toHaveBeenCalledWith(expect.objectContaining({ prefetchOthers: true }))
  })

  it('3 つのタブを出し、選んだ種類の行だけを並べる', () => {
    setup({ stage: [stage()], lead_status: [lead()], task_status: [task()] })
    for (const name of ['商談のフェーズ', 'リードの状況', 'ToDo の状況']) {
      expect(screen.getByRole('tab', { name })).toBeInTheDocument()
    }
    expect(screen.getByRole('tab', { name: '商談のフェーズ' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByLabelText('提案の表示名')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'リードの状況' }))
    expect(screen.getByLabelText('未対応の表示名')).toBeInTheDocument()
    expect(screen.queryByLabelText('提案の表示名')).toBeNull()
    expect(mockHook).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'lead_status', spaceId: 'space-1' }))
    fireEvent.click(screen.getByRole('tab', { name: 'ToDo の状況' }))
    expect(screen.getByLabelText('未着手の表示名')).toBeInTheDocument()
  })

  it('読み込み中は一覧を出さず、失敗したら案内を出す', () => {
    setup({ stage: [] }, { isPending: true })
    expect(screen.queryByText('まだ選択肢がありません')).toBeNull()
  })

  it('読み込みに失敗したら案内を出す', () => {
    setup({ stage: [] }, { isLoadingError: true })
    expect(screen.getByText('選択肢を読み込めませんでした')).toBeInTheDocument()
  })

  it('並べ替えに失敗したあとの取り直しも失敗したら、未保存かもしれない一覧は隠し、エラーと「もう一度読み込む」を出す', () => {
    const refetch = vi.fn()
    setup({ stage: [stage()] }, { isRefetchError: true, refetch })
    expect(screen.getByText('最新の並びを読み込めませんでした')).toBeInTheDocument()
    expect(screen.queryByLabelText('提案の表示名')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'もう一度読み込む' }))
    expect(refetch).toHaveBeenCalledTimes(1)
  })

  it('1 件も無ければ案内を出す', () => {
    setup({ stage: [] })
    expect(screen.getByText('まだ選択肢がありません')).toBeInTheDocument()
  })
})

describe('PicklistSettings — 表示名・API 名', () => {
  it('表示名を直して外れたら保存する。変えなければ保存しない', async () => {
    setup()
    const input = screen.getByLabelText('提案の表示名')
    fireEvent.blur(input)
    expect(updateRow).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: ' 見積提示 ' } })
    fireEvent.blur(input)
    await waitFor(() => expect(updateRow).toHaveBeenCalledWith('st1', { label: '見積提示' }))
  })

  it('表示名が空なら保存せず、エラーを出す', () => {
    setup()
    const input = screen.getByLabelText('提案の表示名')
    fireEvent.change(input, { target: { value: '  ' } })
    fireEvent.blur(input)
    expect(updateRow).not.toHaveBeenCalled()
    expect(screen.getByText('表示名は 1〜80 文字にしてください')).toBeInTheDocument()
  })

  it('API 名を直して外れたら保存する（使っている商談などは自動で追従する）', async () => {
    setup()
    expect(screen.getByText(/API 名を変えると、使っている商談・リード・ToDo も新しい名前になります/)).toBeInTheDocument()
    const input = screen.getByLabelText('提案のAPI名')
    fireEvent.change(input, { target: { value: '見積提示' } })
    fireEvent.blur(input)
    await waitFor(() => expect(updateRow).toHaveBeenCalledWith('st1', { apiName: '見積提示' }))
  })

  it('ほかの行と同じ API 名には直せない', () => {
    setup({ stage: [stage(), stage({ id: 'st2', api_name: '商談', label: '商談', sort_order: 2 })] })
    const input = screen.getByLabelText('提案のAPI名')
    fireEvent.change(input, { target: { value: '商談' } })
    fireEvent.blur(input)
    expect(updateRow).not.toHaveBeenCalled()
    expect(screen.getByText('同じ API 名が既にあります')).toBeInTheDocument()
  })

  it('保存に失敗したら、DB の理由を toast で出す', async () => {
    updateRow.mockRejectedValue({ code: '22023', message: 'picklist: 既定は外せません。別のフェーズを既定にしてください' })
    setup()
    const input = screen.getByLabelText('提案の表示名')
    fireEvent.change(input, { target: { value: '新しい名前' } })
    fireEvent.blur(input)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('既定は外せません。別のフェーズを既定にしてください'))
  })
})

describe('PicklistSettings — 既定・並び', () => {
  it('「既定にする」で既定を入れ替える。今の既定の行は押せない', () => {
    setup({ stage: [stage({ is_default: true }), stage({ id: 'st2', api_name: '商談', label: '商談', sort_order: 2 })] })
    expect(screen.getByRole('button', { name: '提案は既定です' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '商談を既定にする' }))
    expect(updateRow).toHaveBeenCalledWith('st2', { isDefault: true })
  })

  it('上へ・下へで並べ替える。先頭の「上へ」と末尾の「下へ」は押せない', () => {
    setup({ stage: [stage({ api_name: 'A', label: '一番目' }), stage({ id: 'st2', api_name: 'B', label: '二番目', sort_order: 2 })] })
    expect(screen.getByRole('button', { name: '一番目を上へ' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '二番目を下へ' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '二番目を上へ' }))
    expect(moveRow).toHaveBeenCalledWith('st2', 'up', 'st1')
    fireEvent.click(screen.getByRole('button', { name: '一番目を下へ' }))
    expect(moveRow).toHaveBeenCalledWith('st1', 'down', 'st2')
  })

  it('同じ順位の行を改名した直後（moveBlocked）は、上へ・下へをどちらも押せない', () => {
    setup(
      { stage: [stage({ api_name: 'A', label: '一番目' }), stage({ id: 'st2', api_name: 'B', label: '二番目', sort_order: 2 }), stage({ id: 'st3', api_name: 'C', label: '三番目', sort_order: 3 })] },
      { moveBlocked: true }
    )
    expect(screen.getByRole('button', { name: '二番目を上へ' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '二番目を下へ' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '二番目を上へ' }))
    expect(moveRow).not.toHaveBeenCalled()
  })

  it('並びが変わっていて断られたら（40001）、DB の理由を toast で出す', async () => {
    moveRow.mockRejectedValue({ code: '40001', message: 'picklist: ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください' })
    setup({ stage: [stage(), stage({ id: 'st2', api_name: 'B', label: '二番目', sort_order: 2 })] })
    fireEvent.click(screen.getByRole('button', { name: '二番目を上へ' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('ほかの操作で並びが変わっています。読み込み直してからもう一度並べ替えてください')
    )
  })

  it('並べ替えに失敗したら toast で出す', async () => {
    moveRow.mockRejectedValue({ code: '42501', message: 'forbidden' })
    setup({ stage: [stage(), stage({ id: 'st2', api_name: 'B', label: '二番目', sort_order: 2 })] })
    fireEvent.click(screen.getByRole('button', { name: '二番目を上へ' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('この操作の権限がありません'))
  })
})

describe('PicklistSettings — フェーズの属性', () => {
  it('有効・無効を切り替える。既定のフェーズは無効にできない', () => {
    setup({ stage: [stage({ is_default: true }), stage({ id: 'st2', api_name: '商談', label: '商談', sort_order: 2 })] })
    expect(screen.getByLabelText('提案を有効にする')).toBeDisabled()
    const box = screen.getByLabelText('商談を有効にする')
    expect(box).toBeChecked()
    fireEvent.click(box)
    expect(updateRow).toHaveBeenCalledWith('st2', { isActive: false })
  })

  it('確度を直して外れたら保存する。0〜100 の整数以外は保存しない', async () => {
    setup()
    const input = screen.getByLabelText('提案の確度')
    expect((input as HTMLInputElement).value).toBe('40')
    fireEvent.change(input, { target: { value: '150' } })
    fireEvent.blur(input)
    expect(updateRow).not.toHaveBeenCalled()
    expect(screen.getByText('確度は 0〜100 の整数にしてください')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: '60' } })
    fireEvent.blur(input)
    await waitFor(() => expect(updateRow).toHaveBeenCalledWith('st1', { defaultProbability: 60 }))
  })

  it('売上予測分類を選ぶと保存する', () => {
    setup()
    fireEvent.change(screen.getByLabelText('提案の売上予測分類'), { target: { value: 'Commit' } })
    expect(updateRow).toHaveBeenCalledWith('st1', { forecastCategory: 'Commit' })
  })

  it('完了・受注・受注後の手続き中を切り替える', () => {
    setup()
    fireEvent.click(screen.getByLabelText('提案は完了'))
    expect(updateRow).toHaveBeenLastCalledWith('st1', { isClosed: true })
    fireEvent.click(screen.getByLabelText('提案は受注'))
    expect(updateRow).toHaveBeenLastCalledWith('st1', { isWon: true })
    fireEvent.click(screen.getByLabelText('提案は受注後の手続き中'))
    expect(updateRow).toHaveBeenLastCalledWith('st1', { isPostWin: true })
  })
})

describe('PicklistSettings — リード状況・ToDo の状況の属性', () => {
  it('リード状況には「取引開始済み」だけ出す（有効・確度は無い）', () => {
    setup({ lead_status: [lead()] })
    fireEvent.click(screen.getByRole('tab', { name: 'リードの状況' }))
    expect(screen.queryByLabelText('未対応を有効にする')).toBeNull()
    expect(screen.queryByLabelText('未対応の確度')).toBeNull()
    fireEvent.click(screen.getByLabelText('未対応は取引開始済み'))
    expect(updateRow).toHaveBeenCalledWith('ls1', { isConverted: true })
  })

  it('ToDo の状況には「完了」だけ出す', () => {
    setup({ task_status: [task()] })
    fireEvent.click(screen.getByRole('tab', { name: 'ToDo の状況' }))
    expect(screen.queryByLabelText('未着手は受注')).toBeNull()
    fireEvent.click(screen.getByLabelText('未着手は完了'))
    expect(updateRow).toHaveBeenCalledWith('ts1', { isClosed: true })
  })
})

describe('PicklistSettings — 消す', () => {
  it('削除はその場で確認する（モーダルにしない）。やめれば消さない', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '提案を削除' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('消しますか？ 使われている選択肢は消せません（無効にしてください）')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(deleteRow).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '提案を削除' }))
    fireEvent.click(screen.getByRole('button', { name: '消す' }))
    await waitFor(() => expect(deleteRow).toHaveBeenCalledWith('st1'))
  })

  it('使われていて消せないときは、DB の理由を toast で出す', async () => {
    deleteRow.mockRejectedValue({ code: '22023', message: 'picklist: 「提案」は商談で使われているので消せません。無効にしてください' })
    setup()
    fireEvent.click(screen.getByRole('button', { name: '提案を削除' }))
    fireEvent.click(screen.getByRole('button', { name: '消す' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('「提案」は商談で使われているので消せません。無効にしてください'))
  })
})

describe('PicklistSettings — 足す', () => {
  const fillAdd = (label: string, api: string) => {
    fireEvent.change(screen.getByLabelText('新しい選択肢の表示名'), { target: { value: label } })
    fireEvent.change(screen.getByLabelText('新しい選択肢のAPI名'), { target: { value: api } })
  }

  it('フェーズを足す。表示名が空なら API 名を使う。作ったら入力欄を空にする', async () => {
    setup()
    fillAdd('', ' 見積提示 ')
    fireEvent.change(screen.getByLabelText('新しい選択肢の確度'), { target: { value: '30' } })
    fireEvent.change(screen.getByLabelText('新しい選択肢の売上予測分類'), { target: { value: 'BestCase' } })
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    await waitFor(() =>
      expect(createRow).toHaveBeenCalledWith({
        apiName: '見積提示',
        label: '見積提示',
        isDefault: false,
        isClosed: false,
        isWon: false,
        isPostWin: false,
        defaultProbability: 30,
        forecastCategory: 'BestCase',
      })
    )
    await waitFor(() => expect((screen.getByLabelText('新しい選択肢のAPI名') as HTMLInputElement).value).toBe(''))
  })

  it('リード状況・ToDo の状況の足し方は、その種類の属性だけを送る', async () => {
    setup({ lead_status: [lead()], task_status: [task()] })
    fireEvent.click(screen.getByRole('tab', { name: 'リードの状況' }))
    expect(screen.queryByLabelText('新しい選択肢の確度')).toBeNull()
    fillAdd('商談化', '商談化')
    fireEvent.click(screen.getByLabelText('新しい選択肢は取引開始済み'))
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    await waitFor(() => expect(createRow).toHaveBeenCalledWith({ apiName: '商談化', label: '商談化', isDefault: false, isConverted: true }))

    createRow.mockClear()
    fireEvent.click(screen.getByRole('tab', { name: 'ToDo の状況' }))
    fillAdd('保留', '保留')
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    await waitFor(() => expect(createRow).toHaveBeenCalledWith({ apiName: '保留', label: '保留', isDefault: false, isClosed: false }))
  })

  it('API 名が空・重複・確度が範囲外なら送らずエラーを出す', () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('API 名は 1〜80 文字にしてください')).toBeInTheDocument()
    fillAdd('提案', '提案')
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('同じ API 名が既にあります')).toBeInTheDocument()
    fillAdd('新規', '新規')
    fireEvent.change(screen.getByLabelText('新しい選択肢の確度'), { target: { value: '101' } })
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('確度は 0〜100 の整数にしてください')).toBeInTheDocument()
    expect(createRow).not.toHaveBeenCalled()
  })

  it('受注にするには完了も要る、受注後の手続き中は完了と同時に付けられない（DB と同じ断り）', () => {
    setup()
    fillAdd('受注', '受注')
    fireEvent.click(screen.getByLabelText('新しい選択肢は受注'))
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('受注にするには、完了にもしてください')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('新しい選択肢は完了'))
    fireEvent.click(screen.getByLabelText('新しい選択肢は受注後の手続き中'))
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('受注後の手続き中は、完了していないフェーズにだけ付けられます')).toBeInTheDocument()
    expect(createRow).not.toHaveBeenCalled()
  })

  it('足すのに失敗したら、DB の理由をフォームに出す', async () => {
    createRow.mockRejectedValue({ code: '23505', message: 'picklist: 「新規」は既にあります' })
    setup()
    fillAdd('新規', '新規')
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    await waitFor(() => expect(within(screen.getByTestId('crm-picklist-add')).getByText('「新規」は既にあります')).toBeInTheDocument())
  })
})
