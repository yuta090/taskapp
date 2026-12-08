import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { AccountProjectsSection, type AccountProjectsSectionData } from '@/components/crm/AccountProjectsSection'

/**
 * 取引先・商談の Inspector の「プロジェクト」の節。
 * 取引先の Inspector: 結ぶ・外す。商談の Inspector: 一覧と「プロジェクトを作る」。
 * 見るだけの人には操作を出さない。保存ボタンは無い。
 */

const items = [
  { id: 'l1', name: '開発 A', href: '/o1/project/p1' },
  { id: 'l2', name: '（見られないプロジェクト）', href: null },
]

function setup(over: Partial<AccountProjectsSectionData> = {}, canEdit = true) {
  const handlers = {
    onLink: vi.fn(async () => {}),
    onUnlink: vi.fn(async () => {}),
  }
  const data: AccountProjectsSectionData = {
    items,
    candidates: [
      { id: 'p2', name: '保守 B' },
      { id: 'p3', name: '運用 C' },
    ],
    ...handlers,
    ...over,
  }
  render(<AccountProjectsSection {...data} canEdit={canEdit} />)
  return handlers
}

describe('AccountProjectsSection — 表示', () => {
  it('見出しに件数を出し、結んだプロジェクトを並べる。見られないものは名前だけでリンクにしない', () => {
    setup()
    expect(screen.getByRole('heading', { name: 'プロジェクト (2)' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '開発 A' })).toHaveAttribute('href', '/o1/project/p1')
    expect(screen.getByText('（見られないプロジェクト）')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '（見られないプロジェクト）' })).toBeNull()
  })

  it('0 件のときは案内を出す', () => {
    setup({ items: [] })
    expect(screen.getByText('結んだプロジェクトはまだありません')).toBeInTheDocument()
  })

  it('読み込み中は件数を出さず「読み込み中」と出す', () => {
    setup({ isPending: true })
    expect(screen.getByRole('heading', { name: 'プロジェクト' })).toBeInTheDocument()
    expect(screen.getByText('読み込み中…')).toBeInTheDocument()
  })
})

