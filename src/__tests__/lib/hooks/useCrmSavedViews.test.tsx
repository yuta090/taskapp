import React from 'react'
import { describe, it, expect, vi } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { makeSupabaseMock, opArgs, type MockHandler, type MockResult } from './crmSupabaseMock'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmSavedView } from '@/types/database'

const mocks = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => mocks.client,
}))

import { useCrmSavedViews, SavedViewNotDeletedError, SavedViewNotUpdatedError } from '@/lib/hooks/useCrmSavedViews'

const SPACE = 'space-1'
const ORG = 'org-1'
const ME = 'user-1'

const view = (id: string, sobject: string, name: string, filters: Record<string, string> = {}): CrmSavedView =>
  ({
    id,
    space_id: SPACE,
    org_id: ORG,
    user_id: ME,
    sobject,
    name,
    filters,
    created_at: 't0',
    updated_at: 't0',
  }) as unknown as CrmSavedView

function setup(rows: CrmSavedView[] | null, handler?: MockHandler, opts: { meId?: string | null; sobject?: string } = {}) {
  const mock = makeSupabaseMock(handler ?? (() => ({ data: rows ?? [], error: null })))
  mocks.client = mock.client
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const meId = opts.meId === undefined ? ME : opts.meId
  if (rows && meId) qc.setQueryData(crmQueryKeys.savedViews(SPACE, meId), rows)
  const wrapper = ({ children }: { children: React.ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  const { result, unmount } = renderHook(
    () =>
      useCrmSavedViews({
        spaceId: SPACE,
        orgId: ORG,
        meId,
        sobject: (opts.sobject ?? 'Account') as 'Account',
        enabled: rows === null,
      }),
    { wrapper }
  )
  const cached = () => (meId ? (qc.getQueryData<CrmSavedView[]>(crmQueryKeys.savedViews(SPACE, meId)) ?? []) : [])
  // 同じ QueryClient で一覧を開き直す（別の CRM 画面へ移って戻った形）
  const remount = () =>
    renderHook(
      () =>
        useCrmSavedViews({ spaceId: SPACE, orgId: ORG, meId, sobject: (opts.sobject ?? 'Account') as 'Account', enabled: rows === null }),
      { wrapper }
    )
  return { mock, qc, result, cached, remount, unmount }
}

describe('useCrmSavedViews の読み込み', () => {
  it('自分の見方を space で読み、その種類だけを名前順で返す', async () => {
    const { mock, result } = setup(null, () => ({
      data: [view('b', 'Account', 'い'), view('x', 'Lead', 'あ'), view('a', 'Account', 'あ')],
      error: null,
    }))
    await waitFor(() => expect(result.current.views.map((v) => v.id)).toEqual(['a', 'b']))
    const call = mock.calls[0]
    expect(call.table).toBe('crm_saved_views')
    expect(call.ops.filter((o) => o.op === 'eq').map((o) => o.args)).toEqual([
      ['space_id', SPACE],
      ['user_id', ME],
    ])
  })

  it('本人の id が分からない間は読まない', async () => {
    const { mock, result } = setup(null, undefined, { meId: null })
    await new Promise((r) => setTimeout(r, 20))
    expect(mock.calls).toHaveLength(0)
    expect(result.current.views).toEqual([])
  })

  it('読み込み中は isLoading が true、読めたら false', async () => {
    let settle!: (r: MockResult) => void
    const { result } = setup(null, () => new Promise<MockResult>((r) => (settle = r)))
    expect(result.current.isLoading).toBe(true)
    await waitFor(() => expect(typeof settle).toBe('function'))
    await act(async () => {
      settle({ data: [], error: null })
    })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
  })

  it('キーに本人の id を入れる（同じ端末の別の人の見方を出さない）', () => {
    expect(crmQueryKeys.savedViews(SPACE, 'u1')).not.toEqual(crmQueryKeys.savedViews(SPACE, 'u2'))
  })
})

describe('useCrmSavedViews の読み込みの失敗', () => {
  it('最初の読み込みが失敗したら isLoadingError を立て、refetch で読み直せる', async () => {
    let fail = true
    const { result } = setup(null, () =>
      fail ? { data: null, error: { message: 'network' } } : { data: [view('a', 'Account', 'あ')], error: null }
    )
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    expect(result.current.isLoading).toBe(false)
    expect(result.current.views).toEqual([])
    fail = false
    await act(async () => {
      await result.current.refetch()
    })
    await waitFor(() => expect(result.current.views.map((v) => v.id)).toEqual(['a']))
    expect(result.current.isLoadingError).toBe(false)
  })

  it('空の一覧を読めたあとの読み直しが失敗しても isLoadingError を立てる（「まだありません」と出して保存させない）', async () => {
    let fail = false
    const { result } = setup(null, () => (fail ? { data: null, error: { message: 'network' } } : { data: [], error: null }))
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.isLoadingError).toBe(false)
    fail = true
    await act(async () => {
      await result.current.refetch()
    })
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
  })
})

describe('useCrmSavedViews の読み込みの失敗と書き込みの重なり', () => {
  it('読み直しが失敗したら、そのあと書き込みが終わっても、次に読めるまで isLoadingError のまま', async () => {
    let mode: 'ok' | 'fail' | 'hang' = 'ok'
    const updates: Array<(r: MockResult) => void> = []
    const { result } = setup(null, (call) => {
      if (call.ops.some((o) => o.op === 'update')) return new Promise<MockResult>((r) => updates.push(r))
      if (mode === 'fail') return { data: null, error: { message: 'network' } }
      if (mode === 'hang') return new Promise<MockResult>(() => {})
      return { data: [view('a', 'Account', 'あ'), view('b', 'Account', 'い')], error: null }
    })
    await waitFor(() => expect(result.current.views).toHaveLength(2))
    let pending!: Promise<void>
    act(() => {
      pending = result.current.updateViewFilters('a', { owner: 'u1' })
    })
    await waitFor(() => expect(updates).toHaveLength(1))
    mode = 'fail'
    await act(async () => {
      await result.current.refetch()
    })
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    mode = 'hang'
    await act(async () => {
      updates[0]({ data: view('a', 'Account', 'あ', { owner: 'u1' }), error: null })
      await pending
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(result.current.isLoadingError).toBe(true)
  })

  it('読み直しが失敗したあと、同じ（空の）一覧が読めたら isLoadingError を下ろす', async () => {
    let fail = false
    const { result } = setup(null, () => (fail ? { data: null, error: { message: 'network' } } : { data: [], error: null }))
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    fail = true
    await act(async () => {
      await result.current.refetch()
    })
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    fail = false
    await act(async () => {
      await result.current.refetch()
    })
    await waitFor(() => expect(result.current.isLoadingError).toBe(false))
  })

  it('読み直しの途中で画面を離れても、戻ったときに結果（成功・失敗）を正しく出す', async () => {
    let mode: 'ok' | 'fail' | 'defer' = 'fail'
    const selects: Array<(r: MockResult) => void> = []
    const { result, qc, unmount, remount } = setup(null, () => {
      if (mode === 'fail') return { data: null, error: { message: 'network' } }
      if (mode === 'defer') return new Promise<MockResult>((r) => selects.push(r))
      return { data: [], error: null }
    })
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    mode = 'defer'
    act(() => {
      void result.current.refetch()
    })
    await waitFor(() => expect(selects).toHaveLength(1))
    unmount()
    await act(async () => {
      selects[0]({ data: [], error: null })
      await new Promise((r) => setTimeout(r, 10))
    })
    const back = remount()
    expect(back.result.current.isLoadingError).toBe(false)
    back.unmount()

    // 誰も見ていない間の失敗も拾い、そのあとの楽観更新（setQueryData）では消さない
    mode = 'fail'
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.savedViews(SPACE, ME) }).catch(() => undefined)
    })
    act(() => {
      qc.setQueryData(crmQueryKeys.savedViews(SPACE, ME), [])
    })
    expect(remount().result.current.isLoadingError).toBe(true)
  })

  it('キャッシュから消したあとに古い読み込みの失敗が遅れて届いても、新しい読み込みを失敗にしない', async () => {
    let fail = true
    const { result, qc, unmount, remount } = setup(null, () =>
      fail ? { data: null, error: { message: 'network' } } : new Promise<MockResult>(() => {})
    )
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    const old = qc.getQueryCache().find({ queryKey: crmQueryKeys.savedViews(SPACE, ME) })!
    unmount()
    qc.removeQueries({ queryKey: crmQueryKeys.savedViews(SPACE, ME) })
    fail = false
    const again = remount()
    // removed のあとに古いクエリの updated/error が届く順番
    act(() => {
      qc.getQueryCache().notify({ type: 'updated', query: old, action: { type: 'error', error: new Error('late') } } as never)
    })
    expect(again.result.current.isLoadingError).toBe(false)
    expect(again.result.current.isLoading).toBe(true)
  })

  it('一覧が残ったまま読み直しに失敗したあと、続けて押しても進んでいる読み込みを止めずに 1 本で待つ', async () => {
    let n = 0
    const selects: Array<(r: MockResult) => void> = []
    const { mock, result } = setup(null, () => {
      n += 1
      if (n === 1) return { data: [], error: null }
      if (n === 2) return { data: null, error: { message: 'network' } }
      return new Promise<MockResult>((r) => selects.push(r))
    })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    await act(async () => {
      await result.current.refetch()
    })
    expect(result.current.isLoadingError).toBe(true)
    act(() => {
      void result.current.refetch()
      void result.current.refetch()
      void result.current.refetch()
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(mock.calls).toHaveLength(3)
    await act(async () => {
      selects[0]({ data: [], error: null })
    })
    await waitFor(() => expect(result.current.isLoadingError).toBe(false))
  })

  it('キャッシュから消えたキーの失敗は持ち越さない', async () => {
    let fail = true
    const { result, qc, unmount, remount } = setup(null, () =>
      fail ? { data: null, error: { message: 'network' } } : new Promise<MockResult>(() => {})
    )
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    unmount()
    qc.removeQueries({ queryKey: crmQueryKeys.savedViews(SPACE, ME) })
    fail = false
    const again = remount()
    expect(again.result.current.isLoadingError).toBe(false)
    expect(again.result.current.isLoading).toBe(true)
  })

  it('止めた読み直しの応答が遅れて届いても、その後の失敗を消さない', async () => {
    let mode: 'defer' | 'fail' = 'defer'
    const updates: Array<(r: MockResult) => void> = []
    const selects: Array<(r: MockResult) => void> = []
    let initial = true
    const { result, qc, cached, remount } = setup(null, (call) => {
      if (call.ops.some((o) => o.op === 'update')) return new Promise<MockResult>((r) => updates.push(r))
      if (initial) {
        initial = false
        return { data: [view('a', 'Account', 'あ'), view('b', 'Account', 'い')], error: null }
      }
      if (mode === 'fail') return { data: null, error: { message: 'network' } }
      return new Promise<MockResult>((r) => selects.push(r))
    })
    await waitFor(() => expect(result.current.views).toHaveLength(2))
    let first!: Promise<void>
    act(() => {
      first = result.current.updateViewFilters('a', { owner: 'u1' })
    })
    await waitFor(() => expect(updates).toHaveLength(1))
    act(() => {
      void result.current.refetch()
    })
    await waitFor(() => expect(selects).toHaveLength(1))
    // 0 件で途中の読み直しを止める
    await act(async () => {
      updates[0]({ data: null, error: null })
      await expect(first).rejects.toBeInstanceOf(SavedViewNotUpdatedError)
    })
    // 書き込みのあとの読み直しが進んでいる。それを止めて読み直し、失敗させる
    expect(selects).toHaveLength(2)
    mode = 'fail'
    await act(async () => {
      await qc.refetchQueries({ queryKey: crmQueryKeys.savedViews(SPACE, ME) }).catch(() => undefined)
    })
    await waitFor(() => expect(result.current.isLoadingError).toBe(true))
    // 止めた読み直しの応答が遅れて届く
    await act(async () => {
      selects[0]({ data: [view('b', 'Account', 'い')], error: null })
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(result.current.isLoadingError).toBe(true)
    expect(cached().map((v) => v.id)).toEqual(['b'])
    // 描き直しても（一覧を開き直しても）失敗のまま
    expect(remount().result.current.isLoadingError).toBe(true)
  })

  it('上書き 2 本の 1 本目が 0 件になるのと読み直しの反映が重なっても、行を戻さない', async () => {
    const updates: Array<(r: MockResult) => void> = []
    const selects: Array<(r: MockResult) => void> = []
    let initial = true
    const { result, cached } = setup(null, (call) => {
      if (call.ops.some((o) => o.op === 'update')) return new Promise<MockResult>((r) => updates.push(r))
      if (initial) {
        initial = false
        return { data: [view('a', 'Account', 'あ'), view('b', 'Account', 'い')], error: null }
      }
      return new Promise<MockResult>((r) => selects.push(r))
    })
    await waitFor(() => expect(result.current.views).toHaveLength(2))
    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.updateViewFilters('a', { owner: 'u1' })
      second = result.current.updateViewFilters('a', { owner: 'u2' })
    })
    await waitFor(() => expect(updates).toHaveLength(1))
    act(() => {
      void result.current.refetch()
    })
    await waitFor(() => expect(selects).toHaveLength(1))
    await act(async () => {
      // 読み直しの結果（まだ a がある）を返し、読み直しが途中の行を重ね終えてキャッシュへ入れる前に 1 本目の 0 件を返す
      selects[0]({ data: [view('a', 'Account', 'あ'), view('b', 'Account', 'い')], error: null })
      await Promise.resolve()
      updates[0]({ data: null, error: null })
      await expect(first).rejects.toBeInstanceOf(SavedViewNotUpdatedError)
      await new Promise((r) => setTimeout(r, 10))
    })
    expect(cached().map((v) => v.id)).toEqual(['b'])
    expect(result.current.views.map((v) => v.id)).toEqual(['b'])
    await act(async () => {
      updates[1]?.({ data: null, error: null })
      await second.catch(() => undefined)
    })
  })
})

describe('useCrmSavedViews.createView', () => {
  it('space・組織・種類・名前・条件を入れ、返ってきた行を一覧に足す', async () => {
    const created = view('n', 'Account', '新しい', { owner: 'me' })
    const { mock, result, cached } = setup([view('a', 'Account', 'あ')], () => ({ data: created, error: null }))
    let got: CrmSavedView | undefined
    await act(async () => {
      got = await result.current.createView('新しい', { owner: 'me' })
    })
    expect(got).toEqual(created)
    const call = mock.calls[0]
    expect(opArgs(call, 'insert')?.[0]).toEqual({
      space_id: SPACE,
      org_id: ORG,
      sobject: 'Account',
      name: '新しい',
      filters: { owner: 'me' },
    })
    expect(cached().map((v) => v.id)).toEqual(['a', 'n'])
  })

  it('最初の読み込みの途中で作っても、ほかの見方が消えない（作ったあとに読み直す）', async () => {
    const created = view('n', 'Account', '新しい')
    let reads = 0
    const settles: Array<(r: MockResult) => void> = []
    const { result } = setup(null, (call) => {
      if (call.ops.some((o) => o.op === 'insert')) return { data: created, error: null }
      reads += 1
      return new Promise<MockResult>((r) => settles.push(r))
    })
    await waitFor(() => expect(reads).toBe(1))
    let pending!: Promise<CrmSavedView>
    act(() => {
      pending = result.current.createView('新しい', {})
    })
    await act(async () => {
      await pending
    })
    await waitFor(() => expect(reads).toBe(2))
    await act(async () => {
      settles.forEach((s) => s({ data: [view('a', 'Account', 'あ'), created], error: null }))
    })
    await waitFor(() => expect(result.current.views.map((v) => v.id)).toEqual(['a', 'n']))
  })

  it('断られたら一覧を変えずに例外を投げる', async () => {
    const { result, cached } = setup([view('a', 'Account', 'あ')], () => ({ data: null, error: { code: '23505' } }))
    await act(async () => {
      await expect(result.current.createView('あ', {})).rejects.toEqual({ code: '23505' })
    })
    expect(cached().map((v) => v.id)).toEqual(['a'])
  })
})

describe('useCrmSavedViews.updateViewFilters', () => {
  it('先に一覧へ反映し、その行の条件だけを送る', async () => {
    const { mock, result, cached } = setup([view('a', 'Account', 'あ', { owner: 'me' })], () => ({
      data: view('a', 'Account', 'あ', { owner: 'all' }),
      error: null,
    }))
    await act(async () => {
      await result.current.updateViewFilters('a', { owner: 'all' })
    })
    const call = mock.calls[0]
    expect(opArgs(call, 'update')?.[0]).toEqual({ filters: { owner: 'all' } })
    expect(opArgs(call, 'eq')).toEqual(['id', 'a'])
    expect(cached()[0].filters).toEqual({ owner: 'all' })
  })

  it('失敗したら元の条件に戻して例外を投げる', async () => {
    let settle!: (r: MockResult) => void
    const { result, cached } = setup(
      [view('a', 'Account', 'あ', { owner: 'me' })],
      () => new Promise<MockResult>((r) => (settle = r))
    )
    let pending!: Promise<void>
    act(() => {
      pending = result.current.updateViewFilters('a', { owner: 'all' })
    })
    await waitFor(() => expect(cached()[0].filters).toEqual({ owner: 'all' }))
    await act(async () => {
      settle({ data: null, error: { code: '42501' } })
      await expect(pending).rejects.toEqual({ code: '42501' })
    })
    expect(cached()[0].filters).toEqual({ owner: 'me' })
  })

  it('0 件（別のタブで消した・権限が外れた）なら一覧から外したまま例外を投げる', async () => {
    const { mock, result, cached } = setup([view('a', 'Account', 'あ', { owner: 'me' }), view('b', 'Account', 'い')], () => ({
      data: null,
      error: null,
    }))
    await act(async () => {
      await expect(result.current.updateViewFilters('a', { owner: 'all' })).rejects.toBeInstanceOf(SavedViewNotUpdatedError)
    })
    expect(mock.calls[0].ops.some((o) => o.op === 'maybeSingle')).toBe(true)
    expect(cached().map((v) => v.id)).toEqual(['b'])
  })

  it('上書きが 2 本並び 1 本目が 0 件なら、その場で一覧から外す。2 本目が通れば DB の行で戻す', async () => {
    const settles: Array<(r: MockResult) => void> = []
    const { mock, result, cached } = setup(
      [view('a', 'Account', 'あ', { owner: 'me' }), view('b', 'Account', 'い')],
      () => new Promise<MockResult>((r) => settles.push(r))
    )
    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.updateViewFilters('a', { owner: 'u1' })
      second = result.current.updateViewFilters('a', { owner: 'u2' })
    })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => {
      settles[0]({ data: null, error: null })
      await expect(first).rejects.toBeInstanceOf(SavedViewNotUpdatedError)
    })
    // 2 本目が終わる前に外す（保存されていない条件を選ばせない）
    expect(cached().map((v) => v.id)).toEqual(['b'])
    await waitFor(() => expect(mock.calls).toHaveLength(2))
    await act(async () => {
      settles[1]({ data: view('a', 'Account', 'あ', { owner: 'u2' }), error: null })
      await second
    })
    expect(cached().find((v) => v.id === 'a')?.filters).toEqual({ owner: 'u2' })
  })

  it('同じ行の上書きは 1 本ずつ送る。後の上書きが失敗したら、DB が受けた前の条件にそろえる', async () => {
    const settles: Array<(r: MockResult) => void> = []
    const { mock, result, cached } = setup(
      [view('a', 'Account', 'あ', { owner: 'me' })],
      () => new Promise<MockResult>((r) => settles.push(r))
    )
    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.updateViewFilters('a', { owner: 'u1' })
    })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    act(() => {
      second = result.current.updateViewFilters('a', { owner: 'u2' })
    })
    await waitFor(() => expect(cached()[0].filters).toEqual({ owner: 'u2' }))
    // 1 本目が終わるまで 2 本目は送らない
    await new Promise((r) => setTimeout(r, 10))
    expect(mock.calls).toHaveLength(1)
    await act(async () => {
      settles[0]({ data: view('a', 'Account', 'あ', { owner: 'u1' }), error: null })
      await first
    })
    await waitFor(() => expect(mock.calls).toHaveLength(2))
    expect(cached()[0].filters).toEqual({ owner: 'u2' })
    await act(async () => {
      settles[1]({ data: null, error: { code: '42501' } })
      await expect(second).rejects.toEqual({ code: '42501' })
    })
    expect(cached()[0].filters).toEqual({ owner: 'u1' })
  })

  it('前の上書きが失敗して後の上書きが通ったら、後の条件のまま', async () => {
    const settles: Array<(r: MockResult) => void> = []
    const { mock, result, cached } = setup(
      [view('a', 'Account', 'あ', { owner: 'me' })],
      () => new Promise<MockResult>((r) => settles.push(r))
    )
    let first!: Promise<void>
    let second!: Promise<void>
    act(() => {
      first = result.current.updateViewFilters('a', { owner: 'u1' })
      second = result.current.updateViewFilters('a', { owner: 'u2' })
    })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    await act(async () => {
      settles[0]({ data: null, error: { code: '42501' } })
      await expect(first).rejects.toEqual({ code: '42501' })
    })
    expect(cached()[0].filters).toEqual({ owner: 'u2' })
    await waitFor(() => expect(mock.calls).toHaveLength(2))
    await act(async () => {
      settles[1]({ data: view('a', 'Account', 'あ', { owner: 'u2' }), error: null })
      await second
    })
    expect(cached()[0].filters).toEqual({ owner: 'u2' })
  })

  it('上書きの途中で消したら、上書きのあとに消す。消すのが失敗したら DB の条件で戻す', async () => {
    const settles: Array<(r: MockResult) => void> = []
    const { mock, result, cached } = setup(
      [view('a', 'Account', 'あ', { owner: 'me' })],
      () => new Promise<MockResult>((r) => settles.push(r))
    )
    let upd!: Promise<void>
    let del!: Promise<void>
    act(() => {
      upd = result.current.updateViewFilters('a', { owner: 'u1' })
    })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    act(() => {
      del = result.current.deleteView('a')
    })
    await waitFor(() => expect(cached()).toEqual([]))
    await act(async () => {
      settles[0]({ data: view('a', 'Account', 'あ', { owner: 'u1' }), error: null })
      await upd
    })
    await waitFor(() => expect(mock.calls).toHaveLength(2))
    expect(mock.calls[1].ops.some((o) => o.op === 'delete')).toBe(true)
    expect(cached()).toEqual([])
    await act(async () => {
      settles[1]({ data: null, error: { code: '42501' } })
      await expect(del).rejects.toEqual({ code: '42501' })
    })
    expect(cached().map((v) => v.filters)).toEqual([{ owner: 'u1' }])
  })

  it('上書きが終わったら途中の読み直しを止めて読み直す（作成後の古い一覧で、上書きした条件を戻さない）', async () => {
    const reads: Array<(r: MockResult) => void> = []
    const updates: Array<(r: MockResult) => void> = []
    const created = view('b', 'Account', 'い')
    const { result, cached } = setup(null, (call) => {
      if (call.ops.some((o) => o.op === 'insert')) return { data: created, error: null }
      if (call.ops.some((o) => o.op === 'update')) return new Promise<MockResult>((r) => updates.push(r))
      return new Promise<MockResult>((r) => reads.push(r))
    })
    await waitFor(() => expect(reads).toHaveLength(1))
    await act(async () => {
      reads[0]({ data: [view('a', 'Account', 'あ', { owner: 'me' })], error: null })
    })
    await waitFor(() => expect(result.current.views).toHaveLength(1))
    let upd!: Promise<void>
    act(() => {
      upd = result.current.updateViewFilters('a', { owner: 'u1' })
    })
    await waitFor(() => expect(updates).toHaveLength(1))
    await act(async () => {
      await result.current.createView('い', {})
    })
    // 作成後の読み直し（上書きが DB に入る前の一覧を返しうる）
    await waitFor(() => expect(reads).toHaveLength(2))
    await act(async () => {
      updates[0]({ data: view('a', 'Account', 'あ', { owner: 'u1' }), error: null })
      await upd
    })
    await waitFor(() => expect(reads).toHaveLength(3))
    await act(async () => {
      reads[1]({ data: [view('a', 'Account', 'あ', { owner: 'me' }), created], error: null })
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(cached().find((v) => v.id === 'a')?.filters).toEqual({ owner: 'u1' })
    await act(async () => {
      reads[2]({ data: [view('a', 'Account', 'あ', { owner: 'u1' }), created], error: null })
    })
    await waitFor(() => expect(result.current.views.map((v) => v.id)).toEqual(['a', 'b']))
    expect(cached().find((v) => v.id === 'a')?.filters).toEqual({ owner: 'u1' })
  })

  it('一覧を開き直しても、同じ行の上書きは前の上書きが終わってから送る', async () => {
    const settles: Array<(r: MockResult) => void> = []
    const { mock, result, cached, remount, unmount } = setup(
      [view('a', 'Account', 'あ', { owner: 'me' })],
      () => new Promise<MockResult>((r) => settles.push(r))
    )
    let first!: Promise<void>
    act(() => {
      first = result.current.updateViewFilters('a', { owner: 'u1' })
    })
    await waitFor(() => expect(mock.calls).toHaveLength(1))
    unmount()
    const again = remount()
    let second!: Promise<void>
    act(() => {
      second = again.result.current.updateViewFilters('a', { owner: 'u2' })
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(mock.calls).toHaveLength(1)
    await act(async () => {
      settles[0]({ data: view('a', 'Account', 'あ', { owner: 'u1' }), error: null })
      await first
    })
    await waitFor(() => expect(mock.calls).toHaveLength(2))
    await act(async () => {
      settles[1]({ data: view('a', 'Account', 'あ', { owner: 'u2' }), error: null })
      await second
    })
    expect(cached()[0].filters).toEqual({ owner: 'u2' })
  })

  it('一覧に無い行は何もしない', async () => {
    const { mock, result } = setup([view('a', 'Account', 'あ')])
    await act(async () => {
      await result.current.updateViewFilters('zzz', { owner: 'all' })
    })
    expect(mock.calls).toHaveLength(0)
  })
})

describe('useCrmSavedViews.deleteView', () => {
  it('先に一覧から消し、その行を消す', async () => {
    const { mock, result, cached } = setup([view('a', 'Account', 'あ'), view('b', 'Account', 'い')])
    await act(async () => {
      await result.current.deleteView('a')
    })
    const call = mock.calls[0]
    expect(call.ops.some((o) => o.op === 'delete')).toBe(true)
    expect(opArgs(call, 'eq')).toEqual(['id', 'a'])
    expect(cached().map((v) => v.id)).toEqual(['b'])
  })

  it('消した件数を数えさせ、0 件（もう無い・権限が外れた）なら一覧から外したまま例外を投げる', async () => {
    const { mock, result, cached } = setup([view('a', 'Account', 'あ'), view('b', 'Account', 'い')], () => ({
      data: null,
      error: null,
      count: 0,
    }))
    await act(async () => {
      await expect(result.current.deleteView('a')).rejects.toBeInstanceOf(SavedViewNotDeletedError)
    })
    expect(opArgs(mock.calls[0], 'delete')).toEqual([{ count: 'exact' }])
    expect(cached().map((v) => v.id)).toEqual(['b'])
  })

  it('別の行の書き込みが終わって読み直しても、消している途中の行は出さない', async () => {
    const reads: Array<(r: MockResult) => void> = []
    const writes: Array<(r: MockResult) => void> = []
    const { result, cached } = setup(null, (call) => {
      if (call.ops.some((o) => o.op === 'update' || o.op === 'delete')) return new Promise<MockResult>((r) => writes.push(r))
      return new Promise<MockResult>((r) => reads.push(r))
    })
    await waitFor(() => expect(reads).toHaveLength(1))
    await act(async () => {
      reads[0]({ data: [view('a', 'Account', 'あ', { owner: 'me' }), view('b', 'Account', 'い')], error: null })
    })
    await waitFor(() => expect(result.current.views).toHaveLength(2))
    let upd!: Promise<void>
    let del!: Promise<void>
    act(() => {
      upd = result.current.updateViewFilters('a', { owner: 'u1' })
    })
    await waitFor(() => expect(writes).toHaveLength(1))
    act(() => {
      del = result.current.deleteView('b')
    })
    await waitFor(() => expect(writes).toHaveLength(2))
    // A の上書きが先に終わり、読み直す（B を消す前の一覧が返る）
    await act(async () => {
      writes[0]({ data: view('a', 'Account', 'あ', { owner: 'u1' }), error: null })
      await upd
    })
    await waitFor(() => expect(reads).toHaveLength(2))
    await act(async () => {
      reads[1]({ data: [view('a', 'Account', 'あ', { owner: 'u1' }), view('b', 'Account', 'い')], error: null })
    })
    await new Promise((r) => setTimeout(r, 10))
    expect(cached().map((v) => v.id)).toEqual(['a'])
    await act(async () => {
      writes[1]({ data: null, error: null, count: 1 })
      await del
    })
    expect(cached().map((v) => v.id)).toEqual(['a'])
  })

  it('失敗したら戻して例外を投げる', async () => {
    const { result, cached } = setup([view('a', 'Account', 'あ')], () => ({ data: null, error: { code: '42501' } }))
    await act(async () => {
      await expect(result.current.deleteView('a')).rejects.toEqual({ code: '42501' })
    })
    expect(cached().map((v) => v.id)).toEqual(['a'])
  })
})
