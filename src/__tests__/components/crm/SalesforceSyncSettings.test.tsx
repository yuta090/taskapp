import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { UseSfSyncResult } from '@/lib/hooks/useSfSync'
import { defaultSettings } from '@/lib/crm/sf-sync/view'
import type { CatalogField } from '@/lib/crm/sf-sync/fields'

const mocks = vi.hoisted(() => ({ hook: null as unknown as UseSfSyncResult }))
vi.mock('@/lib/hooks/useSfSync', () => ({ useSfSync: () => mocks.hook }))

import { SalesforceSyncSettings } from '@/components/crm/SalesforceSyncSettings'

const f = (name: string, label: string, over: Partial<CatalogField> = {}): CatalogField => ({
  name, label, type: 'string', selectable: true, required: false, mapping: 'standard', defaultSelected: true, ...over,
})
const catalogs = {
  Account: [f('Name', '取引先名', { required: true }), f('Phone', '電話'), f('Weird__c', '謎の項目', { selectable: false, mapping: null, defaultSelected: false })],
  Contact: [f('LastName', '姓', { required: true }), f('Email', 'メール')],
}

const obj = { sfTotal: 10, checked: 10, truncated: false, create: 3, rewrite: 4, csvRewrite: 1, same: 2, deleted: 0, unmappable: 1, ownerUnmapped: 0, unresolvedRefs: 0 }
const doneRun = (over: Record<string, unknown> = {}) => ({
  id: 'r1', mode: 'dry' as const, state: 'done' as const, heartbeat_at: null, started_at: null, finished_at: '2026-12-10T10:00:00+09:00', stop_reason: null, created_at: 'x',
  counts: {
    mode: 'dry', ...obj, byObject: { Account: obj },
    samples: [{ object: 'Account', sfId: '001000000000001AAA', kind: 'unmappable', reason: 'required_empty' }],
    users: { matched: 2, unmatchedSf: 1, unmatchedMembers: 0, ambiguous: 0 },
    ...over,
  },
})

function hook(over: Partial<UseSfSyncResult> = {}): UseSfSyncResult {
  return {
    settings: null,
    effective: defaultSettings(catalogs),
    catalogs,
    fieldsPending: false,
    fieldsError: null,
    reloadFields: vi.fn(),
    isPending: false,
    isError: false,
    lastRun: null,
    running: false,
    stale: false,
    saving: false,
    saveError: null,
    saveSettings: vi.fn(async () => {}),
    startDryRun: vi.fn(async () => {}),
    approval: null,
    confirm: vi.fn(async () => {}),
    lastApply: null,
    applyRunning: false,
    startSyncNow: vi.fn(async () => {}),
    ...over,
  }
}

beforeEach(() => {
  mocks.hook = hook()
})

describe('向き', () => {
  it('「取り込みだけ」だけ選べる。書き出し・双方向は選べない', () => {
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByLabelText(/取り込みだけ/)).toBeChecked()
    expect(screen.getByLabelText(/書き出しだけ/)).toBeDisabled()
    expect(screen.getByLabelText(/双方向/)).toBeDisabled()
  })
})

describe('対象と項目', () => {
  it('取引先・責任者を選べる。外すとすぐ保存の関数を呼ぶ（保存ボタンは無い）', () => {
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    fireEvent.click(screen.getByLabelText('責任者'))
    const saved = (mocks.hook.saveSettings as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(saved.objects).toEqual(['Account'])
    expect(screen.queryByRole('button', { name: /^保存/ })).toBeNull()
  })

  it('項目のチェックを外すとすぐ保存する。必須と選べない項目は触れない', () => {
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    const account = screen.getByTestId('crm-sf-fields-Account')
    expect(within(account).getByLabelText('取引先名')).toBeDisabled()
    expect(within(account).getByLabelText('取引先名')).toBeChecked()
    expect(within(account).getByLabelText(/謎の項目/)).toBeDisabled()
    expect(within(account).getByLabelText(/謎の項目/)).not.toBeChecked()
    fireEvent.click(within(account).getByLabelText('電話'))
    const saved = (mocks.hook.saveSettings as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(saved.fieldMap.Account).toEqual(['Name'])
  })

  it('保存済みが小文字（phone）でも、チェック済みに見え、別の項目を切り替えても消えない', () => {
    const cat = { ...catalogs, Account: [...catalogs.Account, f('Industry', '業種')] }
    mocks.hook = hook({
      catalogs: cat,
      effective: { ...defaultSettings(cat), fieldMap: { Account: ['Name', 'phone'], Contact: ['LastName'] } },
    })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    const account = screen.getByTestId('crm-sf-fields-Account')
    expect(within(account).getByLabelText('電話')).toBeChecked()
    fireEvent.click(within(account).getByLabelText('業種'))
    const saved = (mocks.hook.saveSettings as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(saved.fieldMap.Account).toEqual(['Name', 'Phone', 'Industry'])
  })

  it('選んでいない対象の項目は出さない', () => {
    mocks.hook = hook({ effective: { ...defaultSettings(catalogs), objects: ['Account'], fieldMap: { Account: ['Name'] } } })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.queryByTestId('crm-sf-fields-Contact')).toBeNull()
  })

  it('保存が失敗したら理由を出す', async () => {
    mocks.hook = hook({ saveSettings: vi.fn(async () => { throw new Error('forbidden') }) })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    fireEvent.click(screen.getByLabelText('責任者'))
    expect(await screen.findByRole('alert')).toHaveTextContent('権限')
  })

  it('項目の一覧が取れないときは理由と読み直しを出す', () => {
    const reloadFields = vi.fn()
    mocks.hook = hook({ catalogs: null, fieldsError: 'needs_reauth', reloadFields })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByTestId('crm-sf-fields-error')).toHaveTextContent('つなぎ直')
    fireEvent.click(screen.getByRole('button', { name: '読み込み直す' }))
    expect(reloadFields).toHaveBeenCalled()
  })

  it('一覧を読み込んでいる間は仮の表示', () => {
    mocks.hook = hook({ catalogs: null, fieldsPending: true })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByTestId('crm-sf-fields-loading')).toBeInTheDocument()
  })
})

