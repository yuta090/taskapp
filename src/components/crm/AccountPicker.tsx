'use client'

import { forwardRef, useId, useMemo, useState } from 'react'
import { X as XIcon } from '@phosphor-icons/react'
import { filterAccounts, type AccountSearchRow } from '@/lib/crm/accountSearch'

/** 候補に出す最大件数。数千件の取引先を全部は描かない */
const MAX_OPTIONS = 8

interface AccountPickerProps {
  /** 取引先の全件（手元のキャッシュ）。候補はここから絞る */
  accounts: ReadonlyArray<AccountSearchRow>
  value: string | null
  onChange: (accountId: string | null) => void
  ariaLabel: string
  placeholder?: string
  /** 「取引先なし」に戻せるようにする（SF では取引先は空でもよい） */
  clearable?: boolean
  className?: string
}

const BASE_CLASS =
  'w-full h-8 px-2 text-[13px] text-gray-900 bg-surface border border-gray-200 rounded-md hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500'

/**
 * 取引先を選ぶ欄（入力で絞る候補つき）。選ぶまでは何も決まらず、通信もしない。
 * 候補はアーカイブ済みを除いた手元の全件から、名前・フリガナ・番号・電話で絞った先頭 8 件。
 */
export const AccountPicker = forwardRef<HTMLInputElement, AccountPickerProps>(function AccountPicker(
  { accounts, value, onChange, ariaLabel, placeholder = '取引先を検索', clearable = false, className },
  ref
) {
  const listId = useId()
  const [editing, setEditing] = useState(false)
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [active, setActive] = useState(0)
  // 矢印キーで候補を選んだか。何も打たず選んでもいないときの Enter は、外側の「作成」に渡す（先頭を勝手に選ばない）
  const [navigated, setNavigated] = useState(false)

  const selectedName = useMemo(
    () => (value ? (accounts.find((a) => a.id === value)?.name ?? '') : ''),
    [accounts, value]
  )

  const options = useMemo(() => {
    if (!open) return []
    return filterAccounts(accounts, { ownerFilter: 'all', meId: null, query: text, showArchived: false }).slice(0, MAX_OPTIONS)
  }, [accounts, open, text])

  const pick = (id: string) => {
    onChange(id)
    setOpen(false)
    setEditing(false)
    setText('')
    setNavigated(false)
  }

  return (
    <div className={`relative ${className ?? ''}`}>
      <input
        ref={ref}
        type="text"
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        placeholder={selectedName !== '' && editing ? selectedName : placeholder}
        value={editing ? text : selectedName}
        onFocus={() => {
          setEditing(true)
          setOpen(true)
          setText('')
          setActive(0)
          setNavigated(false)
        }}
        onBlur={() => {
          setEditing(false)
          setOpen(false)
        }}
        onChange={(e) => {
          setText(e.target.value)
          setOpen(true)
          setActive(0)
        }}
        onKeyDown={(e) => {
          // 日本語の変換を確定する Enter は選択に使わない
          if (e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setOpen(true)
            setNavigated(true)
            setActive((i) => Math.min(i + 1, Math.max(options.length - 1, 0)))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setNavigated(true)
            setActive((i) => Math.max(i - 1, 0))
          } else if (e.key === 'Enter' && open && options[active] && (text.trim() !== '' || navigated)) {
            // 文字を打った（または矢印で選んだ）あとの Enter は選ぶだけ（外側の「作成」の Enter に漏らさない）
            e.preventDefault()
            e.stopPropagation()
            pick(options[active].id)
          } else if (e.key === 'Escape' && open) {
            e.preventDefault()
            e.stopPropagation()
            setOpen(false)
          }
        }}
        className={`${BASE_CLASS} ${clearable && value ? 'pr-7' : ''}`}
      />
      {clearable && value && (
        <button
          type="button"
          aria-label="取引先を外す"
          onClick={() => onChange(null)}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
        >
          <XIcon className="text-xs" />
        </button>
      )}
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label={`${ariaLabel}の候補`}
          className="absolute z-20 left-0 right-0 mt-1 max-h-64 overflow-y-auto rounded-md border border-gray-200 bg-surface shadow-popover py-1"
        >
          {options.length === 0 ? (
            <li className="px-3 py-2 text-xs text-gray-500">該当する取引先がありません</li>
          ) : (
            options.map((a, i) => (
              <li
                key={a.id}
                role="option"
                aria-selected={a.id === value}
                // フォーカスを外さずに選ぶ（blur で候補が閉じる前に選択を受ける）
                onMouseDown={(e) => {
                  e.preventDefault()
                  pick(a.id)
                }}
                onMouseEnter={() => setActive(i)}
                className={`px-3 py-1.5 text-[13px] text-gray-900 cursor-pointer truncate ${i === active ? 'bg-gray-100' : 'hover:bg-gray-50'}`}
              >
                {a.name}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  )
})
