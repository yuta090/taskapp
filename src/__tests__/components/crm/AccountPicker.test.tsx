import React, { useState } from 'react'
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import { AccountPicker } from '@/components/crm/AccountPicker'

/**
 * 取引先を選ぶ欄。全件（数千件）から、打った文字で絞って 8 件までを出す。
 * 選ぶまでは何も決まらない。アーカイブ済みは出さない。
 */

const ACCOUNTS = [
  { id: 'a1', name: '株式会社アルファ', name_kana: 'アルファ', account_number: '0012', phone: '03-1111-2222', phone_digits: '0311112222', owner_id: null, archived_at: null },
  { id: 'a2', name: 'ベータ商事', name_kana: 'ベータショウジ', account_number: '0013', phone: null, phone_digits: null, owner_id: null, archived_at: null },
  { id: 'a3', name: '昔のガンマ', name_kana: null, account_number: null, phone: null, phone_digits: null, owner_id: null, archived_at: '2026-10-01T00:00:00Z' },
]

function Harness({ initial = null, onChange = vi.fn() }: { initial?: string | null; onChange?: (id: string | null) => void }) {
  const [value, setValue] = useState<string | null>(initial)
  return (
    <AccountPicker
      accounts={ACCOUNTS}
      value={value}
      onChange={(id) => {
        setValue(id)
        onChange(id)
      }}
      ariaLabel="取引先を選ぶ"
    />
  )
}

describe('AccountPicker', () => {
  it('選ばれている取引先の名前を欄に出す', () => {
    render(<Harness initial="a2" />)
    expect(screen.getByRole('combobox', { name: '取引先を選ぶ' })).toHaveValue('ベータ商事')
  })

  it('何も選ばれていなければ空', () => {
    render(<Harness />)
    expect(screen.getByRole('combobox', { name: '取引先を選ぶ' })).toHaveValue('')
  })

  it('文字を打つと候補が出る（名前・フリガナ・番号）。アーカイブ済みは出ない', () => {
    render(<Harness />)
    const box = screen.getByRole('combobox', { name: '取引先を選ぶ' })
    fireEvent.focus(box)
    fireEvent.change(box, { target: { value: 'アルファ' } })
    const list = screen.getByRole('listbox')
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual(['株式会社アルファ'])

    fireEvent.change(box, { target: { value: '0013' } })
    expect(within(screen.getByRole('listbox')).getByRole('option', { name: 'ベータ商事' })).toBeInTheDocument()

    fireEvent.change(box, { target: { value: 'ガンマ' } })
    expect(screen.queryByRole('option')).toBeNull()
    expect(screen.getByText('該当する取引先がありません')).toBeInTheDocument()
  })

  it('候補を押すと選ばれ、候補は閉じる', () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    const box = screen.getByRole('combobox', { name: '取引先を選ぶ' })
    fireEvent.focus(box)
    fireEvent.change(box, { target: { value: 'ベータ' } })
    fireEvent.mouseDown(screen.getByRole('option', { name: 'ベータ商事' }))
    expect(onChange).toHaveBeenCalledWith('a2')
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(box).toHaveValue('ベータ商事')
  })

  it('矢印キーで動かして Enter で選ぶ。Enter は候補が開いているときだけ選択に使う（先頭の候補が既定）', () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    const box = screen.getByRole('combobox', { name: '取引先を選ぶ' })
    fireEvent.focus(box)
    fireEvent.change(box, { target: { value: '商事' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('a2')
  })

  it('何も打たず矢印も使っていないときの Enter は選ばない（外側の「作成」の Enter に渡す）', () => {
    const onChange = vi.fn()
    const outer = vi.fn()
    render(
      <div onKeyDown={(e) => e.key === 'Enter' && outer()}>
        <Harness onChange={onChange} />
      </div>
    )
    const box = screen.getByRole('combobox', { name: '取引先を選ぶ' })
    fireEvent.focus(box)
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onChange).not.toHaveBeenCalled()
    expect(outer).toHaveBeenCalledTimes(1)
  })

  it('矢印キーで選んだあとの Enter は選ぶ（外側には漏らさない）', () => {
    const onChange = vi.fn()
    const outer = vi.fn()
    render(
      <div onKeyDown={(e) => e.key === 'Enter' && outer()}>
        <Harness onChange={onChange} />
      </div>
    )
    const box = screen.getByRole('combobox', { name: '取引先を選ぶ' })
    fireEvent.focus(box)
    fireEvent.keyDown(box, { key: 'ArrowDown' })
    fireEvent.keyDown(box, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('a2')
    expect(outer).not.toHaveBeenCalled()
  })

  it('日本語の変換を確定する Enter では選ばない', () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    const box = screen.getByRole('combobox', { name: '取引先を選ぶ' })
    fireEvent.focus(box)
    fireEvent.change(box, { target: { value: 'ベータ' } })
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('Escape で候補を閉じ、選ばない', () => {
    const onChange = vi.fn()
    render(<Harness onChange={onChange} />)
    const box = screen.getByRole('combobox', { name: '取引先を選ぶ' })
    fireEvent.focus(box)
    fireEvent.change(box, { target: { value: 'ベータ' } })
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('候補は 8 件まで', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...ACCOUNTS[0], id: `x${i}`, name: `会社${i}` }))
    render(<AccountPicker accounts={many} value={null} onChange={() => {}} ariaLabel="取引先を選ぶ" />)
    fireEvent.focus(screen.getByRole('combobox', { name: '取引先を選ぶ' }))
    expect(screen.getAllByRole('option')).toHaveLength(8)
  })

  it('許すときだけ「取引先なし」に戻せる', () => {
    const onChange = vi.fn()
    const { rerender } = render(<AccountPicker accounts={ACCOUNTS} value="a1" onChange={onChange} ariaLabel="取引先を選ぶ" />)
    expect(screen.queryByRole('button', { name: '取引先を外す' })).toBeNull()
    rerender(<AccountPicker accounts={ACCOUNTS} value="a1" onChange={onChange} ariaLabel="取引先を選ぶ" clearable />)
    fireEvent.click(screen.getByRole('button', { name: '取引先を外す' }))
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('選ばれた取引先がアーカイブ済み・一覧に無くても、欄には名前を出す（見つからなければ空）', () => {
    const { rerender } = render(<AccountPicker accounts={ACCOUNTS} value="a3" onChange={() => {}} ariaLabel="取引先を選ぶ" />)
    expect(screen.getByRole('combobox', { name: '取引先を選ぶ' })).toHaveValue('昔のガンマ')
    rerender(<AccountPicker accounts={ACCOUNTS} value="zzz" onChange={() => {}} ariaLabel="取引先を選ぶ" />)
    expect(screen.getByRole('combobox', { name: '取引先を選ぶ' })).toHaveValue('')
  })
})