describe('AccountProjectsSection — 見るだけの人', () => {
  it('結ぶ・外す・作るの操作を出さない（一覧とリンクだけ）', () => {
    setup({ create: { accountId: 'acc-1', initialName: 'X', disabledReason: null, onCreate: vi.fn(async () => null) } }, false)
    expect(screen.getByRole('link', { name: '開発 A' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
  })
})

describe('AccountProjectsSection — 結ぶ・外す（取引先の Inspector）', () => {
  it('「＋」を押すと候補が出て、選ぶとすぐ結ぶ（保存ボタンは無い）', () => {
    const h = setup()
    expect(screen.queryByRole('combobox', { name: '結ぶプロジェクト' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結ぶ' }))
    const select = screen.getByRole('combobox', { name: '結ぶプロジェクト' })
    expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent)).toEqual(['選んでください', '保守 B', '運用 C'])
    fireEvent.change(select, { target: { value: 'p3' } })
    expect(h.onLink).toHaveBeenCalledWith('p3')
    expect(screen.queryByRole('combobox', { name: '結ぶプロジェクト' })).toBeNull()
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('候補が無いときは、選べない理由を出す', () => {
    setup({ candidates: [] })
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結ぶ' }))
    expect(screen.getByText('結べるプロジェクトがありません')).toBeInTheDocument()
    expect(screen.queryByRole('combobox')).toBeNull()
  })

  it('外すボタンはプロジェクトごと。押すとその結びつきの id で外す', () => {
    const h = setup()
    fireEvent.click(screen.getByRole('button', { name: '開発 Aを外す' }))
    expect(h.onUnlink).toHaveBeenCalledWith('l1')
  })

  it('DB に入るのを待っている行（pending）は、外すボタンを押せない', () => {
    const h = setup({ items: [{ ...items[0], pending: true }, items[1]] })
    const pendingButton = screen.getByRole('button', { name: '開発 Aを外す' })
    expect(pendingButton).toBeDisabled()
    fireEvent.click(pendingButton)
    expect(h.onUnlink).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '（見られないプロジェクト）を外す' })).toBeEnabled()
  })

  it('onLink / onUnlink を渡さない節（商談の Inspector）には「＋」も外すも出ない', () => {
    setup({ onLink: undefined, onUnlink: undefined })
    expect(screen.queryByRole('button', { name: 'プロジェクトを結ぶ' })).toBeNull()
    expect(screen.queryByRole('button', { name: /を外す/ })).toBeNull()
  })
})

describe('AccountProjectsSection — プロジェクトを作る（商談の Inspector）', () => {
  type CreateResult = Awaited<ReturnType<NonNullable<AccountProjectsSectionData['create']>['onCreate']>>
  function setupCreate(
    onCreate: (name: string, resume?: { id: string; name: string }) => Promise<CreateResult>,
    disabledReason: string | null = null
  ) {
    setup({ onLink: undefined, onUnlink: undefined, create: { accountId: 'acc-1', initialName: '新規導入の商談', disabledReason, onCreate } })
  }

  it('押すと名前の入力が出る。初期値は商談の名前', () => {
    setupCreate(vi.fn(async () => null))
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toHaveValue('新規導入の商談')
  })

  it('名前を直して「作る」を押すと、その名前で作る。成功したら入力を閉じる', async () => {
    const onCreate = vi.fn(async () => null)
    setupCreate(onCreate)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'プロジェクト名' }), { target: { value: '  導入 A  ' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(onCreate).toHaveBeenCalledWith('導入 A')
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull())
  })

  it('名前が空のときは作れない', () => {
    const onCreate = vi.fn(async () => null)
    setupCreate(onCreate)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'プロジェクト名' }), { target: { value: '   ' } })
    expect(screen.getByRole('button', { name: '作る' })).toBeDisabled()
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('失敗したら返ってきた文をそのまま出し、入力は閉じない（結べなかったときの文もここに出る）', async () => {
    const message = 'プロジェクト「導入」は作りました。結べませんでした。取引先のプロジェクトの節から結び直してください'
    setupCreate(vi.fn(async () => message))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toBeInTheDocument()
  })

  it('作っている最中は押せない（二重に作らない）', async () => {
    let finish: (v: string | null) => void = () => {}
    const onCreate = vi.fn(() => new Promise<string | null>((r) => { finish = r }))
    setupCreate(onCreate)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    const button = screen.getByRole('button', { name: '作る' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(onCreate).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '作っています…' })).toBeDisabled()
    await act(async () => { finish(null) })
  })

  it('作れたが結べなかったときは、名前を変えられなくして「結び直す」を出す。押すと作らず、作ったプロジェクトへ結ぶだけにする', async () => {
    const created = { id: 'p9', name: '導入 A' }
    const onCreate = vi
      .fn<(name: string, resume?: { id: string; name: string }) => Promise<CreateResult>>()
      .mockResolvedValueOnce({ message: '結べませんでした', created })
      .mockResolvedValueOnce(null)
    setupCreate(onCreate)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'プロジェクト名' }), { target: { value: '導入 A' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })

    expect(await screen.findByRole('alert')).toHaveTextContent('結べませんでした')
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: '作る' })).toBeNull()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '結び直す' })) })
    expect(onCreate).toHaveBeenLastCalledWith('導入 A', created)
    expect(onCreate).toHaveBeenCalledTimes(2)
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull())
  })

  it('結び直しも失敗したら、「結び直す」のまま文を出す。やめて開き直すと、新しく作る形に戻る', async () => {
    const created = { id: 'p9', name: '導入 A' }
    const onCreate = vi.fn(async (_name: string, resume?: { id: string; name: string }): Promise<CreateResult> =>
      resume ? 'まだ結べません' : { message: '結べませんでした', created }
    )
    setupCreate(onCreate)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: '結び直す' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent('まだ結べません')
    expect(screen.getByRole('button', { name: '結び直す' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '作る' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
  })

  it('取引先が空のときは押せず、理由を出す', () => {
    setupCreate(vi.fn(async () => null), '取引先を決めると、プロジェクトを作れます')
    expect(screen.getByRole('button', { name: 'プロジェクトを作る' })).toBeDisabled()
    expect(screen.getByText('取引先を決めると、プロジェクトを作れます')).toBeInTheDocument()
  })
})

describe('AccountProjectsSection — 候補を確認している間は作れない', () => {
  type CreateResult = Awaited<ReturnType<NonNullable<AccountProjectsSectionData['create']>['onCreate']>>
  type OnCreate = (name: string, resume?: { id: string; name: string }) => Promise<CreateResult>
  const REASON = 'プロジェクトの候補を確認しています。確認できると、もう一度作れます'

  function section(disabledReason: string | null, onCreate: OnCreate) {
    return <AccountProjectsSection items={[]} canEdit create={{ accountId: 'acc-1', initialName: '新規導入の商談', disabledReason, onCreate }} />
  }

  it('理由があるあいだ「プロジェクトを作る」は押せず、理由を出す。解けたら押せる', () => {
    const onCreate = vi.fn(async () => null)
    const view = render(section(REASON, onCreate))
    expect(screen.getByRole('button', { name: 'プロジェクトを作る' })).toBeDisabled()
    expect(screen.getByText(REASON)).toBeInTheDocument()
    view.rerender(section(null, onCreate))
    expect(screen.getByRole('button', { name: 'プロジェクトを作る' })).toBeEnabled()
  })

  it('作る形が開いているときに理由が付いたら、「作る」は押せず、Enter でも送らない。解けたら送れる', async () => {
    const onCreate = vi.fn(async () => null)
    const view = render(section(null, onCreate))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    view.rerender(section(REASON, onCreate))
    expect(screen.getByRole('button', { name: '作る' })).toBeDisabled()
    expect(screen.getByText(REASON)).toBeInTheDocument()
    await act(async () => { fireEvent.submit(screen.getByRole('textbox', { name: 'プロジェクト名' }).closest('form')!) })
    expect(onCreate).not.toHaveBeenCalled()

    view.rerender(section(null, onCreate))
    expect(screen.getByRole('button', { name: '作る' })).toBeEnabled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(onCreate).toHaveBeenCalledTimes(1)
  })

  it('作ったプロジェクトへ結び直す操作は、理由があっても止めない', async () => {
    const created = { id: 'p9', name: '導入 A' }
    const onCreate = vi.fn<OnCreate>(async (_n, resume) => (resume ? null : { message: '結べませんでした', created }))
    const view = render(section(null, onCreate))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(await screen.findByRole('button', { name: '結び直す' })).toBeInTheDocument()
    view.rerender(section(REASON, onCreate))
    expect(screen.getByRole('button', { name: '結び直す' })).toBeEnabled()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '結び直す' })) })
    expect(onCreate).toHaveBeenLastCalledWith('導入 A', created)
  })
})

