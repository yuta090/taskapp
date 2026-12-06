import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, fireEvent, waitFor } from '@testing-library/react'
import { toast } from 'sonner'
import { CustomFieldDefsSettings } from '@/components/crm/CustomFieldDefsSettings'
import type { CrmCustomFieldDef } from '@/types/database'

/**
 * 設定の「営業」→「項目の設定」。種類（取引先・責任者・商談・リード・ToDo）のタブごとに、
 * カスタム項目の定義を並べ・足し・直し（その場で保存）・並べ替え・消す（その場の確認・モーダルにしない）。
 */

const mockDefs = vi.fn()
const createDef = vi.fn()
const updateDef = vi.fn()
const deleteDef = vi.fn()
const moveDef = vi.fn()

vi.mock('@/lib/hooks/useCrmCustomFieldDefs', () => ({ useCrmCustomFieldDefs: (...a: unknown[]) => mockDefs(...a) }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

function def(over: Partial<CrmCustomFieldDef>): CrmCustomFieldDef {
  return {
    id: over.api_name ?? 'Rank__c',
    space_id: 'space-1',
    org_id: 'org-1',
    created_by: 'u1',
    updated_by: null,
    created_at: '2026-12-06T00:00:00Z',
    updated_at: '2026-12-06T00:00:00Z',
    sobject: 'Account',
    api_name: 'Rank__c',
    label: 'ランク',
    data_type: 'text',
    picklist_values: [],
    sort_order: 1,
    ...over,
  }
}

function setup(defs: CrmCustomFieldDef[] = [], extra: Record<string, unknown> = {}, canRead = true) {
  mockDefs.mockReturnValue({
    defs,
    defsOf: (sobject: string) => defs.filter((d) => d.sobject === sobject).sort((a, b) => a.sort_order - b.sort_order),
    isPending: false,
    isLoadingError: false,
    error: null,
    createDef,
    updateDef,
    deleteDef,
    moveDef,
    ...extra,
  })
  return render(<CustomFieldDefsSettings spaceId="space-1" canRead={canRead} />)
}

beforeEach(() => {
  vi.clearAllMocks()
  createDef.mockResolvedValue(def({}))
  updateDef.mockResolvedValue(undefined)
  deleteDef.mockResolvedValue(undefined)
  moveDef.mockResolvedValue(undefined)
})

describe('CustomFieldDefsSettings — タブと一覧', () => {
  it('5 つの種類のタブを出し、選んだ種類の定義だけを並べる', () => {
    setup([
      def({ api_name: 'A__c', label: '取引先の項目', sobject: 'Account' }),
      def({ api_name: 'C__c', label: '責任者の項目', sobject: 'Contact' }),
    ])
    for (const name of ['取引先', '責任者', '商談', 'リード', 'ToDo']) {
      expect(screen.getByRole('tab', { name })).toBeInTheDocument()
    }
    expect(screen.getByRole('tab', { name: '取引先' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByDisplayValue('取引先の項目')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('責任者の項目')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '責任者' }))
    expect(screen.getByDisplayValue('責任者の項目')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('取引先の項目')).toBeNull()
  })

  it('行に表示名・API 名・型を出す。定義が無ければ案内を出す', () => {
    setup([def({ api_name: 'Rank__c', label: 'ランク', data_type: 'currency' })])
    const row = screen.getByTestId('crm-custom-field-def-Rank__c')
    expect(within(row).getByDisplayValue('ランク')).toBeInTheDocument()
    expect(row).toHaveTextContent('Rank__c')
    expect(row).toHaveTextContent('通貨')
    fireEvent.click(screen.getByRole('tab', { name: '商談' }))
    expect(screen.getByText('まだ項目がありません')).toBeInTheDocument()
  })

  it('読み込み中は一覧を出さない', () => {
    setup([], { isPending: true })
    expect(screen.queryByText('まだ項目がありません')).toBeNull()
  })
})

describe('CustomFieldDefsSettings — 直す・並べ替える・消す', () => {
  it('表示名を直して外れたら保存する。変えなければ保存しない', async () => {
    setup([def({})])
    const input = screen.getByLabelText('ランクの表示名')
    fireEvent.blur(input)
    expect(updateDef).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: ' 取引ランク ' } })
    fireEvent.blur(input)
    await waitFor(() => expect(updateDef).toHaveBeenCalledWith('Rank__c', { label: '取引ランク' }))
  })

  it('表示名が空なら保存せず、エラーを出す', () => {
    setup([def({})])
    const input = screen.getByLabelText('ランクの表示名')
    fireEvent.change(input, { target: { value: '  ' } })
    fireEvent.blur(input)
    expect(updateDef).not.toHaveBeenCalled()
    expect(screen.getByText('表示名を入れてください')).toBeInTheDocument()
  })

  it('選択リストの選択肢を直して外れたら保存する。1 つも無ければ保存しない', async () => {
    setup([def({ api_name: 'S__c', label: '段階', data_type: 'picklist', picklist_values: ['A', 'B'] })])
    const area = screen.getByLabelText('段階の選択肢') as HTMLTextAreaElement
    expect(area.value).toBe('A\nB')
    fireEvent.change(area, { target: { value: 'A\n\nB\nC ' } })
    fireEvent.blur(area)
    await waitFor(() => expect(updateDef).toHaveBeenCalledWith('S__c', { picklistValues: ['A', 'B', 'C'] }))

    updateDef.mockClear()
    fireEvent.change(area, { target: { value: '\n' } })
    fireEvent.blur(area)
    expect(updateDef).not.toHaveBeenCalled()
    expect(screen.getByText('選択肢を 1 つ以上入れてください')).toBeInTheDocument()
  })

  it('選択リスト以外には選択肢の欄を出さない', () => {
    setup([def({})])
    expect(screen.queryByLabelText('ランクの選択肢')).toBeNull()
  })

  it('上へ・下へで並べ替える。先頭の「上へ」と末尾の「下へ」は押せない', () => {
    setup([
      def({ api_name: 'A__c', label: '一番目', sort_order: 1 }),
      def({ api_name: 'B__c', label: '二番目', sort_order: 2 }),
    ])
    expect(screen.getByRole('button', { name: '一番目を上へ' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '二番目を下へ' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '二番目を上へ' }))
    expect(moveDef).toHaveBeenCalledWith('B__c', 'up')
    fireEvent.click(screen.getByRole('button', { name: '一番目を下へ' }))
    expect(moveDef).toHaveBeenCalledWith('A__c', 'down')
  })

  it('削除はその場で確認する（モーダルにしない）。やめれば消さない', async () => {
    setup([def({})])
    fireEvent.click(screen.getByRole('button', { name: 'ランクを削除' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('消しますか？ 入っている値は残ります')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(screen.queryByText('消しますか？ 入っている値は残ります')).toBeNull()
    expect(deleteDef).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'ランクを削除' }))
    fireEvent.click(screen.getByRole('button', { name: '消す' }))
    await waitFor(() => expect(deleteDef).toHaveBeenCalledWith('Rank__c'))
  })

  it('保存・並べ替え・削除に失敗したら、理由を toast で出す', async () => {
    updateDef.mockRejectedValue({ code: '22023', message: 'custom_field_def: 表示名は 1〜80 文字にしてください' })
    setup([def({})])
    const input = screen.getByLabelText('ランクの表示名')
    fireEvent.change(input, { target: { value: '新しい名前' } })
    fireEvent.blur(input)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('表示名は 1〜80 文字にしてください'))
  })
})

