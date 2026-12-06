import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { toast } from 'sonner'
import { CsvExportButton } from '@/components/crm/CsvExportButton'
import { parseCsv } from '@/lib/crm/csv'
import { IMPORT_MAX_ROWS } from '@/lib/crm/sf/importResult'

/**
 * 一覧の「CSV で書き出す」。いま出ている行（渡された行の全件）を書き出す。0 件なら押せない。
 * 参照先の名前は渡された表から引く。ファイルの保存は download.ts（ここでは差し替えて中身を見る）。
 */

const mockLoad = vi.fn()
const saved: Array<{ fileName: string; text: string }> = []

vi.mock('@/lib/hooks/useCrmCustomFieldDefs', () => ({ useCrmCustomFieldDefsLoader: () => (...a: unknown[]) => mockLoad(...a) }))
vi.mock('@/lib/crm/download', () => ({
  downloadTextFile: (fileName: string, text: string) => {
    saved.push({ fileName, text })
  },
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const ACC = '00000000-0000-4000-8000-000000000001'

const rows = [
  { id: '00000000-0000-4000-8000-000000000011', last_name: '山田', account_id: ACC, name: '山田' },
  { id: '00000000-0000-4000-8000-000000000012', last_name: '佐藤', account_id: null, name: '佐藤' },
]

beforeEach(() => {
  vi.clearAllMocks()
  saved.length = 0
  mockLoad.mockResolvedValue([])
})

describe('CsvExportButton', () => {
  it('件数をツールチップに出し、押すと渡された行の全件を CSV で保存する', async () => {
    render(<CsvExportButton spaceId="s1" sobject="Contact" rows={rows} getLookups={() => ({ accountNameById: new Map([[ACC, '株式会社A']]) })} />)
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    expect(button).toHaveAttribute('title', expect.stringContaining('2 件'))
    fireEvent.click(button)

    await waitFor(() => expect(saved).toHaveLength(1))
    expect(saved[0].fileName).toMatch(/^crm-contact-\d{8}-\d{4}\.csv$/)
    const [headers, ...body] = parseCsv(saved[0].text)
    expect(body).toHaveLength(2)
    expect(body[0][headers.indexOf('Account.Name')]).toBe('株式会社A')
    expect(body[1][headers.indexOf('LastName')]).toBe('佐藤')
  })

  it('取り込みの上限を超えるときは、上限ごとのファイルに分けて保存する', async () => {
    const many = Array.from({ length: IMPORT_MAX_ROWS + 3 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, last_name: `姓${i}`, name: `姓${i}` }))
    render(<CsvExportButton spaceId="s1" sobject="Contact" rows={many} />)
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    expect(button).toHaveAttribute('title', expect.stringContaining('分けて'))
    fireEvent.click(button)
    await waitFor(() => expect(saved).toHaveLength(2))
    expect(saved.map((f) => f.fileName.replace(/\d{8}-\d{4}/, 'DATE'))).toEqual(['crm-contact-DATE-part1.csv', 'crm-contact-DATE-part2.csv'])
    expect(parseCsv(saved[0].text)).toHaveLength(IMPORT_MAX_ROWS + 1)
    expect(parseCsv(saved[1].text)).toHaveLength(3 + 1)
    expect(toast.success).toHaveBeenCalled()
  })

  it('0 件のときは押せない', () => {
    render(<CsvExportButton spaceId="s1" sobject="Contact" rows={[]} />)
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(saved).toHaveLength(0)
    expect(mockLoad).not.toHaveBeenCalled()
  })

  it('一覧を開いただけでは、カスタム項目の定義を取りに行かない（押したときに取る）', () => {
    render(<CsvExportButton spaceId="s1" sobject="Contact" rows={rows} />)
    expect(mockLoad).not.toHaveBeenCalled()
  })

  it('カスタム項目の定義を、その種類の分だけ使う', async () => {
    mockLoad.mockResolvedValue([
      { sobject: 'Contact', api_name: 'Rank__c', label: 'ランク', data_type: 'text', picklist_values: [], sort_order: 1 },
      { sobject: 'Account', api_name: 'Other__c', label: '別', data_type: 'text', picklist_values: [], sort_order: 1 },
    ])
    render(<CsvExportButton spaceId="s1" sobject="Contact" rows={rows} />)
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    await waitFor(() => expect(saved).toHaveLength(1))
    const header = parseCsv(saved[0].text)[0]
    expect(header).toContain('Rank__c')
    expect(header).not.toContain('Other__c')
  })

  it('定義の取得が終わるまで書き出さず、終わったらカスタム項目の列も入れる（黙って抜けない）', async () => {
    let release: (v: unknown) => void = () => {}
    mockLoad.mockReturnValue(new Promise((resolve) => (release = resolve)))
    render(<CsvExportButton spaceId="s1" sobject="Contact" rows={rows} />)
    const button = screen.getByRole('button', { name: 'CSV で書き出す' })
    fireEvent.click(button)
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(saved).toHaveLength(0)
    release([{ sobject: 'Contact', api_name: 'Rank__c', label: 'ランク', data_type: 'text', picklist_values: [], sort_order: 1 }])
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(mockLoad).toHaveBeenCalledTimes(1)
    expect(parseCsv(saved[0].text)[0]).toContain('Rank__c')
    await waitFor(() => expect(button).toBeEnabled())
  })

  it('定義の取得を待っている間に一覧を離れたら、保存しない（移動先でダウンロードが始まらない）', async () => {
    let release: (v: unknown) => void = () => {}
    mockLoad.mockReturnValue(new Promise((resolve) => (release = resolve)))
    const view = render(<CsvExportButton spaceId="s1" sobject="Contact" rows={rows} />)
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    view.unmount()
    await act(async () => {
      release([])
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(saved).toHaveLength(0)
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('定義を取れなかったら、書き出さずにエラーを出す', async () => {
    mockLoad.mockRejectedValue(new Error('network'))
    render(<CsvExportButton spaceId="s1" sobject="Contact" rows={rows} />)
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(saved).toHaveLength(0)
    await waitFor(() => expect(screen.getByRole('button', { name: 'CSV で書き出す' })).toBeEnabled())
  })

  it('書き出しに失敗したら、エラーを出す', async () => {
    render(<CsvExportButton spaceId="s1" sobject="Contact" rows={rows} getLookups={() => { throw new Error('boom') }} />)
    fireEvent.click(screen.getByRole('button', { name: 'CSV で書き出す' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(saved).toHaveLength(0)
  })
})