describe('AccountProjectsSection — 取引先が変わったときの「プロジェクトを作る」', () => {
  type CreateResult = Awaited<ReturnType<NonNullable<AccountProjectsSectionData['create']>['onCreate']>>
  type OnCreate = (name: string, resume?: { id: string; name: string }) => Promise<CreateResult>

  function section(accountId: string | null, onCreate: OnCreate) {
    return (
      <AccountProjectsSection
        items={[]}
        canEdit
        create={{
          accountId,
          initialName: '新規導入の商談',
          disabledReason: accountId == null ? '取引先を決めると、プロジェクトを作れます' : null,
          onCreate,
        }}
      />
    )
  }

  const created = { id: 'p9', name: '導入 A' }
  const failedLink: OnCreate = async (_name, resume) => (resume ? null : { message: '結べませんでした', created })

  async function reachRetry(onCreate: OnCreate) {
    const view = render(section('acc-A', onCreate))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(await screen.findByRole('button', { name: '結び直す' })).toBeInTheDocument()
    return view
  }

  it('取引先 A で作れたが結べなかったあと、取引先が B に変わったら、フォームも「結び直す」も捨てる（A 向けのプロジェクトを B に結ばない）', async () => {
    const onCreate = vi.fn(failedLink)
    const view = await reachRetry(onCreate)
    onCreate.mockClear()

    view.rerender(section('acc-B', onCreate))
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()

    // 開き直すと、B 向けの新しい形（名前は初期値・「作る」）。結び直しは呼ばれない
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toHaveValue('新規導入の商談')
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '作る' })).toBeInTheDocument()
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('A に戻っても、前の A の「結び直す」は戻らない（フォームごと捨てている）', async () => {
    const onCreate = vi.fn(failedLink)
    const view = await reachRetry(onCreate)
    view.rerender(section('acc-B', onCreate))
    view.rerender(section('acc-A', onCreate))
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
  })

  it('取引先が空になったら、開いているフォームを閉じ、作れない（送信しない）', async () => {
    const onCreate = vi.fn<OnCreate>(async () => null)
    const view = render(section('acc-A', onCreate))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toBeInTheDocument()

    view.rerender(section(null, onCreate))
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
    expect(screen.queryByRole('button', { name: '作る' })).toBeNull()
    expect(screen.getByRole('button', { name: 'プロジェクトを作る' })).toBeDisabled()
    expect(onCreate).not.toHaveBeenCalled()
  })

  it('通信の返事を待つ間に取引先が変わったら、その返事（結べなかった文・結び直し）を今のフォームへ入れない', async () => {
    let finish: (v: CreateResult) => void = () => {}
    const onCreate = vi.fn<OnCreate>(() => new Promise<CreateResult>((r) => { finish = r }))
    const view = render(section('acc-A', onCreate))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    fireEvent.click(screen.getByRole('button', { name: '作る' }))
    view.rerender(section('acc-B', onCreate))
    await act(async () => { finish({ message: '結べませんでした', created }) })

    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('AccountProjectsSection — 結んだプロジェクトの取得に失敗したとき', () => {
  it('「結んだプロジェクトはまだありません」ではなく、取得失敗の文言と「もう一度読み込む」を出す。押すと onReload を呼ぶ', () => {
    const onReload = vi.fn()
    setup({ items: [], isLoadingError: true, onReload })
    expect(screen.queryByText('結んだプロジェクトはまだありません')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('結んだプロジェクトを読み込めませんでした')
    expect(screen.getByRole('heading', { name: 'プロジェクト' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'もう一度読み込む' }))
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('手元の行（応答待ちの楽観行を含む）があるときは、取得失敗の文言と「もう一度読み込む」に、その行の一覧を併記する。応答待ちの行は外せない', () => {
    const onReload = vi.fn()
    const { onUnlink } = setup({
      items: [
        { id: 'l1', name: '開発 A', href: '/o1/project/p1' },
        { id: 'tmp', name: '保守 B', href: null, pending: true },
      ],
      isLoadingError: true,
      onReload,
    })
    expect(screen.getByRole('alert')).toHaveTextContent('結んだプロジェクトを読み込めませんでした')
    expect(screen.getByRole('heading', { name: 'プロジェクト' })).toBeInTheDocument()
    expect(screen.getByTestId('crm-account-project-row-l1')).toBeInTheDocument()
    expect(screen.getByTestId('crm-account-project-row-tmp')).toHaveTextContent('保守 B')
    expect(screen.queryByText('結んだプロジェクトはまだありません')).toBeNull()
    expect(screen.getByRole('button', { name: '保守 Bを外す' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '開発 Aを外す' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'もう一度読み込む' }))
    expect(onReload).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '開発 Aを外す' }))
    expect(onUnlink).toHaveBeenCalledWith('l1')
  })

  it('行が無いときは、取得失敗の文言だけを出す（一覧は出さない）', () => {
    setup({ items: [], isLoadingError: true, onReload: vi.fn() })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('list')).toBeNull()
  })

  it('失敗していなければ、「もう一度読み込む」は出さない', () => {
    setup({ items: [], onReload: vi.fn() })
    expect(screen.getByText('結んだプロジェクトはまだありません')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'もう一度読み込む' })).toBeNull()
  })
})

