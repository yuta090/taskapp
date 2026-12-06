import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { CustomFieldsSection, type CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import type { CustomFieldDefShape } from '@/lib/crm/customFields'

/**
 * Inspector の「その他の項目」（カスタム項目）。型ごとの入力欄・その場で保存・定義の無い値の表示・0 件のときの案内。
 */

type Def = CustomFieldDefShape & { id: string }
const def = (over: Partial<Def>): Def => ({
  id: over.api_name ?? 'd1',
  api_name: 'Rank__c',
  label: 'ランク',
  data_type: 'text',
  picklist_values: [],
  sort_order: 1,
  ...over,
})

const onSave = vi.fn<CustomFieldsSectionData['onSave']>()

function setup(over: Partial<React.ComponentProps<typeof CustomFieldsSection>> = {}) {
  return render(
    <CustomFieldsSection
      defs={[def({})]}
      values={{}}
      canManage={false}
      settingsHref="/o1/project/s1/settings"
      canEdit
      onSave={onSave}
      {...over}
    />
  )
}

beforeEach(() => {
  onSave.mockReset()
  onSave.mockResolvedValue(null)
})

describe('型ごとの入力欄', () => {
  it('テキストは入力欄。外れたら保存する（前後の空白は除く）', async () => {
    setup({ values: { Rank__c: 'A' } })
    const input = screen.getByLabelText('ランク') as HTMLInputElement
    expect(input.value).toBe('A')
    fireEvent.change(input, { target: { value: ' B ' } })
    fireEvent.blur(input)
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('Rank__c', 'B'))
  })

  it('変えずに外れても保存しない', () => {
    setup({ values: { Rank__c: 'A' } })
    fireEvent.blur(screen.getByLabelText('ランク'))
    expect(onSave).not.toHaveBeenCalled()
  })

  it('空にして外れると消す（null）', async () => {
    setup({ values: { Rank__c: 'A' } })
    const input = screen.getByLabelText('ランク')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.blur(input)
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('Rank__c', null))
  })

  it('長文は textarea', () => {
    setup({ defs: [def({ data_type: 'textarea' })], values: { Rank__c: 'a\nb' } })
    expect(screen.getByLabelText('ランク').tagName).toBe('TEXTAREA')
  })

  it('数値は数にして保存する。読めない文字は保存せずにエラーを出す', async () => {
    setup({ defs: [def({ data_type: 'number' })] })
    const input = screen.getByLabelText('ランク')
    fireEvent.change(input, { target: { value: '1,200' } })
    fireEvent.blur(input)
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('Rank__c', 1200))

    onSave.mockClear()
    fireEvent.change(input, { target: { value: 'abc' } })
    fireEvent.blur(input)
    expect(await screen.findByText('数で入れてください')).toBeInTheDocument()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('日付は date の入力欄。そろった値で保存する', async () => {
    setup({ defs: [def({ data_type: 'date' })] })
    const input = screen.getByLabelText('ランク') as HTMLInputElement
    expect(input.type).toBe('date')
    fireEvent.change(input, { target: { value: '2026-10-05' } })
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('Rank__c', '2026-10-05'))
  })

  it('日時は datetime-local の入力欄。時差つきの文字で保存する', async () => {
    setup({ defs: [def({ data_type: 'datetime' })] })
    const input = screen.getByLabelText('ランク') as HTMLInputElement
    expect(input.type).toBe('datetime-local')
    fireEvent.change(input, { target: { value: '2026-10-05T09:30' } })
    await waitFor(() => expect(onSave).toHaveBeenCalled())
    expect(onSave.mock.calls[0][1]).toMatch(/^2026-10-05T09:30:00\.000[+-]\d{2}:\d{2}$/)
  })

  it('チェックは押した時点で true / false を保存する', async () => {
    setup({ defs: [def({ data_type: 'checkbox' })], values: { Rank__c: true } })
    const box = screen.getByLabelText('ランク') as HTMLInputElement
    expect(box.checked).toBe(true)
    fireEvent.click(box)
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('Rank__c', false))
  })

  it('選択リストは選んだ時点で保存する。「未設定」で消す', async () => {
    setup({ defs: [def({ data_type: 'picklist', picklist_values: ['見込み', '受注'] })], values: { Rank__c: '見込み' } })
    const select = screen.getByLabelText('ランク') as HTMLSelectElement
    expect(select.value).toBe('見込み')
    fireEvent.change(select, { target: { value: '受注' } })
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('Rank__c', '受注'))
    fireEvent.change(select, { target: { value: '' } })
    await waitFor(() => expect(onSave).toHaveBeenCalledWith('Rank__c', null))
  })

  it('選択肢に無い今の値も、選択肢の中に残して見せる', () => {
    setup({ defs: [def({ data_type: 'picklist', picklist_values: ['受注'] })], values: { Rank__c: '古い値' } })
    expect((screen.getByLabelText('ランク') as HTMLSelectElement).value).toBe('古い値')
  })

  it('メール・電話・URL は文字の入力欄', () => {
    setup({
      defs: [
        def({ api_name: 'M__c', label: 'メール', data_type: 'email' }),
        def({ api_name: 'P__c', label: '電話', data_type: 'phone' }),
        def({ api_name: 'U__c', label: 'サイト', data_type: 'url' }),
      ],
    })
    for (const label of ['メール', '電話', 'サイト']) expect((screen.getByLabelText(label) as HTMLInputElement).type).toBe('text')
  })
})