describe('CustomFieldDefsSettings — 足す', () => {
  const fillAdd = (label: string, api: string) => {
    fireEvent.change(screen.getByLabelText('新しい項目の表示名'), { target: { value: label } })
    fireEvent.change(screen.getByLabelText('新しい項目の API 名'), { target: { value: api } })
  }

  it('API 名に __c を自動で付けて作る。作ったら入力欄を空にする', async () => {
    setup()
    fillAdd(' ランク ', 'Rank')
    fireEvent.change(screen.getByLabelText('新しい項目の型'), { target: { value: 'currency' } })
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    await waitFor(() =>
      expect(createDef).toHaveBeenCalledWith({ sobject: 'Account', apiName: 'Rank__c', label: 'ランク', dataType: 'currency', picklistValues: undefined })
    )
    await waitFor(() => expect((screen.getByLabelText('新しい項目の表示名') as HTMLInputElement).value).toBe(''))
  })

  it('選択リストを選ぶと選択肢の欄を出し、1 行 1 つで送る', async () => {
    setup()
    expect(screen.queryByLabelText('新しい項目の選択肢')).toBeNull()
    fillAdd('段階', 'Stage__c')
    fireEvent.change(screen.getByLabelText('新しい項目の型'), { target: { value: 'picklist' } })
    fireEvent.change(screen.getByLabelText('新しい項目の選択肢'), { target: { value: '見込み\n受注\n' } })
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    await waitFor(() =>
      expect(createDef).toHaveBeenCalledWith({
        sobject: 'Account',
        apiName: 'Stage__c',
        label: '段階',
        dataType: 'picklist',
        picklistValues: ['見込み', '受注'],
      })
    )
  })

  it('開いているタブの種類で作る', async () => {
    setup()
    fireEvent.click(screen.getByRole('tab', { name: 'ToDo' }))
    fillAdd('メモ', 'Memo__c')
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    await waitFor(() => expect(createDef).toHaveBeenCalledWith(expect.objectContaining({ sobject: 'Task', apiName: 'Memo__c' })))
  })

  it('入力に誤りがあれば送らず、理由を出す（予約名・重複・選択肢なし・表示名なし）', () => {
    setup([def({ api_name: 'Rank__c' })])
    fillAdd('名前', 'NameKana')
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('この API 名は標準の項目が使っています')).toBeInTheDocument()

    fillAdd('名前', 'rank')
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('同じ API 名の項目が既にあります')).toBeInTheDocument()

    fillAdd('', 'Other')
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('表示名を入れてください')).toBeInTheDocument()

    fillAdd('段階', 'Stage')
    fireEvent.change(screen.getByLabelText('新しい項目の型'), { target: { value: 'picklist' } })
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(screen.getByText('選択肢を 1 つ以上入れてください')).toBeInTheDocument()
    expect(createDef).not.toHaveBeenCalled()
  })

  it('サーバーが断ったときは理由を出し、入力は残す', async () => {
    createDef.mockRejectedValue({ code: '23505', message: 'custom_field_def: Rank__c は既にあります' })
    setup()
    fillAdd('ランク', 'Rank')
    fireEvent.click(screen.getByRole('button', { name: '追加' }))
    expect(await screen.findByText('Rank__c は既にあります')).toBeInTheDocument()
    expect((screen.getByLabelText('新しい項目の表示名') as HTMLInputElement).value).toBe('ランク')
  })
})

describe('CRM の閲覧権限が無い管理者', () => {
  it('「CRM の閲覧権限が必要です」を出し、種類のタブ・一覧・追加の欄は出さない。定義も取りに行かない', () => {
    setup([def({})], {}, false)
    const root = screen.getByTestId('crm-custom-field-defs-settings')
    expect(within(root).getByText('項目の設定')).toBeInTheDocument()
    expect(within(root).getByText('CRM の閲覧権限が必要です')).toBeInTheDocument()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByTestId('crm-custom-field-def-Rank__c')).toBeNull()
    expect(screen.queryByTestId('crm-custom-field-def-add')).toBeNull()
    expect(mockDefs).toHaveBeenCalledWith(expect.objectContaining({ spaceId: 'space-1', enabled: false }))
  })

  it('閲覧権限があれば、これまでどおり出る', () => {
    setup([def({})])
    expect(screen.queryByText('CRM の閲覧権限が必要です')).toBeNull()
    expect(screen.getByRole('tablist')).toBeInTheDocument()
    expect(mockDefs).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }))
  })
})
