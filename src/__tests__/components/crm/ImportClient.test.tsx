import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { ImportClient } from '@/app/(internal)/[orgId]/project/[spaceId]/crm/import/ImportClient'

/**
 * CSV の取り込み画面。対象 → ファイル → 列の対応 → 照合 → 予行 → 取り込む。
 * 失敗が 1 行でもあれば「取り込む」は出さない。編集のチェックが無い人には何も出さない。
 */

const mockMine = vi.fn()
const mockRun = vi.fn()
const mockDefs = vi.fn()
let searchParams = new URLSearchParams()

vi.mock('@/lib/hooks/useCrmAccess', () => ({
  useCrmAccessMine: (...a: unknown[]) => mockMine(...a),
  selectMyAccess: (rows: Array<{ space_id: string; can_write: boolean }>, spaceId: string) => {
    const r = rows.find((x) => x.space_id === spaceId)
    return { canRead: !!r, canWrite: !!r?.can_write }
  },
}))
vi.mock('@/lib/hooks/useCrmImport', () => ({ useCrmImport: () => ({ run: (...a: unknown[]) => mockRun(...a) }) }))
vi.mock('@/lib/hooks/useCrmCustomFieldDefs', () => ({ useCrmCustomFieldDefs: (...a: unknown[]) => mockDefs(...a) }))
vi.mock('next/navigation', () => ({ useSearchParams: () => searchParams }))

const ORG = 'o1'
const SPACE = 's1'

function setup() {
  return render(<ImportClient orgId={ORG} spaceId={SPACE} />)
}

function csvFile(text: string | Uint8Array, name = 'import.csv') {
  const part = typeof text === 'string' ? new TextEncoder().encode(text) : text
  return new File([part as BlobPart], name, { type: 'text/csv' })
}

async function choose(file: File) {
  fireEvent.change(screen.getByLabelText('CSV ファイルを選ぶ'), { target: { files: [file] } })
  await screen.findByTestId('crm-import-mapping')
}

/** カスタム項目の定義（Account の分）。読み込み中・失敗も作れる */
function setDefs(
  defs: Array<{ api_name: string; data_type: string; picklist_values?: string[] }>,
  state: { isPending?: boolean; isLoadingError?: boolean } = {}
) {
  const all = defs.map((d, i) => ({ sobject: 'Account', label: d.api_name, picklist_values: [], sort_order: i + 1, ...d }))
  mockDefs.mockReturnValue({
    defs: all,
    defsOf: (sobject: string) => all.filter((d) => d.sobject === sobject),
    isPending: state.isPending ?? false,
    isLoadingError: state.isLoadingError ?? false,
  })
}

const okPreview = { inserted: 2, updated: 0, errors: [], committed: false }

beforeEach(() => {
  vi.clearAllMocks()
  searchParams = new URLSearchParams()
  mockMine.mockReturnValue({ rows: [{ space_id: SPACE, can_write: true }], isPending: false, isLoadingError: false })
  mockRun.mockResolvedValue(okPreview)
  setDefs([])
})

describe('権限', () => {
  it('編集のチェックが無い人には「編集の権限がありません」だけを出す', () => {
    mockMine.mockReturnValue({ rows: [{ space_id: SPACE, can_write: false }], isPending: false, isLoadingError: false })
    setup()
    expect(screen.getByText('編集の権限がありません')).toBeInTheDocument()
    expect(screen.queryByLabelText('CSV ファイルを選ぶ')).toBeNull()
  })

  it('チェックの確認中は、権限が無いとは出さない', () => {
    mockMine.mockReturnValue({ rows: [], isPending: true, isLoadingError: false })
    setup()
    expect(screen.queryByText('編集の権限がありません')).toBeNull()
  })
})