describe('予行', () => {
  it('押すと始める。何も書き換えない旨を添える', async () => {
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByText(/予行では、データは何も変わりません/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '予行を実行' }))
    await waitFor(() => expect(mocks.hook.startDryRun).toHaveBeenCalled())
  })

  it('動いている間は押せず、「調べています」を出す', () => {
    mocks.hook = hook({ running: true, lastRun: { ...doneRun(), state: 'running', counts: {} } })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByRole('button', { name: /予行を実行/ })).toBeDisabled()
    expect(screen.getByTestId('crm-sf-dry-running')).toBeInTheDocument()
  })

  it('心拍が止まったまま残った実行（時間切れ）は、止まったと伝え、押し直せる', () => {
    mocks.hook = hook({ running: false, stale: true, lastRun: { ...doneRun(), state: 'running', counts: {} } })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByRole('button', { name: /予行を実行/ })).toBeEnabled()
    expect(screen.queryByTestId('crm-sf-dry-running')).toBeNull()
    expect(screen.getByTestId('crm-sf-dry-stopped')).toHaveTextContent('途中で止まった')
  })

  it('すでに実行中（already_running）の失敗は、実行中と伝える', async () => {
    mocks.hook = hook({ startDryRun: vi.fn(async () => { throw new Error('already_running') }) })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    fireEvent.click(screen.getByRole('button', { name: '予行を実行' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('実行中')
  })

  it('結果: 作る N・書き換える M（うち CSV）・写せない K・SF の総数', () => {
    mocks.hook = hook({ lastRun: doneRun() })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    const r = screen.getByTestId('crm-sf-dry-result')
    expect(r).toHaveTextContent('作る 3 件')
    expect(r).toHaveTextContent('書き換える 4 件')
    expect(r).toHaveTextContent('うち CSV で取り込んだ行 1 件')
    expect(r).toHaveTextContent('写せない 1 件')
    expect(r).toHaveTextContent('Salesforce の総数 10 件')
  })

  it('2,000 行を超えたら「調べた 2,000 行の結果」と総数を出す', () => {
    const big = { ...obj, sfTotal: 5000, checked: 2000, truncated: true }
    mocks.hook = hook({ lastRun: doneRun({ ...big, byObject: { Account: big } }) })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    const r = screen.getByTestId('crm-sf-dry-result')
    expect(r).toHaveTextContent('調べた 2,000 行の結果')
    expect(r).toHaveTextContent('Salesforce の総数 5,000 件')
  })

  it('担当者の自動対応の件数を出す（メールアドレスは出さない）', () => {
    mocks.hook = hook({ lastRun: doneRun({ users: { matched: 2, unmatchedSf: 1, unmatchedMembers: 3, ambiguous: 1, email: 'a@example.com' } }) })
    const { container } = render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    const r = screen.getByTestId('crm-sf-dry-result')
    expect(r).toHaveTextContent('一致 2 人')
    expect(r).toHaveTextContent('Salesforce だけにいる人 1 人')
    expect(container.textContent).not.toContain('@')
  })

  it('止まった予行は理由を文言で出す。件数は出さない', () => {
    mocks.hook = hook({ lastRun: { ...doneRun(), state: 'stopped', stop_reason: 'needs_reauth', counts: {} } })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByTestId('crm-sf-dry-stopped')).toHaveTextContent('つなぎ直')
    expect(screen.queryByTestId('crm-sf-dry-result')).toBeNull()
  })

  it('field_missing で止まった予行は、見つからない項目の名前を出す', () => {
    mocks.hook = hook({ lastRun: { ...doneRun(), state: 'stopped', stop_reason: 'field_missing', counts: { missingFields: { Account: ['Gone__c'] } } } })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByTestId('crm-sf-dry-stopped')).toHaveTextContent('Gone__c')
  })

  it('設定の保存中は予行を押せない（保存が終わってから）', () => {
    mocks.hook = hook({ saving: true })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByRole('button', { name: '予行を実行' })).toBeDisabled()
    expect(screen.getByTestId('crm-sf-save-blocked')).toHaveTextContent('保存')
  })

  it('直前の保存に失敗しているときは予行を押せず、理由を出す', () => {
    mocks.hook = hook({ saveError: 'forbidden' })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByRole('button', { name: '予行を実行' })).toBeDisabled()
    expect(screen.getByTestId('crm-sf-save-blocked')).toHaveTextContent('保存できていない')
  })

  it('壊れた counts は結果を出さずに案内する', () => {
    mocks.hook = hook({ lastRun: { ...doneRun(), counts: { create: 'x' } } })
    render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.queryByTestId('crm-sf-dry-result')).toBeNull()
    expect(screen.getByTestId('crm-sf-dry-stopped')).toBeInTheDocument()
  })

  it('読み込み中・読み込み失敗の表示', () => {
    mocks.hook = hook({ isPending: true })
    const { rerender } = render(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByTestId('crm-sf-sync-loading')).toBeInTheDocument()
    mocks.hook = hook({ isError: true })
    rerender(<SalesforceSyncSettings spaceId="s" sfOrgId="00D000000000062EAA" />)
    expect(screen.getByTestId('crm-sf-sync-error')).toBeInTheDocument()
  })
})

