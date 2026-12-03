'use client'

import { useState } from 'react'
import { X as XIcon } from '@phosphor-icons/react'
import type { CrmAccount, CrmAccountUpdate } from '@/types/database'

export interface AccountOwnerOption {
  id: string
  name: string
}

interface AccountInspectorProps {
  account: CrmAccount
  /** 担当にできる人（営業のチェックがある社内の人） */
  owners: readonly AccountOwnerOption[]
  /** 編集できる人（チェックの「編集」あり） */
  canEdit: boolean
  /** 消せる人（付けられる人で、編集もできる人） */
  canDelete: boolean
  onUpdate: (patch: CrmAccountUpdate) => Promise<void> | void
  onArchive: (archived: boolean) => Promise<void> | void
  onDelete: () => Promise<void> | void
  onClose: () => void
}

const INPUT_CLASS =
  'w-full h-8 px-2 text-[13px] text-gray-900 bg-surface border border-gray-200 rounded-md hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500'
const LABEL_CLASS = 'block text-[11px] font-medium text-gray-500 mb-1'
const CORPORATE_NUMBER_PATTERN = /^[0-9]{13}$/

type TextField =
  | 'name'
  | 'name_kana'
  | 'phone'
  | 'type'
  | 'industry'
  | 'corporate_number'
  | 'website'
  | 'billing_postal_code'
  | 'billing_state'
  | 'billing_city'
  | 'billing_street'
  | 'description'

/** 編集できる人には入力欄、見るだけの人には文字で値を見せる 1 項目 */
function Field({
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

/**
 * 取引先の Inspector（右の 400px）。基本情報をその場で直す（保存ボタンは無く、外れたら保存）。
 * 関連（責任者・商談・ToDo）は後の PR で足す。
 * 取引先が切り替わったときの入力・削除確認の状態は、呼び出し側が key={account.id} で作り直して捨てる。
 */
export function AccountInspector({
  account,
  owners,
  canEdit,
  canDelete,
  onUpdate,
  onArchive,
  onDelete,
  onClose,
}: AccountInspectorProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  const text = (field: TextField, label: string, opts: { required?: boolean; multiline?: boolean; validate?: (v: string) => string | null } = {}) => (
    <Field
      label={label}
      value={(account[field] as string | null) ?? ''}
      canEdit={canEdit}
      required={opts.required}
      multiline={opts.multiline}
      validate={opts.validate}
      onCommit={(next) => {
        // 説明は NOT NULL なので空文字のまま、ほかの空は null にする
        const stored = field === 'description' ? next : next === '' ? null : next
        void onUpdate({ [field]: stored } as CrmAccountUpdate)
      }}
    />
  )

  const ownerKnown = account.owner_id == null || owners.some((o) => o.id === account.owner_id)
  const ownerName =
    account.owner_id == null
      ? ''
      : (owners.find((o) => o.id === account.owner_id)?.name ?? '（確認できない人）')

  return (
    <div className="h-full flex flex-col bg-surface" data-testid="crm-account-inspector">
      <div className="h-12 flex items-center gap-2 px-4 border-b border-gray-100 flex-shrink-0">
        <span className="text-xs text-gray-500 flex-shrink-0">取引先</span>
        <h2 className="flex-1 min-w-0 truncate text-sm font-semibold text-gray-900">{account.name}</h2>
        {account.archived_at && (
          <span className="text-[11px] text-gray-500 border border-gray-200 rounded px-1.5 py-0.5 flex-shrink-0">アーカイブ済み</span>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="閉じる"
          className="p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors flex-shrink-0"
        >
          <XIcon />
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-4">
        <section aria-label="基本情報" className="space-y-3">
          <h3 className="text-xs font-semibold text-gray-700">基本情報</h3>
          {text('name', '取引先名', { required: true })}
          {text('name_kana', 'フリガナ')}
          {text('phone', '電話')}
          {canEdit ? (
            <div>
              <label className={LABEL_CLASS}>
                担当
                <select
                  aria-label="担当"
                  value={account.owner_id ?? ''}
                  onChange={(e) => void onUpdate({ owner_id: e.target.value === '' ? null : e.target.value })}
                  className={`mt-1 ${INPUT_CLASS} font-normal`}
                >
                  <option value="">未設定</option>
                  {!ownerKnown && account.owner_id && <option value={account.owner_id}>（確認できない人）</option>}
                  {owners.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : (
            <div>
              <span className={LABEL_CLASS}>担当</span>
              <p className="text-[13px] text-gray-900 min-h-5">
                {ownerName !== '' ? ownerName : <span className="text-gray-400">未設定</span>}
              </p>
            </div>
          )}
          {text('type', '種別')}
          {text('industry', '業種')}
          {text('corporate_number', '法人番号', {
            validate: (v) => (v === '' || CORPORATE_NUMBER_PATTERN.test(v) ? null : '法人番号は 13 桁の数字で入力してください'),
          })}
          {text('website', 'Web サイト')}
        </section>

        <section aria-label="住所" className="space-y-3">
          <h3 className="text-xs font-semibold text-gray-700">住所</h3>
          {text('billing_postal_code', '郵便番号')}
          {text('billing_state', '都道府県')}
          {text('billing_city', '市区町村')}
          {text('billing_street', '番地・建物')}
        </section>

        <section className="space-y-3">
          {text('description', '説明', { multiline: true })}
        </section>

        {canEdit && (
          <section aria-label="操作" className="pt-2 border-t border-gray-100 space-y-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void onArchive(!account.archived_at)}
                className="h-8 rounded-md px-3 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors"
              >
                {account.archived_at ? 'アーカイブを解除' : 'アーカイブ'}
              </button>
              {canDelete && !confirmingDelete && (
                <button
                  type="button"
                  onClick={() => setConfirmingDelete(true)}
                  className="h-8 rounded-md px-3 text-xs font-medium bg-surface text-red-600 border border-gray-200 hover:bg-red-50 transition-colors"
                >
                  削除
                </button>
              )}
            </div>
            {canDelete && confirmingDelete && (
              <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2">
                <p className="text-xs text-gray-700">この取引先を削除します。元に戻せません。使わなくなっただけなら、アーカイブにしてください。</p>
                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void onDelete()}
                    className="h-7 rounded-md px-2.5 text-xs font-medium bg-red-600 text-white hover:bg-red-500 transition-colors"
                  >
                    削除する
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmingDelete(false)}
                    className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors"
                  >
                    やめる
                  </button>
                </div>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