describe('対象', () => {
  it('既定は取引先。?object= で初期値を変えられる', () => {
    setup()
    expect(screen.getByRole('button', { name: '取引先' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('?object=Task なら ToDo', () => {
    searchParams = new URLSearchParams('object=Task')
    setup()
    expect(screen.getByRole('button', { name: 'ToDo' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: '取引先' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('知らない ?object= は取引先', () => {
    searchParams = new URLSearchParams('object=Event')
    setup()
    expect(screen.getByRole('button', { name: '取引先' })).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('列の対応', () => {
  it('見出し・先頭行の値・取り込み先を並べ、見出しから自動で判定する', async () => {
    setup()
    await choose(csvFile('Id,Name,Phone,Region__c,Foo\n0015g00000AbCdEAAV,株式会社A,03-1111-2222,関東,x\n'))
    const table = within(screen.getByTestId('crm-import-mapping'))
    expect(table.getByText('株式会社A')).toBeInTheDocument()
    expect(table.getByText('03-1111-2222')).toBeInTheDocument()
    expect(table.getByLabelText('「Id」の取り込み先')).toHaveValue('field:Id')
    expect(table.getByLabelText('「Name」の取り込み先')).toHaveValue('field:Name')
    expect(table.getByLabelText('「Phone」の取り込み先')).toHaveValue('field:Phone')
    expect(table.getByLabelText('「Region__c」の取り込み先')).toHaveValue('custom')
    expect(table.getByLabelText('「Foo」の取り込み先')).toHaveValue('skip')
  })

  it('日本語の見出しも自動で判定する', async () => {
    setup()
    await choose(csvFile('取引先名,電話\n株式会社A,03\n'))
    expect(screen.getByLabelText('「取引先名」の取り込み先')).toHaveValue('field:Name')
    expect(screen.getByLabelText('「電話」の取り込み先')).toHaveValue('field:Phone')
  })

  it('取り込み先を選び直せる', async () => {
    setup()
    await choose(csvFile('会社,TEL\nA,03\n'))
    fireEvent.change(screen.getByLabelText('「会社」の取り込み先'), { target: { value: 'field:Name' } })
    fireEvent.change(screen.getByLabelText('「TEL」の取り込み先'), { target: { value: 'field:Phone' } })
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
    expect(mockRun.mock.calls[0][0].rows).toEqual([{ name: 'A', phone: '03' }])
  })

  it('対象を変えると、同じファイルの見出しを新しい対象で判定し直す', async () => {
    setup()
    await choose(csvFile('LastName,Email\n山田,a@example.com\n'))
    expect(screen.getByLabelText('「LastName」の取り込み先')).toHaveValue('skip')
    fireEvent.click(screen.getByRole('button', { name: '責任者' }))
    expect(screen.getByLabelText('「LastName」の取り込み先')).toHaveValue('field:LastName')
  })

  it('Shift_JIS のファイルも読める（見出し「取引先名」）', async () => {
    setup()
    await choose(csvFile(new Uint8Array([0x8e, 0xe6, 0x88, 0xf8, 0x90, 0xe6, 0x96, 0xbc, 0x0d, 0x0a, 0x41, 0x0d, 0x0a])))
    expect(screen.getByLabelText('「取引先名」の取り込み先')).toHaveValue('field:Name')
    expect(screen.getByText(/Shift_JIS/)).toBeInTheDocument()
  })
})

describe('別のプロジェクトから移す', () => {
  const MOVE = '別のプロジェクトから移す'
  const FILE = 'Id,Name,ParentId,Parent.Name,OwnerId,TaskAppSfId\n0015g00000AbCdEAAV,子会社,0015g00000AbCdEAAW,親会社,0015g00000AbCdEAAX,\n'

  it('初めはオフで、Id と uuid の列も自動で対応する', async () => {
    setup()
    await choose(csvFile(FILE))
    expect(screen.getByLabelText(MOVE)).not.toBeChecked()
    expect(screen.getByLabelText('「Id」の取り込み先')).toHaveValue('field:Id')
    expect(screen.getByLabelText('「ParentId」の取り込み先')).toHaveValue('field:ParentId')
  })

  it('オンにすると Id と uuid の参照列を「取り込まない」にする。名前の列・OwnerId・TaskAppSfId は残す', async () => {
    setup()
    await choose(csvFile(FILE))
    fireEvent.click(screen.getByLabelText(MOVE))
    expect(screen.getByLabelText('「Id」の取り込み先')).toHaveValue('skip')
    expect(screen.getByLabelText('「ParentId」の取り込み先')).toHaveValue('skip')
    expect(screen.getByLabelText('「Parent.Name」の取り込み先')).toHaveValue('field:Parent.Name')
    expect(screen.getByLabelText('「OwnerId」の取り込み先')).toHaveValue('field:OwnerId')
    expect(screen.getByLabelText('「TaskAppSfId」の取り込み先')).toHaveValue('sfid')
  })

  it('説明に、同じ TaskAppSfId の行は更新すると書く（行は新規に作る、とは書かない）', async () => {
    setup()
    await choose(csvFile(FILE))
    expect(screen.queryByText(/同じ TaskAppSfId/)).toBeNull()
    fireEvent.click(screen.getByLabelText(MOVE))
    expect(screen.getByText(/同じ TaskAppSfId の行があれば、その行を更新し/)).toBeInTheDocument()
    expect(screen.queryByText(/行は新規に作ります/)).toBeNull()
  })

  it('説明に、移す取り込みは 1 回だけ・TaskAppSfId が空の行は毎回新しく作られると書く', async () => {
    setup()
    await choose(csvFile(FILE))
    fireEvent.click(screen.getByLabelText(MOVE))
    expect(screen.getByText(/TaskAppSfId が空の行（TaskApp で作った行）は、取り込むたびに新しく作られます/)).toBeInTheDocument()
    expect(screen.getByText(/移す取り込みは 1 回だけ/)).toBeInTheDocument()
    expect(screen.getByText(/移行先の行を消してから/)).toBeInTheDocument()
  })

  it('移す先に定義の無い __c 列に値がある行は、送る前に行のエラーにして予行を押せない（オフなら文字のまま送る）', async () => {
    setDefs([{ api_name: 'Rank__c', data_type: 'text' }])
    setup()
    await choose(csvFile('Name,Rank__c,Memo__c\nA社,S,メモ\n'))
    expect(screen.queryByTestId('crm-import-row-errors')).toBeNull()
    fireEvent.click(screen.getByLabelText(MOVE))
    const list = await screen.findByTestId('crm-import-row-errors')
    expect(within(list).getByText('1 行目')).toBeInTheDocument()
    expect(within(list).getByText(/「Memo__c」: この項目は移行先に定義がありません。先に設定で作ってください/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '予行' })).toBeDisabled()
    // 列を「取り込まない」にすれば送れる
    fireEvent.change(screen.getByLabelText('「Memo__c」の取り込み先'), { target: { value: 'skip' } })
    expect(screen.queryByTestId('crm-import-row-errors')).toBeNull()
    expect(screen.getByRole('button', { name: '予行' })).toBeEnabled()
  })

  it('ToDo の元の WhoId があるのに Who.Email が空の行は、相手が外れるので行のエラーにする', async () => {
    setup()
    await choose(csvFile('Subject,WhoId,Who.Type,Who.Email\n電話,3b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21,Contact,\n'))
    fireEvent.click(screen.getByRole('button', { name: 'ToDo' }))
    expect(screen.queryByTestId('crm-import-row-errors')).toBeNull()
    fireEvent.click(screen.getByLabelText(MOVE))
    const list = await screen.findByTestId('crm-import-row-errors')
    expect(within(list).getByText(/「WhoId」: 相手を引き直す列（Who.Email）が空で/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '予行' })).toBeDisabled()
  })

  it('参照が外れる行の案内は、定義の無いカスタム項目の案内と分けて出す', async () => {
    setup()
    await choose(csvFile('Name,ParentId,Parent.Name,Memo__c\nA社,0015g00000AbCdEAAW,,メモ\n'))
    fireEvent.click(screen.getByLabelText(MOVE))
    const list = await screen.findByTestId('crm-import-row-errors')
    expect(within(list).getByText(/「ParentId」: 親取引先を引き直す列（Parent.Name）が空で/)).toBeInTheDocument()
    expect(screen.getByText(/元のプロジェクトで、参照先の名前・メールを入れて/)).toBeInTheDocument()
    expect(screen.getByText(/取り込めないセルがあります/)).toBeInTheDocument()
  })

  it('取り込めない列が参照だけなら、参照の案内だけを出す', async () => {
    setup()
    await choose(csvFile('LastName,AccountId,Account.Name\n山田,0015g00000AbCdEAAW,\n'))
    fireEvent.click(screen.getByRole('button', { name: '責任者' }))
    fireEvent.click(screen.getByLabelText(MOVE))
    const list = await screen.findByTestId('crm-import-row-errors')
    expect(within(list).getByText(/「AccountId」: 取引先を引き直す列（Account.Name）が空で/)).toBeInTheDocument()
    expect(screen.getByText(/元のプロジェクトで、参照先の名前・メールを入れて/)).toBeInTheDocument()
    expect(screen.queryByText(/取り込めないセルがあります/)).toBeNull()
  })

  it('オフに戻すと自動の対応に戻る', async () => {
    setup()
    await choose(csvFile(FILE))
    fireEvent.click(screen.getByLabelText(MOVE))
    fireEvent.click(screen.getByLabelText(MOVE))
    expect(screen.getByLabelText(MOVE)).not.toBeChecked()
    expect(screen.getByLabelText('「Id」の取り込み先')).toHaveValue('field:Id')
    expect(screen.getByLabelText('「ParentId」の取り込み先')).toHaveValue('field:ParentId')
  })

  it('オンのまま対象を変えても、ファイルを選び直しても、uuid の列は外れたまま', async () => {
    setup()
    await choose(csvFile('Id,LastName,AccountId,Account.Name\n0015g00000AbCdEAAV,山田,0015g00000AbCdEAAW,株式会社A\n'))
    fireEvent.click(screen.getByLabelText(MOVE))
    fireEvent.click(screen.getByRole('button', { name: '責任者' }))
    expect(screen.getByLabelText('「LastName」の取り込み先')).toHaveValue('field:LastName')
    expect(screen.getByLabelText('「AccountId」の取り込み先')).toHaveValue('skip')
    await choose(csvFile('Id,LastName,AccountId\n0015g00000AbCdEAAV,田中,0015g00000AbCdEAAW\n', 'again.csv'))
    expect(screen.getByLabelText('「Id」の取り込み先')).toHaveValue('skip')
    expect(screen.getByLabelText('「AccountId」の取り込み先')).toHaveValue('skip')
  })

  it('オンのとき、Id と uuid を送らず、名前の列で結んで予行に出す', async () => {
    setup()
    await choose(csvFile('Id,Name,ParentId,Parent.Name\n0015g00000AbCdEAAV,子会社,0015g00000AbCdEAAW,親会社\n'))
    fireEvent.click(screen.getByLabelText(MOVE))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
    expect(mockRun.mock.calls[0][0].rows).toEqual([{ name: '子会社', parent_ref: '親会社' }])
  })

  it('TaskAppSfId の列は「外部 ID（sf_id）」と表示し、値が uuid の形でも id にせず sf_id で送る（オンでもオフでも）', async () => {
    const uuid = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21'
    setup()
    await choose(csvFile(`Id,Name,TaskAppSfId\n${uuid},A社,${uuid}\n`))
    const select = screen.getByLabelText('「TaskAppSfId」の取り込み先')
    expect(select).toHaveValue('sfid')
    expect(within(select).getByRole('option', { name: '外部 ID（sf_id）' })).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText(MOVE))
    expect(select).toHaveValue('sfid')
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
    expect(mockRun.mock.calls[0][0].rows).toEqual([{ name: 'A社', sf_id: uuid }])
  })
})

describe('照合の方法', () => {
  it('Id 列が無ければ、種類ごとの既定（取引先は名前）', async () => {
    setup()
    await choose(csvFile('Name\nA\n'))
    expect(screen.getByLabelText('照合の方法')).toHaveValue('key')
    expect(screen.getByRole('option', { name: '名前で照合' })).toBeInTheDocument()
  })

  it('Id 列があれば Id', async () => {
    setup()
    await choose(csvFile('Id,Name\n0015g00000AbCdEAAV,A\n'))
    expect(screen.getByLabelText('照合の方法')).toHaveValue('id')
  })

  it('照合に使う項目が割り当てられていなければ、照合しない', async () => {
    setup()
    await choose(csvFile('Phone\n03\n'))
    expect(screen.getByLabelText('照合の方法')).toHaveValue('none')
    expect(screen.getByRole('option', { name: '名前で照合' })).toBeDisabled()
  })

  it('責任者・リードはメール、商談は名前＋取引先、ToDo は件名＋期日＋関連先', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '責任者' }))
    await choose(csvFile('LastName,Email\n山田,a@example.com\n'))
    expect(screen.getByRole('option', { name: 'メールで照合' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '商談' }))
    expect(screen.getByRole('option', { name: '名前＋取引先で照合' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'ToDo' }))
    expect(screen.getByRole('option', { name: '件名＋期日＋関連先で照合' })).toBeInTheDocument()
  })

  it('「照合しない」を選ぶと、すべて新規として送る（Id・sf_id は送らない）', async () => {
    setup()
    await choose(csvFile('Id,Name\n0015g00000AbCdEAAV,A\n'))
    fireEvent.change(screen.getByLabelText('照合の方法'), { target: { value: 'none' } })
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
    expect(mockRun.mock.calls[0][0]).toEqual({ sobject: 'Account', rows: [{ name: 'A' }], match: null, commit: false })
  })

  it('Id で照合するときは、Id（sf_id）を付けて p_match は null', async () => {
    setup()
    await choose(csvFile('Id,Name\n0015g00000AbCdEAAV,A\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
    expect(mockRun.mock.calls[0][0]).toEqual({
      sobject: 'Account',
      rows: [{ sf_id: '0015g00000AbCdEAAV', name: 'A' }],
      match: null,
      commit: false,
    })
  })

  it('名前などで照合するときは、Id・sf_id を送らない（送ると名前では照合されない）', async () => {
    setup()
    await choose(csvFile('Id,Name\n0015g00000AbCdEAAV,A\n'))
    fireEvent.change(screen.getByLabelText('照合の方法'), { target: { value: 'key' } })
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
    expect(mockRun.mock.calls[0][0]).toEqual({ sobject: 'Account', rows: [{ name: 'A' }], match: 'name', commit: false })
  })
})

describe('予行と結果', () => {
  it('新規と上書きの件数を出す。上書きが 1 件以上なら強調する', async () => {
    mockRun.mockResolvedValue({ inserted: 3, updated: 2, errors: [], committed: false })
    setup()
    await choose(csvFile('Name\nA\nB\nC\nD\nE\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    expect(await screen.findByTestId('crm-import-inserted')).toHaveTextContent('新規 3 件')
    expect(screen.getByTestId('crm-import-updated')).toHaveTextContent('上書き 2 件')
    expect(screen.getByTestId('crm-import-updated').className).toMatch(/font-semibold/)
    expect(screen.getByRole('button', { name: '取り込む' })).toBeEnabled()
  })

  it('上書きが 0 件なら強調しない', async () => {
    setup()
    await choose(csvFile('Name\nA\nB\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    expect(await screen.findByTestId('crm-import-updated')).toHaveTextContent('上書き 0 件')
    expect(screen.getByTestId('crm-import-updated').className).not.toMatch(/font-semibold/)
  })

  it('取り込めない行は、行番号と日本語の理由を出し、「取り込む」は出さない', async () => {
    mockRun.mockResolvedValue({
      inserted: 1,
      updated: 0,
      errors: [
        { row: 2, code: '22007', message: 'invalid input syntax for type date: "来月"' },
        { row: 3, code: 'P0002', message: 'ref_not_found:account_ref' },
      ],
      committed: false,
    })
    setup()
    await choose(csvFile('Name\nA\nB\nC\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    expect(await screen.findByTestId('crm-import-failed')).toHaveTextContent('取り込めない 2 件')
    const list = within(screen.getByTestId('crm-import-errors'))
    expect(list.getByText('2 行目')).toBeInTheDocument()
    expect(list.getByText('値の形が違います')).toBeInTheDocument()
    expect(list.getByText('3 行目')).toBeInTheDocument()
    expect(list.getByText('取引先が見つかりません')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
  })

  it('空の行は送らず、行番号は元のファイルのまま出す', async () => {
    mockRun.mockResolvedValue({ inserted: 0, updated: 0, errors: [{ row: 2, code: '23502', message: 'x' }], committed: false })
    setup()
    // データ行: 1 行目 A・2 行目 空・3 行目 B。送るのは A と B（送った 2 番目 = 元の 3 行目）
    await choose(csvFile('Name\nA\n\nB\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await screen.findByTestId('crm-import-errors')
    expect(mockRun.mock.calls[0][0].rows).toEqual([{ name: 'A' }, { name: 'B' }])
    expect(within(screen.getByTestId('crm-import-errors')).getByText('3 行目')).toBeInTheDocument()
  })

  it('対応表や照合を変えたら、前の結果を消す（古い予行のまま取り込ませない）', async () => {
    setup()
    await choose(csvFile('Name,Phone\nA,03\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await screen.findByTestId('crm-import-result')
    fireEvent.change(screen.getByLabelText('「Phone」の取り込み先'), { target: { value: 'skip' } })
    expect(screen.queryByTestId('crm-import-result')).toBeNull()
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
  })

  it('呼び出しが失敗したら、その文を出す', async () => {
    mockRun.mockRejectedValue(new Error('取り込みの権限がありません（編集のチェックが要ります）'))
    setup()
    await choose(csvFile('Name\nA\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('取り込みの権限がありません')
  })
})

describe('応答を待っている間に入力を変えたとき', () => {
  const MOVE = '別のプロジェクトから移す'
  /** 予行の応答を、テストの側で返すまで止める */
  function holdPreview() {
    let release: (v: unknown) => void = () => {}
    mockRun.mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
    return (v: unknown) => release(v)
  }

  it('列の対応を変えたら、その予行の応答は捨てる（結果も「取り込む」も出さない）', async () => {
    setup()
    await choose(csvFile('Name,Phone\nA,03\n'))
    const release = holdPreview()
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByLabelText('「Phone」の取り込み先'), { target: { value: 'skip' } })
    release(okPreview)
    await waitFor(() => expect(screen.queryByText('確認しています')).toBeNull())
    expect(screen.queryByTestId('crm-import-result')).toBeNull()
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
  })

  it('移すモードを切り替えて行のエラーが出たら、その前に送った予行の応答は捨てる', async () => {
    setup()
    await choose(csvFile('Subject,WhoId,Who.Type,Who.Email\n電話,3b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b21,Contact,\n'))
    fireEvent.click(screen.getByRole('button', { name: 'ToDo' }))
    const release = holdPreview()
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByLabelText(MOVE))
    expect(await screen.findByTestId('crm-import-row-errors')).toBeInTheDocument()
    release(okPreview)
    await waitFor(() => expect(screen.queryByText('確認しています')).toBeNull())
    expect(screen.queryByTestId('crm-import-result')).toBeNull()
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
    expect(mockRun).toHaveBeenCalledTimes(1)
  })

  it('ファイルを選び直したら、前のファイルの予行の応答は捨てる', async () => {
    setup()
    await choose(csvFile('Name\nA\n'))
    const release = holdPreview()
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1))
    await choose(csvFile('Name\nB\n', 'other.csv'))
    release(okPreview)
    await waitFor(() => expect(screen.queryByText('確認しています')).toBeNull())
    expect(screen.queryByTestId('crm-import-result')).toBeNull()
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
  })

  it('入力を変えていなければ、遅れて届いた予行の応答も出す', async () => {
    setup()
    await choose(csvFile('Name\nA\n'))
    const release = holdPreview()
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1))
    release(okPreview)
    expect(await screen.findByRole('button', { name: '取り込む' })).toBeInTheDocument()
  })

  it('確定を送ったあとに入力を変えても、実際に取り込まれた応答は「取り込みました」にする', async () => {
    setup()
    await choose(csvFile('Name,Phone\nA,03\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    const commit = await screen.findByRole('button', { name: '取り込む' })
    const release = holdPreview()
    fireEvent.click(commit)
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(2))
    fireEvent.change(screen.getByLabelText('「Phone」の取り込み先'), { target: { value: 'skip' } })
    release({ inserted: 1, updated: 0, errors: [], committed: true })
    expect(await screen.findByTestId('crm-import-done')).toBeInTheDocument()
  })
})

describe('ファイルの読み込み中', () => {
  /** 次に選ぶファイルの読み込みを、テストの側で終わらせるまで止める */
  function holdNextRead() {
    const original = FileReader.prototype.readAsArrayBuffer
    let finish: () => void = () => {}
    const spy = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function (this: FileReader, blob: Blob) {
      finish = () => original.call(this, blob)
    })
    return {
      finish: () => finish(),
      restore: () => spy.mockRestore(),
    }
  }

  it('読み込み中は予行を押せない。終わったら押せる（前のファイルの「取り込む」は出ない）', async () => {
    setup()
    await choose(csvFile('Name\nA\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    expect(await screen.findByRole('button', { name: '取り込む' })).toBeInTheDocument()
    const hold = holdNextRead()
    fireEvent.change(screen.getByLabelText('CSV ファイルを選ぶ'), { target: { files: [csvFile('Name\nB\n', 'b.csv')] } })
    expect(screen.getByRole('button', { name: '予行' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
    hold.finish()
    await waitFor(() => expect(screen.getByRole('button', { name: '予行' })).toBeEnabled())
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
    hold.restore()
  })

  it('B を選ぶ → 前のファイル（A）の応答が先に届く → B の読み込み完了、の順でも、A の結果で B を確定できない', async () => {
    setup()
    await choose(csvFile('Name\nA\n'))
    let releaseA: (v: unknown) => void = () => {}
    mockRun.mockReturnValueOnce(new Promise((resolve) => (releaseA = resolve)))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1))
    const hold = holdNextRead()
    fireEvent.change(screen.getByLabelText('CSV ファイルを選ぶ'), { target: { files: [csvFile('Name\nB\n', 'b.csv')] } })
    releaseA(okPreview)
    await waitFor(() => expect(screen.queryByText('確認しています')).toBeNull())
    hold.finish()
    await waitFor(() => expect(screen.getByRole('button', { name: '予行' })).toBeEnabled())
    expect(screen.queryByTestId('crm-import-result')).toBeNull()
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
    expect(mockRun).toHaveBeenCalledTimes(1)
    hold.restore()
  })

  it('読み込み中は、対象と「別のプロジェクトから移す」を切り替えられない。読み込みが終わったときの設定で列を割り当てる', async () => {
    setup()
    await choose(csvFile('Id,Name\n0015g00000AbCdEAAV,A社\n'))
    fireEvent.click(screen.getByLabelText('別のプロジェクトから移す'))
    expect(screen.getByLabelText('「Id」の取り込み先')).toHaveValue('skip')
    const hold = holdNextRead()
    fireEvent.change(screen.getByLabelText('CSV ファイルを選ぶ'), { target: { files: [csvFile('Id,Name\n0015g00000AbCdEAAW,B社\n', 'b.csv')] } })
    expect(screen.getByLabelText('別のプロジェクトから移す')).toBeDisabled()
    expect(screen.getByRole('button', { name: '責任者' })).toBeDisabled()
    hold.finish()
    await waitFor(() => expect(screen.getByLabelText('別のプロジェクトから移す')).toBeEnabled())
    expect(screen.getByLabelText('「Id」の取り込み先')).toHaveValue('skip')
    expect(screen.getByRole('button', { name: '責任者' })).toBeEnabled()
    // オフに戻せば、Id は自動の対応に戻る（外れたままにならない）
    fireEvent.click(screen.getByLabelText('別のプロジェクトから移す'))
    expect(screen.getByLabelText('「Id」の取り込み先')).toHaveValue('field:Id')
    hold.restore()
  })

  it('予行のあとに、行の組み立てが変わったら（定義が読み込み直された）、確定は止めて予行からやり直させる', async () => {
    const view = setup()
    await choose(csvFile('Name\nA\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    const commit = await screen.findByRole('button', { name: '取り込む' })
    expect(commit).toBeEnabled()
    setDefs([])
    view.rerender(<ImportClient orgId={ORG} spaceId={SPACE} />)
    expect(screen.getByRole('button', { name: '取り込む' })).toBeDisabled()
    expect(screen.getByText(/予行のあとで、ファイルや設定が変わりました/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取り込む' }))
    expect(mockRun).toHaveBeenCalledTimes(1)
  })
})

describe('確定が取り込めなかったとき', () => {
  async function previewThenHoldCommit(changeSettings = true) {
    setup()
    await choose(csvFile('Name,Phone\nA,03\n', 'customers.csv'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    const commit = await screen.findByRole('button', { name: '取り込む' })
    let settle: (v: unknown) => void = () => {}
    let fail: (e: unknown) => void = () => {}
    mockRun.mockReturnValueOnce(new Promise((resolve, reject) => ((settle = resolve), (fail = reject))))
    fireEvent.click(commit)
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(2))
    // 待っている間に設定を変える
    if (changeSettings) fireEvent.change(screen.getByLabelText('「Phone」の取り込み先'), { target: { value: 'skip' } })
    return { settle, fail }
  }

  it('行のエラーで巻き戻ったら、設定を変えていても消さず、ファイル名と「何も保存されていません」を出す', async () => {
    const { settle } = await previewThenHoldCommit()
    settle({ inserted: 0, updated: 0, errors: [{ row: 1, code: '23505', message: 'x' }], committed: false })
    const box = await screen.findByTestId('crm-import-commit-failure')
    expect(box).toHaveTextContent('customers.csv')
    expect(box).toHaveTextContent('何も保存されていません')
    expect(within(box).getByTestId('crm-import-failed')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-import-done')).toBeNull()
  })

  it('通信エラーで終わったら、ファイル名と「保存されたか分からない・一覧で確かめる」を出す', async () => {
    const { fail } = await previewThenHoldCommit()
    fail(new Error('Failed to fetch'))
    const box = await screen.findByTestId('crm-import-commit-failure')
    expect(box).toHaveTextContent('customers.csv')
    expect(box).toHaveTextContent('保存されたかどうか分かりません')
    expect(box).toHaveTextContent('一覧')
    expect(box).not.toHaveTextContent('何も保存されていません')
    expect(box).toHaveTextContent('Failed to fetch')
  })

  it('通信エラーのあとは、予行の結果を捨てて「取り込む」を出さない。もう一度は予行から', async () => {
    const { fail } = await previewThenHoldCommit(false)
    fail(new Error('Failed to fetch'))
    await screen.findByTestId('crm-import-commit-failure')
    expect(screen.queryByRole('button', { name: '取り込む' })).toBeNull()
    expect(screen.queryByTestId('crm-import-result')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    expect(await screen.findByRole('button', { name: '取り込む' })).toBeInTheDocument()
  })
})

describe('取り込む', () => {
  it('同じ行を p_commit=true で送り、終わったら一覧へ戻るリンクを出す', async () => {
    setup()
    await choose(csvFile('Name\nA\nB\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    const commit = await screen.findByRole('button', { name: '取り込む' })
    mockRun.mockResolvedValueOnce({ inserted: 2, updated: 0, errors: [], committed: true })
    fireEvent.click(commit)
    await waitFor(() => expect(mockRun).toHaveBeenCalledTimes(2))
    expect(mockRun.mock.calls[1][0]).toEqual({ sobject: 'Account', rows: [{ name: 'A' }, { name: 'B' }], match: 'name', commit: true })
    const done = await screen.findByTestId('crm-import-done')
    expect(done).toHaveTextContent('取り込みました')
    expect(screen.getByRole('link', { name: '取引先の一覧へ戻る' })).toHaveAttribute('href', `/${ORG}/project/${SPACE}/crm/accounts`)
  })

  it.each([
    ['Contact', '責任者', 'contacts', 'LastName\n山田\n'],
    ['Opportunity', '商談', 'opportunities', 'Name\n案件\n'],
    ['Lead', 'リード', 'leads', 'LastName\n山田\n'],
    ['Task', 'ToDo', 'todos', 'Subject\n電話\n'],
  ])('%s の取り込み後は、%s の一覧（%s）へ戻れる', async (_sobject, label, tab, csv) => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: label }))
    await choose(csvFile(csv))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    const commit = await screen.findByRole('button', { name: '取り込む' })
    mockRun.mockResolvedValueOnce({ inserted: 1, updated: 0, errors: [], committed: true })
    fireEvent.click(commit)
    const link = await screen.findByRole('link', { name: `${label}の一覧へ戻る` })
    expect(link).toHaveAttribute('href', `/${ORG}/project/${SPACE}/crm/${tab}`)
  })

  it('確定のときに失敗が出て取り込めなかったら、失敗の行を出して、完了にはしない', async () => {
    setup()
    await choose(csvFile('Name\nA\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    const button = await screen.findByRole('button', { name: '取り込む' })
    mockRun.mockResolvedValueOnce({ inserted: 0, updated: 0, errors: [{ row: 1, code: '23505', message: 'x' }], committed: false })
    fireEvent.click(button)
    expect(await screen.findByTestId('crm-import-failed')).toBeInTheDocument()
    expect(screen.queryByTestId('crm-import-done')).toBeNull()
  })
})

describe('件数の上限', () => {
  it('2,000 行を超えたら、止めて予行も出せない（分けて送ると「1 行でも失敗したら何も入らない」を守れない）', async () => {
    setup()
    const lines = ['Name', ...Array.from({ length: 2001 }, (_, i) => `会社${i}`)]
    await choose(csvFile(lines.join('\n')))
    expect(screen.getByTestId('crm-import-too-many')).toHaveTextContent(/2,001 行あります。1 回に取り込めるのは 2,000 行まで/)
    expect(screen.getByRole('button', { name: '予行' })).toBeDisabled()
  })

  it('とても大きいファイルは途中で読むのをやめ、超えている旨だけ出す（途中までで取り込ませない）', async () => {
    setup()
    const lines = ['Name', ...Array.from({ length: 5000 }, (_, i) => `会社${i}`)]
    await choose(csvFile(lines.join('\n')))
    expect(screen.getByTestId('crm-import-too-many')).toHaveTextContent(/4,000 行を超えています。1 回に取り込めるのは 2,000 行まで/)
    expect(screen.getByRole('button', { name: '予行' })).toBeDisabled()
  })

  it('ちょうど 2,000 行なら進める', async () => {
    setup()
    const lines = ['Name', ...Array.from({ length: 2000 }, (_, i) => `会社${i}`)]
    await choose(csvFile(lines.join('\n')))
    expect(screen.getByRole('button', { name: '予行' })).toBeEnabled()
  })
})

describe('ファイルの問題', () => {
  it('データの行が無いファイルは、その旨を出して予行を出せない', async () => {
    setup()
    fireEvent.change(screen.getByLabelText('CSV ファイルを選ぶ'), { target: { files: [csvFile('Name\n')] } })
    expect(await screen.findByText('データの行がありません')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '予行' })).toBeNull()
  })
})

describe('定義のあるカスタム項目', () => {
  it('数の定義の列の "42" は 42（数）で送る。見出しは大文字小文字が違ってもよい', async () => {
    setDefs([{ api_name: 'Num__c', data_type: 'number' }])
    setup()
    await choose(csvFile('Name,num__C\nA,42\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
    expect(mockRun.mock.calls[0][0].rows).toEqual([{ name: 'A', custom_fields: { Num__c: 42 } }])
  })

  it('定義の型に変えられないセルは、送る前に行番号つきで出し、予行を押せない', async () => {
    setDefs([{ api_name: 'Num__c', data_type: 'number' }])
    setup()
    await choose(csvFile('Name,Num__c\nA,1\nB,abc\nC,3\n'))
    const list = await screen.findByTestId('crm-import-row-errors')
    expect(within(list).getByText('2 行目')).toBeInTheDocument()
    expect(within(list).getByText(/Num__c/)).toBeInTheDocument()
    expect(within(list).getByText(/数で渡してください/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '予行' })).toBeDisabled()
    expect(mockRun).not.toHaveBeenCalled()
  })

  it('直せば（列を「取り込まない」にすれば）予行を押せる', async () => {
    setDefs([{ api_name: 'Num__c', data_type: 'number' }])
    setup()
    await choose(csvFile('Name,Num__c\nA,abc\n'))
    await screen.findByTestId('crm-import-row-errors')
    fireEvent.change(screen.getByLabelText('「Num__c」の取り込み先'), { target: { value: 'skip' } })
    expect(screen.queryByTestId('crm-import-row-errors')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
  })

  it('定義の無い列は文字のまま送る', async () => {
    setDefs([{ api_name: 'Num__c', data_type: 'number' }])
    setup()
    await choose(csvFile('Name,Other__c\nA,42\n'))
    fireEvent.click(screen.getByRole('button', { name: '予行' }))
    await waitFor(() => expect(mockRun).toHaveBeenCalled())
    expect(mockRun.mock.calls[0][0].rows).toEqual([{ name: 'A', custom_fields: { Other__c: '42' } }])
  })

  it('定義を読み込んでいる間は、予行を押せない（型に合わせられないので）', async () => {
    setDefs([], { isPending: true })
    setup()
    await choose(csvFile('Name,Num__c\nA,42\n'))
    expect(screen.getByRole('button', { name: '予行' })).toBeDisabled()
  })

  it('定義を読めなかったときは、理由を出して予行を押せない', async () => {
    setDefs([], { isLoadingError: true })
    setup()
    await choose(csvFile('Name,Num__c\nA,42\n'))
    expect(screen.getByRole('alert', { name: '' })).toBeDefined()
    expect(screen.getByText(/カスタム項目の定義を読めませんでした/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '予行' })).toBeDisabled()
  })
})