describe('AccountProjectsSection — 候補の確認に失敗したとき', () => {
  type OnCreate = NonNullable<AccountProjectsSectionData['create']>['onCreate']

  it('onRecheck があるときは「もう一度確認する」を出し、押すと onRecheck を呼ぶ', () => {
    const onRecheck = vi.fn()
    render(
      <AccountProjectsSection
        items={[]}
        canEdit
        create={{ accountId: 'acc-1', initialName: '商談', disabledReason: '候補を確認できませんでした', onRecheck, onCreate: vi.fn<OnCreate>(async () => null) }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'もう一度確認する' }))
    expect(onRecheck).toHaveBeenCalledTimes(1)
  })

  it('onRecheck が無いときは出さない', () => {
    render(
      <AccountProjectsSection
        items={[]}
        canEdit
        create={{ accountId: 'acc-1', initialName: '商談', disabledReason: '候補を確認しています', onCreate: vi.fn<OnCreate>(async () => null) }}
      />
    )
    expect(screen.queryByRole('button', { name: 'もう一度確認する' })).toBeNull()
  })
})

describe('AccountProjectsSection — 作成済みで結べなかったプロジェクトの復元（画面を開き直したあと）', () => {
  type CreateResult = Awaited<ReturnType<NonNullable<AccountProjectsSectionData['create']>['onCreate']>>
  type OnCreate = (name: string, resume?: { id: string; name: string }) => Promise<CreateResult>

  it('relink があるときは「プロジェクトを作る」を出さず、結び直す操作だけ出す。押すと作らず、作成済みのプロジェクトへ結ぶ', async () => {
    const onCreate = vi.fn<OnCreate>(async () => null)
    render(
      <AccountProjectsSection
        items={[]}
        canEdit
        create={{ accountId: 'acc-1', initialName: '商談', disabledReason: 'プロジェクトの候補を確認しています', relink: { id: 'p9', name: '導入 A' }, onCreate }}
      />
    )
    expect(screen.queryByRole('button', { name: 'プロジェクトを作る' })).toBeNull()
    expect(screen.getByText(/導入 A/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結び直す' }))
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toHaveValue('導入 A')
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: '作る' })).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '結び直す' })) })
    expect(onCreate).toHaveBeenCalledWith('導入 A', { id: 'p9', name: '導入 A' })
  })

  it('「このプロジェクトを結ばずに閉じる」を押すと onDiscard を呼び、フォームを閉じる（onCreate は呼ばない）。「やめる」では呼ばない', async () => {
    const onCreate = vi.fn<OnCreate>(async () => null)
    const onDiscard = vi.fn()
    render(
      <AccountProjectsSection
        items={[]}
        canEdit
        create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink: { id: 'p9', name: '導入 A' }, onCreate, onDiscard }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結び直す' }))
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(onDiscard).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結び直す' }))
    fireEvent.click(screen.getByRole('button', { name: 'このプロジェクトを結ばずに閉じる' }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
    expect(onCreate).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
  })

  it('フォームを閉じた状態の「結び直す」の案内にも、取りやめるボタンを出す。押すと onDiscard を呼ぶ', () => {
    const onDiscard = vi.fn()
    render(
      <AccountProjectsSection
        items={[]}
        canEdit
        create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink: { id: 'p9', name: '導入 A' }, onCreate: vi.fn<OnCreate>(async () => null), onDiscard }}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'このプロジェクトを結ばずに閉じる' }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
  })

  it('結び直しの応答待ち（relinkPending）の間は、取りやめるボタンを押せない（閉じた状態もフォームを開いた状態も）。終われば押せる', () => {
    const onDiscard = vi.fn()
    const make = (relinkPending: boolean) => (
      <AccountProjectsSection
        items={[]}
        canEdit
        create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink: { id: 'p9', name: '導入 A' }, relinkPending, onCreate: vi.fn<OnCreate>(async () => null), onDiscard }}
      />
    )
    const { rerender } = render(make(true))
    const closed = screen.getByRole('button', { name: 'このプロジェクトを結ばずに閉じる' })
    expect(closed).toBeDisabled()
    fireEvent.click(closed)
    expect(onDiscard).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結び直す' }))
    expect(screen.getByRole('button', { name: 'このプロジェクトを結ばずに閉じる' })).toBeDisabled()

    rerender(make(false))
    expect(screen.getByRole('button', { name: 'このプロジェクトを結ばずに閉じる' })).toBeEnabled()
  })

  it('結び直しの応答待ち（relinkPending）の間は、フォームの「結び直す」を押せず onCreate も呼ばれない。終われば押せる', () => {
    const onCreate = vi.fn<OnCreate>(async () => null)
    const make = (relinkPending: boolean) => (
      <AccountProjectsSection
        items={[]}
        canEdit
        create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink: { id: 'p9', name: '導入 A' }, relinkPending, onCreate, onDiscard: vi.fn() }}
      />
    )
    const { rerender } = render(make(true))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結び直す' }))
    const submit = screen.getByRole('button', { name: '結び直す' })
    expect(submit).toBeDisabled()
    fireEvent.click(submit)
    expect(onCreate).not.toHaveBeenCalled()

    rerender(make(false))
    expect(screen.getByRole('button', { name: '結び直す' })).toBeEnabled()
  })

  it('結び直しが断られた理由を出し、その場で取りやめられる。取りやめると「作る」の形に戻る', async () => {
    const created = { id: 'p9', name: '導入 A' }
    const onDiscard = vi.fn()
    const onCreate = vi.fn<OnCreate>(async () => ({ message: '導入 A は結べません。削除されたか、メンバーでなくなった可能性があります', created }))
    render(<AccountProjectsSection items={[]} canEdit create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, onCreate, onDiscard }} />)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent('削除されたか')
    fireEvent.click(screen.getByRole('button', { name: 'このプロジェクトを結ばずに閉じる' }))
    expect(onDiscard).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    expect(screen.getByRole('textbox', { name: 'プロジェクト名' })).toBeEnabled()
  })

  it('結び直す前（作った直後）には取りやめるボタンを出さない', () => {
    render(<AccountProjectsSection items={[]} canEdit create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, onCreate: vi.fn<OnCreate>(async () => null), onDiscard: vi.fn() }} />)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    expect(screen.queryByRole('button', { name: 'このプロジェクトを結ばずに閉じる' })).toBeNull()
  })
})