// ---------------------------------------------------------------------------
// 確定と同期（PR21b）
// ---------------------------------------------------------------------------

const recent = () => new Date(Date.now() - 60 * 1000).toISOString()
const freshDone = (over: Record<string, unknown> = {}) => ({ ...doneRun(), created_at: recent(), ...over })
const approval = (over: Partial<NonNullable<UseSfSyncResult['approval']>> = {}): NonNullable<UseSfSyncResult['approval']> => ({
  state: 'unconfirmed', approvedRunId: null, approvedAt: null, pausedAt: null, intervalMinutes: 15, ...over,
})
const applyRun = (over: Record<string, unknown> = {}) => ({
  id: 'a1', mode: 'apply' as const, state: 'done' as const, heartbeat_at: null, started_at: null, finished_at: '2026-12-13T10:00:00+09:00', stop_reason: null, created_at: 'x',
  counts: { created: 2, updated: 3, unchanged: 10, stale: 0, id_conflict: 0, other_org: 0, invalid: 0, pending_refs: 0 },
  ...over,
})

describe('確定', () => {
  it('終わった予行があり未確定なら、確定のボタンと「取り込んだ項目は TaskApp で書き換えられなくなる」旨を出す。押すとこの予行で確定する', async () => {
    mocks.hook = hook({ lastRun: freshDone(), approval: approval() })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    const box = screen.getByTestId('crm-sf-confirm')
    expect(box.textContent).toContain('15 分ごと')
    expect(box.textContent).toContain('TaskApp では書き換えられなくなります')
    fireEvent.click(within(box).getByRole('button', { name: '確定して同期を始める' }))
    await waitFor(() => expect(mocks.hook.confirm).toHaveBeenCalledWith('r1'))
  })

  it('この予行で確定済みなら、確定のボタンは出さない', () => {
    mocks.hook = hook({ lastRun: freshDone(), approval: approval({ state: 'confirmed', approvedRunId: 'r1' }) })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    expect(screen.queryByTestId('crm-sf-confirm')).toBeNull()
  })

  it('24 時間を過ぎた予行では確定のボタンを出さない', () => {
    mocks.hook = hook({ lastRun: freshDone({ created_at: '2026-01-01T00:00:00+09:00' }), approval: approval() })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    expect(screen.queryByTestId('crm-sf-confirm')).toBeNull()
  })

  it('確定が断られたら理由を出す', async () => {
    mocks.hook = hook({ lastRun: freshDone(), approval: approval(), confirm: vi.fn(async () => { throw new Error('not_confirmable') }) })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    fireEvent.click(screen.getByRole('button', { name: '確定して同期を始める' }))
    expect((await screen.findByRole('alert')).textContent).toContain('予行をもう一度実行してください')
  })

  it('設定の保存中は確定できない', () => {
    mocks.hook = hook({ lastRun: freshDone(), approval: approval(), saving: true })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    expect((screen.getByRole('button', { name: '確定して同期を始める' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('同期の状態と今すぐ同期', () => {
  it('未確定でまだ一度も確定していなければ、予行 → 確定の順を案内する', () => {
    mocks.hook = hook({ approval: approval() })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    expect(screen.getByTestId('crm-sf-sync-state').textContent).toContain('まだ同期していません')
    expect(screen.queryByRole('button', { name: '今すぐ同期' })).toBeNull()
  })

  it('確定済みなら間隔と「設定を変えると止まる」旨を出し、今すぐ同期を押せる', async () => {
    mocks.hook = hook({ approval: approval({ state: 'confirmed', approvedRunId: 'r0', approvedAt: '2026-12-13T09:00:00+09:00', intervalMinutes: 30 }) })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    const state = screen.getByTestId('crm-sf-sync-state')
    expect(state.textContent).toContain('30 分ごと')
    expect(state.textContent).toContain('設定を変えると同期が止まります')
    fireEvent.click(screen.getByRole('button', { name: '今すぐ同期' }))
    await waitFor(() => expect(mocks.hook.startSyncNow).toHaveBeenCalled())
  })

  it('同期が動いている間は今すぐ同期を押せず、「取り込んでいます」を出す', () => {
    mocks.hook = hook({ approval: approval({ state: 'confirmed', approvedRunId: 'r0' }), applyRunning: true, lastApply: applyRun({ state: 'running', counts: {} }) })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    expect((screen.getByRole('button', { name: '今すぐ同期' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('crm-sf-apply-running')).toBeTruthy()
  })

  it('今すぐ同期が実行中で断られたら、同期の言葉で伝える', async () => {
    mocks.hook = hook({ approval: approval({ state: 'confirmed', approvedRunId: 'r0' }), startSyncNow: vi.fn(async () => { throw new Error('already_running') }) })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    fireEvent.click(screen.getByRole('button', { name: '今すぐ同期' }))
    expect((await screen.findByRole('alert')).textContent).toContain('同期がすでに実行中です')
  })

  it('止まっている（paused）ときは、予行と確定のやり直しを案内し、今すぐ同期は出さない', () => {
    mocks.hook = hook({ approval: approval({ state: 'paused', pausedAt: '2026-12-13T10:00:00+09:00' }), lastApply: applyRun({ state: 'stopped', stop_reason: 'safety_valve', counts: { counted: 900, limit: 500 } }) })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    expect(screen.getByTestId('crm-sf-sync-state').textContent).toContain('止まっています')
    expect(screen.queryByRole('button', { name: '今すぐ同期' })).toBeNull()
    expect(screen.getByTestId('crm-sf-apply-stopped').textContent).toContain('一度に書き換える行が多すぎる')
  })
})

describe('最後の同期の結果', () => {
  it('作った・書き換えた・変わらない件数を出す', () => {
    mocks.hook = hook({ approval: approval({ state: 'confirmed', approvedRunId: 'r0' }), lastApply: applyRun() })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    const r = screen.getByTestId('crm-sf-apply-result')
    expect(r.textContent).toContain('作った 2 件')
    expect(r.textContent).toContain('書き換えた 3 件')
    expect(r.textContent).toContain('変わらない 10 件')
  })

  it('次回に回した行・取り込めなかった行があれば件数を添える', () => {
    mocks.hook = hook({
      approval: approval({ state: 'confirmed', approvedRunId: 'r0' }),
      lastApply: applyRun({ counts: { created: 0, updated: 0, unchanged: 0, stale: 1, id_conflict: 2, other_org: 0, invalid: 3, pending_refs: 4, unconvertible: 5 } }),
    })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    const r = screen.getByTestId('crm-sf-apply-result')
    expect(r.textContent).toContain('親の取引先を待っている 4 件')
    expect(r.textContent).toContain('取り込めなかった 10 件')
  })

  it('打ち切られた同期（abandoned）は止まった理由として出す', () => {
    mocks.hook = hook({ approval: approval({ state: 'confirmed', approvedRunId: 'r0' }), lastApply: applyRun({ state: 'abandoned', counts: {} }) })
    render(<SalesforceSyncSettings spaceId="s1" sfOrgId="o1" />)
    expect(screen.getByTestId('crm-sf-apply-stopped').textContent).toContain('打ち切りました')
  })
})
