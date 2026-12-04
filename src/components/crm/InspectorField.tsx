'use client'

import { useState } from 'react'

export const INPUT_CLASS =
  'w-full h-8 px-2 text-[13px] text-gray-900 bg-surface border border-gray-200 rounded-md hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500'
export const LABEL_CLASS = 'block text-[11px] font-medium text-gray-500 mb-1'

/** 編集できる人には入力欄、見るだけの人には文字で値を見せる 1 項目 */
export function Field({
  label,
  value,
  canEdit,
  onCommit,
  required = false,
  multiline = false,
  validate,
}: {
  label: string
  value: string
  canEdit: boolean
  /** 変わったときだけ呼ぶ（空は '' で来る） */
  onCommit: (next: string) => void
  required?: boolean
  multiline?: boolean
  /** エラーの文言を返す（問題が無ければ null） */
  validate?: (next: string) => string | null
}) {
  const [draft, setDraft] = useState(value)
  const [error, setError] = useState<string | null>(null)

  // 別の人の更新や保存の結果で値が変わったら、入力欄もそれに追いつく（描画中に直す定石。effect は使わない）
  const [seenValue, setSeenValue] = useState(value)
  if (seenValue !== value) {
    setSeenValue(value)
    setDraft(value)
    setError(null)
  }

  if (!canEdit) {
    return (
      <div>
        <span className={LABEL_CLASS}>{label}</span>
        <p className="text-[13px] text-gray-900 whitespace-pre-wrap break-words min-h-5">
          {value !== '' ? value : <span className="text-gray-400">未入力</span>}
        </p>
      </div>
    )
  }

  const commit = () => {
    const next = draft.trim()
    if (required && next === '') {
      setDraft(value)
      setError(null)
      return
    }
    if (next === value) {
      setDraft(value)
      setError(null)
      return
    }
    const message = validate?.(next) ?? null
    if (message) {
      setError(message)
      return
    }
    setError(null)
    setDraft(next)
    onCommit(next)
  }

  return (
    <div>
      <label className={LABEL_CLASS}>
        {label}
        {multiline ? (
          <textarea
            aria-label={label}
            value={draft}
            rows={4}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            className="mt-1 w-full px-2 py-1.5 text-[13px] text-gray-900 bg-surface border border-gray-200 rounded-md hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500 font-normal"
          />
        ) : (
          <input
            type="text"
            aria-label={label}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              // 日本語の変換の確定の Enter では確定しない
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit()
            }}
            className={`mt-1 ${INPUT_CLASS} font-normal`}
          />
        )}
      </label>
      {error && <p className="mt-1 text-[11px] text-red-600">{error}</p>}
    </div>
  )
}
