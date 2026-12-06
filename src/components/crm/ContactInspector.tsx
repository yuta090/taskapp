'use client'

import { useState } from 'react'
import { X as XIcon } from '@phosphor-icons/react'
import { AccountPicker } from '@/components/crm/AccountPicker'
import { ActivitySection, type ActivitySectionData } from '@/components/crm/ActivitySection'
import { CustomFieldsSection, type CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import { Field, INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import type { AccountSearchRow } from '@/lib/crm/accountSearch'
import type { CrmContact, CrmContactUpdate } from '@/types/database'

export interface ContactBack {
  /** 戻り先の名前（「← 株式会社A」の「株式会社A」） */
  label: string
  onBack: () => void
}

interface ContactInspectorProps {
  contact: CrmContact
  /** 取引先の全件（名前の表示と、取引先の選び直しの候補） */
  accounts: ReadonlyArray<AccountSearchRow>
  /** 担当にできる人（営業のチェックがある社内の人） */
  owners: ReadonlyArray<{ id: string; name: string }>
  /** 編集できる人（チェックの「編集」あり）。責任者は編集できる人なら消せる */
  canEdit: boolean
  onUpdate: (patch: CrmContactUpdate) => Promise<void> | void
  onDelete: () => Promise<void> | void
  onClose: () => void
  /** 取引先の名前を押したとき */
  onOpenAccount: (accountId: string) => void
  /** 活動（ToDo）の節。渡さなければ出さない */
  activitySection?: ActivitySectionData
  /** その他の項目（カスタム項目）の節。渡さなければ出さない */
  customFieldsSection?: CustomFieldsSectionData
  /** 別の画面（取引先の Inspector）から開いたときの戻り先 */
  back?: ContactBack
}

type TextField =
  | 'last_name'
  | 'first_name'
  | 'last_name_kana'
  | 'first_name_kana'
  | 'title'
  | 'department'
  | 'email'
  | 'phone'
  | 'mobile_phone'
  | 'lead_source'
  | 'description'

// 厳密な検証はしない。空白や @ が無いなど、明らかな打ち間違いだけを止める
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * 責任者の Inspector（右の 400px）。項目をその場で直す（保存ボタンは無く、外れたら保存）。
 * 責任者が切り替わったときの入力・削除確認の状態は、呼び出し側が key={contact.id} で作り直して捨てる。
 */
export function ContactInspector({
  contact,
  accounts,
  owners,
  canEdit,
  onUpdate,
  onDelete,
  onClose,
  onOpenAccount,
  activitySection,
  customFieldsSection,
  back,
}: ContactInspectorProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  const text = (
    field: TextField,
    label: string,
    opts: { required?: boolean; multiline?: boolean; validate?: (v: string) => string | null } = {}
  ) => (
    <Field
      label={label}
      value={(contact[field] as string | null) ?? ''}
      canEdit={canEdit}
      required={opts.required}
      multiline={opts.multiline}
      validate={opts.validate}
      onCommit={(next) => {
        // 説明は NOT NULL なので空文字のまま、ほかの空は null にする
        const stored = field === 'description' ? next : next === '' ? null : next
        void onUpdate({ [field]: stored } as CrmContactUpdate)
      }}
    />
  )

  const account = contact.account_id ? accounts.find((a) => a.id === contact.account_id) : undefined
  const ownerKnown = contact.owner_id == null || owners.some((o) => o.id === contact.owner_id)
  const ownerName =
    contact.owner_id == null ? '' : (owners.find((o) => o.id === contact.owner_id)?.name ?? '（確認できない人）')

  return (
    <div className="h-full flex flex-col bg-surface" data-testid="crm-contact-inspector">
      {back && (
        <div className="px-4 pt-2 flex-shrink-0">
          <button
            type="button"
            onClick={back.onBack}
            className="text-xs text-indigo-ink hover:underline underline-offset-2 transition-colors"
          >
            {`← ${back.label}`}
          </button>
        </div>
      )}
      <div className="h-12 flex items-center gap-2 px-4 border-b border-gray-100 flex-shrink-0">
        <span className="text-xs text-gray-500 flex-shrink-0">責任者</span>
        <h2 className="flex-1 min-w-0 truncate text-sm font-semibold text-gray-900">{contact.name}</h2>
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
          <div className="grid grid-cols-2 gap-3">
            {text('last_name', '姓', { required: true })}
            {text('first_name', '名')}
            {text('last_name_kana', '姓（フリガナ）')}
            {text('first_name_kana', '名（フリガナ）')}
          </div>

          <div>
            <span className={LABEL_CLASS}>取引先</span>
            {account ? (
              <button
                type="button"
                onClick={() => onOpenAccount(account.id)}
                className="text-sm text-indigo-ink hover:underline underline-offset-2 text-left break-words"
              >
                {account.name}
              </button>
            ) : (
              <p className="text-sm text-gray-400">取引先なし</p>
            )}
            {canEdit && (
              <AccountPicker
                className="mt-1.5"
                accounts={accounts}
                value={contact.account_id}
                onChange={(id) => void onUpdate({ account_id: id })}
                ariaLabel="取引先を変える"
                placeholder="取引先を変える"
              />
            )}
          </div>

          {text('title', '役職')}
          {text('department', '部署')}
          {text('email', 'メール', {
            validate: (v) => (v === '' || EMAIL_PATTERN.test(v) ? null : 'メールアドレスの形で入力してください'),
          })}
          {text('phone', '電話')}
          {text('mobile_phone', '携帯')}
          {canEdit ? (
            <div>
              <label className={LABEL_CLASS}>
                担当
                <select
                  aria-label="担当"
                  value={contact.owner_id ?? ''}
                  onChange={(e) => void onUpdate({ owner_id: e.target.value === '' ? null : e.target.value })}
                  className={`mt-1 ${INPUT_CLASS} font-normal`}
                >
                  <option value="">未設定</option>
                  {!ownerKnown && contact.owner_id && <option value={contact.owner_id}>（確認できない人）</option>}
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
              <p className="text-sm text-gray-900 min-h-5">
                {ownerName !== '' ? ownerName : <span className="text-gray-400">未設定</span>}
              </p>
            </div>
          )}
          {text('lead_source', 'リードソース')}
        </section>

        <section className="space-y-3">{text('description', '説明', { multiline: true })}</section>

        {customFieldsSection && <CustomFieldsSection {...customFieldsSection} canEdit={canEdit} />}

        {activitySection && <ActivitySection {...activitySection} canEdit={canEdit} />}

        {canEdit && (
          <section aria-label="操作" className="pt-2 border-t border-gray-100 space-y-2">
            {!confirmingDelete && (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                className="h-8 rounded-md px-3 text-xs font-medium bg-surface text-red-600 border border-gray-200 hover:bg-red-50 transition-colors"
              >
                削除
              </button>
            )}
            {confirmingDelete && (
              <div className="rounded-md border border-red-100 bg-red-50 px-3 py-2">
                <p className="text-xs text-gray-700">この責任者を削除します。元に戻せません。</p>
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