describe('AccountProjectsSection — 結び直しの状態は共有ストア（relink）にそろえる', () => {
  type CreateResult = Awaited<ReturnType<NonNullable<AccountProjectsSectionData['create']>['onCreate']>>
  type OnCreate = (name: string, resume?: { id: string; name: string }) => Promise<CreateResult>
  const created = { id: 'p9', name: '導入 A' }

  // 呼び出し側（Inspector）のまね。作成で結べなかったら共有ストアに記録を置き（relink が入る）、外から確定したら記録を消す（relink が null）。
  // 「外から確定」は、テスト用のボタンで起こす
  function Host() {
    const [relink, setRelink] = React.useState<{ id: string; name: string } | null>(null)
    const onCreate: OnCreate = async () => {
      setRelink(created)
      return { message: '結べませんでした', created }
    }
    return (
      <>
        <button type="button" onClick={() => setRelink(null)}>外から確定</button>
        <AccountProjectsSection items={[]} canEdit create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink, onCreate }} />
      </>
    )
  }

  it('INSERT が失敗して「結び直す」が出たあと、外から同じ組が確定して記録が消えたら、エラーも「結び直す」も消えてフォームが閉じる', async () => {
    render(<Host />)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent('結べませんでした')
    expect(screen.getByRole('button', { name: '結び直す' })).toBeInTheDocument()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '外から確定' })) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'プロジェクトを結び直す' })).toBeNull()
    expect(screen.getByRole('button', { name: 'プロジェクトを作る' })).toBeInTheDocument()
  })

  it('作成の返事を待つ間に外から確定して記録が消えていたら、返事のエラーをフォームへ入れず閉じる', async () => {
    let finish: (v: CreateResult) => void = () => {}
    const onCreate = vi.fn<OnCreate>(() => new Promise<CreateResult>((r) => { finish = r }))
    const view = render(<AccountProjectsSection items={[]} canEdit create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink: null, onCreate }} />)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    fireEvent.click(screen.getByRole('button', { name: '作る' }))
    view.rerender(<AccountProjectsSection items={[]} canEdit create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink: null, onCreate }} />)
    await act(async () => { finish({ message: '結べませんでした', created }) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
  })

  const relinkStore: { value: { id: string; name: string } | null; subs: Set<() => void> } = { value: null, subs: new Set() }
  beforeEach(() => {
    relinkStore.value = null
    relinkStore.subs.clear()
  })

  // 実コンポーネントと同じ受け渡し順（共有ストア → useEffect → props）のまね。
  // 作成の返事より先にストアへ記録を置くが、props へ届くのは描画のあと（useEffect 経由）になる
  function StoreHost({ withGetRelink = true }: { withGetRelink?: boolean }) {
    const store = relinkStore
    const set = (v: { id: string; name: string } | null) => {
      store.value = v
      store.subs.forEach((f) => f())
    }
    const [relink, setRelink] = React.useState<{ id: string; name: string } | null>(null)
    React.useEffect(() => {
      const f = () => setRelink(store.value)
      store.subs.add(f)
      return () => {
        store.subs.delete(f)
      }
    }, [store])
    const onCreate: OnCreate = async () => {
      set(created)
      return { message: '結べませんでした', created }
    }
    return (
      <>
        <button type="button" onClick={() => set(null)}>外から確定</button>
        <AccountProjectsSection
          items={[]}
          canEdit
          create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink, getRelink: withGetRelink ? () => store.value : undefined, onCreate }}
        />
      </>
    )
  }

  it('作成が成功して結び付けが失敗し、共有ストアの記録が props へ届く前に返事が来ても、エラーとフォーム内の「結び直す」が残る', async () => {
    render(<StoreHost />)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent('結べませんでした')
    expect(screen.getByRole('button', { name: '結び直す' })).toBeInTheDocument()
  })

  it('その後、別経路で確定して記録が消えたら閉じる（getRelink を渡す形でも）', async () => {
    render(<StoreHost />)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを作る' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '作る' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent('結べませんでした')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '外から確定' })) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
  })

  it('作成の返事を待つ間に別経路で確定して記録が消えたら、getRelink の今の値で閉じる（props がまだ古くても）', async () => {
    let finish: (v: CreateResult) => void = () => {}
    let current: { id: string; name: string } | null = created
    const onCreate = vi.fn<OnCreate>(() => new Promise<CreateResult>((r) => { finish = r }))
    // props の relink は作成前の値のまま（useEffect 経由の受け渡しが遅れている状態）。今の値は getRelink だけが知っている
    render(<AccountProjectsSection items={[]} canEdit create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink: created, getRelink: () => current, onCreate }} />)
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結び直す' }))
    fireEvent.click(screen.getByRole('button', { name: '結び直す' }))
    current = null
    await act(async () => { finish({ message: '結べませんでした', created }) })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
  })

  it('開いたままの結び直しのフォームも、記録が消えたら閉じる', async () => {
    const onCreate = vi.fn<OnCreate>(async () => null)
    const make = (relink: { id: string; name: string } | null) => (
      <AccountProjectsSection items={[]} canEdit create={{ accountId: 'acc-1', initialName: '商談', disabledReason: null, relink, onCreate }} />
    )
    const view = render(make(created))
    fireEvent.click(screen.getByRole('button', { name: 'プロジェクトを結び直す' }))
    expect(screen.getByRole('button', { name: '結び直す' })).toBeInTheDocument()
    view.rerender(make(null))
    expect(screen.queryByRole('button', { name: '結び直す' })).toBeNull()
    expect(screen.queryByRole('textbox', { name: 'プロジェクト名' })).toBeNull()
  })
})