describe('保存に失敗したとき', () => {
  it('理由を出し、入力欄を元の値へ戻す', async () => {
    onSave.mockResolvedValue('Rank__c: 255 文字までです')
    setup({ values: { Rank__c: 'A' } })
    const input = screen.getByLabelText('ランク') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'B' } })
    fireEvent.blur(input)
    expect(await screen.findByText('Rank__c: 255 文字までです')).toBeInTheDocument()
    expect(input.value).toBe('A')
  })
})

describe('続けて保存したとき（古い保存の結果は新しい入力を上書きしない）', () => {
  const deferred = () => {
    let resolve!: (v: string | null) => void
    const promise = new Promise<string | null>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }
  const values = (v: string) => ({ Rank__c: v })
  const rowProps = (v: string) => ({
    defs: [def({})],
    values: values(v),
    canManage: false,
    settingsHref: '/o1/project/s1/settings',
    canEdit: true,
    onSave,
  })

  it('A→B→C と続けて、C が成功したあとに B が失敗しても、C のまま・エラーも出さない', async () => {
    const b = deferred()
    const c = deferred()
    onSave.mockReturnValueOnce(b.promise).mockReturnValueOnce(c.promise)
    const { rerender } = render(<CustomFieldsSection {...rowProps('A')} />)
    const input = screen.getByLabelText('ランク') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'B' } })
    fireEvent.blur(input)
    fireEvent.change(input, { target: { value: 'C' } })
    fireEvent.blur(input)
    expect(onSave).toHaveBeenCalledTimes(2)

    await act(async () => {
      c.resolve(null)
    })
    rerender(<CustomFieldsSection {...rowProps('C')} />)
    await waitFor(() => expect(input.value).toBe('C'))
    await act(async () => {
      b.resolve('Rank__c: 255 文字までです')
    })
    expect(input.value).toBe('C')
    expect(screen.queryByText('Rank__c: 255 文字までです')).toBeNull()
  })

  it('新しい保存が失敗したら、最後に成功した値へ戻してエラーを出す', async () => {
    const c = deferred()
    onSave.mockResolvedValueOnce(null).mockReturnValueOnce(c.promise)
    const { rerender } = render(<CustomFieldsSection {...rowProps('A')} />)
    const input = screen.getByLabelText('ランク') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'B' } })
    fireEvent.blur(input)
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    rerender(<CustomFieldsSection {...rowProps('B')} />)
    fireEvent.change(input, { target: { value: 'C' } })
    fireEvent.blur(input)
    c.resolve('Rank__c: 255 文字までです')
    expect(await screen.findByText('Rank__c: 255 文字までです')).toBeInTheDocument()
    expect(input.value).toBe('B')
  })

  it('古い保存が失敗しても、あとから入力した値の保存中のエラー表示を壊さない', async () => {
    const b = deferred()
    const c = deferred()
    onSave.mockReturnValueOnce(b.promise).mockReturnValueOnce(c.promise)
    render(<CustomFieldsSection {...rowProps('A')} />)
    const input = screen.getByLabelText('ランク') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'B' } })
    fireEvent.blur(input)
    fireEvent.change(input, { target: { value: 'C' } })
    fireEvent.blur(input)
    c.resolve('Rank__c: 長すぎます')
    expect(await screen.findByText('Rank__c: 長すぎます')).toBeInTheDocument()
    await act(async () => {
      b.resolve('Rank__c: 別のエラー')
    })
    expect(screen.queryByText('Rank__c: 別のエラー')).toBeNull()
    expect(screen.getByText('Rank__c: 長すぎます')).toBeInTheDocument()
    expect(input.value).toBe('A')
  })
})

describe('見るだけの人', () => {
  it('入力欄を出さず、型に合わせた文字で出す。未入力は「未入力」', () => {
    setup({
      canEdit: false,
      defs: [
        def({ api_name: 'A__c', label: '金額', data_type: 'currency', sort_order: 1 }),
        def({ api_name: 'B__c', label: '重要', data_type: 'checkbox', sort_order: 2 }),
        def({ api_name: 'C__c', label: 'メモ', data_type: 'text', sort_order: 3 }),
      ],
      values: { A__c: 1500000, B__c: true },
    })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.getByText('¥1,500,000')).toBeInTheDocument()
    expect(screen.getByText('はい')).toBeInTheDocument()
    expect(screen.getByText('未入力')).toBeInTheDocument()
  })
})

describe('定義の無い項目・0 件のとき', () => {
  it('定義の無い __c のキーは「定義の無い項目」に、読むだけで出す', () => {
    setup({ values: { Rank__c: 'A', Old__c: '残った値' } })
    const orphans = screen.getByTestId('crm-custom-fields-orphans')
    expect(orphans).toHaveTextContent('定義の無い項目')
    expect(orphans).toHaveTextContent('Old__c')
    expect(orphans).toHaveTextContent('残った値')
    expect(orphans.querySelector('input,textarea,select')).toBeNull()
  })

  it('定義が 0 件で、設定できる人には案内を出す（設定画面へのリンク）', () => {
    setup({ defs: [], canManage: true })
    const link = screen.getByRole('link', { name: /項目の設定/ })
    expect(link).toHaveAttribute('href', '/o1/project/s1/settings')
  })

  it('定義が 0 件で、設定できない人には節を出さない', () => {
    const { container } = setup({ defs: [], canManage: false })
    expect(container).toBeEmptyDOMElement()
  })
})
