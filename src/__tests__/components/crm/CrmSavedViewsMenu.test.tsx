import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import type { CrmSavedView } from '@/types/database'

const hook = vi.hoisted(() => ({
  views: [] as unknown[],
  isLoading: false,
  isLoadingError: false,
  refetch: vi.fn(),
  createView: vi.fn(),
  updateViewFilters: vi.fn(),
  deleteView: vi.fn(),
  args: null as unknown,
}))

vi.mock('@/lib/hooks/useCrmSavedViews', () => ({
  SavedViewNotDeletedError: class SavedViewNotDeletedError extends Error {},
  SavedViewNotUpdatedError: class SavedViewNotUpdatedError extends Error {},
  useCrmSavedViews: (args: unknown) => {
    hook.args = args
    return {
      views: hook.views,
      isLoading: hook.isLoading,
      isLoadingError: hook.isLoadingError,
      refetch: hook.refetch,
      createView: hook.createView,
      updateViewFilters: hook.updateViewFilters,
      deleteView: hook.deleteView,
    }
  },
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

import { CrmSavedViewsMenu } from '@/components/crm/CrmSavedViewsMenu'
import { SavedViewNotDeletedError, SavedViewNotUpdatedError } from '@/lib/hooks/useCrmSavedViews'
import { toast } from 'sonner'

const view = (id: string, name: string, filters: Record<string, string>): CrmSavedView =>
  ({ id, name, filters, sobject: 'Opportunity', space_id: 's', org_id: 'o', user_id: 'u' }) as unknown as CrmSavedView

function setUrl(search: string) {
  window.history.replaceState(null, '', `/crm/opportunities${search}`)
}

function renderMenu(current: Record<string, string> = {}, onApply = vi.fn()) {
  const ui = (c: Record<string, string>) => (
    <CrmSavedViewsMenu spaceId="s" orgId="o" meId="u" sobject="Opportunity" current={c} onApply={onApply} />
  )
  const r = render(ui(current))
  return { onApply, rerender: (c: Record<string, string>) => r.rerender(ui(c)) }
}

const open = () => fireEvent.click(screen.getByRole('button', { name: /見方/ }))

beforeEach(() => {
  hook.views = []
  hook.isLoading = false
  hook.isLoadingError = false
  hook.refetch.mockReset()
  hook.createView.mockReset()
  hook.updateViewFilters.mockReset()
  hook.deleteView.mockReset()
  vi.mocked(toast.error).mockReset()
  setUrl('')
})

describe('CrmSavedViewsMenu', () => {
  it('種類・space・本人をフックに渡す', () => {
    renderMenu()
    expect(hook.args).toMatchObject({ spaceId: 's', orgId: 'o', meId: 'u', sobject: 'Opportunity' })
  })

  it('押すと見方の一覧が開き、選ぶと条件を渡して並べ方を URL に書き、閉じる', () => {
    hook.views = [view('a', '今月の受注', { view: 'won_90', sort: '-amount' })]
    setUrl('?opportunity=o1&sort=name')
    const { onApply } = renderMenu({ sort: 'name' })
    open()
    fireEvent.click(screen.getByRole('button', { name: '今月の受注' }))
    expect(onApply).toHaveBeenCalledWith({ owner: null, view: 'won_90', attention: null, sort: '-amount' })
    expect(new URLSearchParams(window.location.search).get('sort')).toBe('-amount')
    // 開いている行は残す
    expect(new URLSearchParams(window.location.search).get('opportunity')).toBe('o1')
    expect(screen.queryByRole('button', { name: '今月の受注' })).toBeNull()
  })

  it('並べ方の無い見方を選ぶと URL の並べ方を消す', () => {
    hook.views = [view('a', '全員', {})]
    setUrl('?sort=name')
    renderMenu({ sort: 'name' })
    open()
    fireEvent.click(screen.getByRole('button', { name: '全員' }))
    expect(new URLSearchParams(window.location.search).get('sort')).toBeNull()
  })

  it('一覧の今の条件と同じ見方を、ボタンの名前と一覧の印で示す', () => {
    hook.views = [view('a', '要対応', { attention: 'only' }), view('b', '受注', { view: 'won_90' })]
    renderMenu({ attention: 'only' })
    expect(screen.getByRole('button', { name: /要対応/ })).toBeTruthy()
    open()
    expect(screen.getByRole('button', { name: '要対応' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('button', { name: '受注' }).getAttribute('aria-current')).toBeNull()
  })

  it('一覧の条件が変わったら印も変わる（URL だけ変わっても、一覧が表示している条件で判断する）', () => {
    hook.views = [view('a', '要対応', { attention: 'only' })]
    const { rerender } = renderMenu()
    expect(screen.queryByRole('button', { name: /要対応/ })).toBeNull()
    setUrl('?attention=only')
    rerender({})
    expect(screen.queryByRole('button', { name: /要対応/ })).toBeNull()
    rerender({ attention: 'only' })
    expect(screen.getByRole('button', { name: /要対応/ })).toBeTruthy()
  })

  it('名前を入れて Enter で、一覧の今の条件を保存する', async () => {
    hook.createView.mockResolvedValue(view('n', '私の', { owner: 'me' }))
    setUrl('?owner=u9&opportunity=o1&q=x')
    renderMenu({ owner: 'me' })
    open()
    const input = screen.getByRole('textbox', { name: '見方の名前' })
    fireEvent.change(input, { target: { value: '　私の ' } })
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    expect(hook.createView).toHaveBeenCalledWith('私の', { owner: 'me' })
    expect((screen.getByRole('textbox', { name: '見方の名前' }) as HTMLInputElement).value).toBe('')
  })

  it('名前が空・長すぎるときは保存せずに理由を出す', () => {
    renderMenu()
    open()
    const input = screen.getByRole('textbox', { name: '見方の名前' })
    fireEvent.change(input, { target: { value: 'あ'.repeat(41) } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(hook.createView).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toContain('40 文字')
  })

  it('断られたら理由を出し、入れた名前は残す', async () => {
    hook.createView.mockRejectedValue({ code: '23505' })
    renderMenu()
    open()
    const input = screen.getByRole('textbox', { name: '見方の名前' })
    fireEvent.change(input, { target: { value: '同じ' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '保存' }))
    })
    expect(screen.getByRole('alert').textContent).toBe('同じ名前の見方があります')
    expect((input as HTMLInputElement).value).toBe('同じ')
  })

  it('消すボタンで消す。失敗したら知らせる', async () => {
    hook.views = [view('a', '要対応', { attention: 'only' })]
    hook.deleteView.mockRejectedValue({ code: '42501' })
    renderMenu()
    open()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '「要対応」を消す' }))
    })
    expect(hook.deleteView).toHaveBeenCalledWith('a')
    expect(toast.error).toHaveBeenCalled()
  })

  it('消した件数が 0 件なら、もう無いか権限が無いと知らせる', async () => {
    hook.views = [view('a', '要対応', { attention: 'only' })]
    hook.deleteView.mockRejectedValue(new SavedViewNotDeletedError())
    renderMenu()
    open()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '「要対応」を消す' }))
    })
    expect(toast.error).toHaveBeenCalledWith('見方はもう無いか、消す権限がありません')
  })

  it('上書きボタンで今の条件にする', async () => {
    hook.views = [view('a', '要対応', { attention: 'only' })]
    hook.updateViewFilters.mockResolvedValue(undefined)
    renderMenu({ owner: 'me' })
    open()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '「要対応」を今の条件で上書き' }))
    })
    expect(hook.updateViewFilters).toHaveBeenCalledWith('a', { owner: 'me' })
  })

  it('Esc と外側の押下で閉じる', () => {
    renderMenu()
    open()
    expect(screen.getByRole('textbox', { name: '見方の名前' })).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: '見方の名前' })).toBeNull()
    open()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByRole('textbox', { name: '見方の名前' })).toBeNull()
  })

  it('読み込み中は案内を出し、保存させない', () => {
    hook.isLoading = true
    renderMenu()
    open()
    expect(screen.getByText('読み込み中…')).toBeTruthy()
    const input = screen.getByRole('textbox', { name: '見方の名前' })
    fireEvent.change(input, { target: { value: '私の' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(hook.createView).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('見方が無いときは案内を出す', () => {
    renderMenu()
    open()
    expect(screen.getByText('保存した見方はまだありません')).toBeTruthy()
  })
  it('読み込みに失敗したら「まだありません」ではなく失敗を出し、押すと読み直す', () => {
    hook.isLoadingError = true
    renderMenu()
    open()
    expect(screen.queryByText('保存した見方はまだありません')).toBeNull()
    expect(screen.getByText('見方を読み込めませんでした')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '読み直す' }))
    expect(hook.refetch).toHaveBeenCalled()
  })

  it('読み込みに失敗している間は、名前を入れても保存できない', () => {
    hook.isLoadingError = true
    renderMenu({ view: 'all' })
    open()
    const input = screen.getByRole('textbox', { name: '見方の名前' })
    fireEvent.change(input, { target: { value: '私の' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(hook.createView).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: '保存' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('上書きする見方がもう無いときは、その旨を知らせる', async () => {
    hook.views = [view('a', '今月の受注', { view: 'won_90' })]
    hook.updateViewFilters.mockRejectedValue(new SavedViewNotUpdatedError())
    renderMenu({ view: 'all' })
    open()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '「今月の受注」を今の条件で上書き' }))
    })
    expect(toast.error).toHaveBeenCalledWith('見方はもう無いか、上書きする権限がありません')
  })
})
