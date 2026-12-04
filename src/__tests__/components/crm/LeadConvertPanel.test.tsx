import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { LeadConvertPanel } from '@/components/crm/LeadConvertPanel'

/**
 * 取引の開始のパネル（リードの Inspector の中。モーダルは使わない）。
 * 取引先は「新しく作る（既定は会社名）」か「既存」。商談は既定で作る（名前の既定は「会社名-」）。
 */

const accounts = [
  { id: 'a1', name: '株式会社アルファ', name_kana: null, account_number: null, phone: null, phone_digits: null, owner_id: null, archived_at: null },
  { id: 'a2', name: 'ベータ商事', name_kana: null, account_number: null, phone: null, phone_digits: null, owner_id: null, archived_at: null },
]
const archivedAccount = { id: 'a3', name: 'ガンマ（アーカイブ済み）', name_kana: null, account_number: null, phone: null, phone_digits: null, owner_id: null, archived_at: '2026-11-30T00:00:00Z' }
const owners = [
  { id: 'u-me', name: '田中' },
  { id: 'u-yamada', name: '山田' },
]
const handlers = { onConvert: vi.fn(), onCancel: vi.fn() }

function setup(over: Partial<React.ComponentProps<typeof LeadConvertPanel>> = {}) {
  return render(
    <LeadConvertPanel company="株式会社C" accounts={accounts} owners={owners} defaultOwnerId="u-yamada" {...handlers} {...over} />
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  handlers.onConvert.mockResolvedValue(true)
})

describe('LeadConvertPanel', () => {
  it('既定は「新しく作る」（取引先名は会社名）・商談を作る（名前は「会社名-」）・担当は渡された人', () => {
    setup()
    expect(screen.getByRole('radio', { name: '新しく作る' })).toBeChecked()
    expect(screen.getByLabelText('取引先名')).toHaveValue('株式会社C')
    expect(screen.getByRole('checkbox', { name: '商談を作る' })).toBeChecked()
    expect(screen.getByLabelText('商談名')).toHaveValue('株式会社C-')
    expect(screen.getByLabelText('担当')).toHaveValue('u-yamada')
  })

  it('そのまま「取引を開始」を押すと、既定の入力で渡す', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    await waitFor(() => expect(handlers.onConvert).toHaveBeenCalledTimes(1))
    expect(handlers.onConvert).toHaveBeenCalledWith({
      accountId: null,
      accountName: '株式会社C',
      createOpportunity: true,
      opportunityName: '株式会社C-',
      ownerId: 'u-yamada',
    })
  })

  it('取引先名・商談名・担当を変えて渡せる', async () => {
    setup()
    fireEvent.change(screen.getByLabelText('取引先名'), { target: { value: 'シー株式会社' } })
    fireEvent.change(screen.getByLabelText('商談名'), { target: { value: 'シー様 導入' } })
    fireEvent.change(screen.getByLabelText('担当'), { target: { value: 'u-me' } })
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    await waitFor(() => expect(handlers.onConvert).toHaveBeenCalled())
    expect(handlers.onConvert).toHaveBeenCalledWith({
      accountId: null,
      accountName: 'シー株式会社',
      createOpportunity: true,
      opportunityName: 'シー様 導入',
      ownerId: 'u-me',
    })
  })

  it('「既存」を選ぶと取引先を検索して選ぶ。選ぶまでは開始できない', async () => {
    setup()
    fireEvent.click(screen.getByRole('radio', { name: '既存の取引先に入れる' }))
    expect(screen.queryByLabelText('取引先名')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '取引を開始' })).toBeDisabled()
    const picker = screen.getByRole('combobox', { name: '既存の取引先' })
    fireEvent.focus(picker)
    fireEvent.mouseDown(screen.getByRole('option', { name: 'ベータ商事' }))
    expect(screen.getByRole('button', { name: '取引を開始' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    await waitFor(() => expect(handlers.onConvert).toHaveBeenCalled())
    expect(handlers.onConvert).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'a2', accountName: null }))
  })

  it('「既存」の候補に、アーカイブ済みの取引先は出さない', () => {
    setup({ accounts: [...accounts, archivedAccount] })
    fireEvent.click(screen.getByRole('radio', { name: '既存の取引先に入れる' }))
    fireEvent.focus(screen.getByRole('combobox', { name: '既存の取引先' }))
    expect(screen.getByRole('option', { name: 'ベータ商事' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /ガンマ/ })).not.toBeInTheDocument()
  })

  it('「商談を作る」を外すと商談名の欄が消え、商談なしで渡す', async () => {
    setup()
    fireEvent.click(screen.getByRole('checkbox', { name: '商談を作る' }))
    expect(screen.queryByLabelText('商談名')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取引を開始' }))
    await waitFor(() => expect(handlers.onConvert).toHaveBeenCalled())
    expect(handlers.onConvert).toHaveBeenCalledWith(expect.objectContaining({ createOpportunity: false, opportunityName: null }))
  })

  it('取引先名を空にすると開始できない（新しく作るとき）', () => {
    setup()
    fireEvent.change(screen.getByLabelText('取引先名'), { target: { value: '  ' } })
    expect(screen.getByRole('button', { name: '取引を開始' })).toBeDisabled()
  })

  it('通信中は押し直せない（二重に開始しない）。失敗で返ったら押せるように戻る', async () => {
    let finish: (ok: boolean) => void = () => {}
    handlers.onConvert.mockImplementation(() => new Promise<boolean>((resolve) => { finish = resolve }))
    setup()
    const button = screen.getByRole('button', { name: '取引を開始' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(handlers.onConvert).toHaveBeenCalledTimes(1)
    expect(button).toBeDisabled()
    finish(false)
    await waitFor(() => expect(button).toBeEnabled())
  })

  it('担当の既定が選べる人にいなければ未設定。「やめる」で閉じる', () => {
    setup({ defaultOwnerId: null })
    expect(screen.getByLabelText('担当')).toHaveValue('')
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(handlers.onCancel).toHaveBeenCalledTimes(1)
  })
})
