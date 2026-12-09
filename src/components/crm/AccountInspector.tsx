'use client'

import { useState } from 'react'
import { Plus, X as XIcon } from '@phosphor-icons/react'
import { AccountProjectsSection, type AccountProjectsSectionData } from '@/components/crm/AccountProjectsSection'
import { ActivitySection, type ActivitySectionData } from '@/components/crm/ActivitySection'
import { CustomFieldsSection, type CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import { Field, INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import { formatAmountYen } from '@/lib/crm/opportunityFields'
import type { CrmAccount, CrmAccountUpdate, CrmContact, CrmOpportunity } from '@/types/database'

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
  /** この取引先の責任者（手元の全件から、呼び出し側が絞って渡す。取引先ごとに取りに行かない） */
  contacts?: readonly CrmContact[]
  /** 責任者の行を押したとき */
  onOpenContact?: (contactId: string) => void
  /** 「＋」で姓を入れて作る。作る責任者は、この取引先の責任者になる */
  onCreateContact?: (lastName: string) => Promise<void> | void
  /** この取引先の商談（手元の全件から、呼び出し側が絞って渡す。取引先ごとに取りに行かない） */
  opportunities?: readonly CrmOpportunity[]
  /** フェーズの api_name → 表示名（商談の行に出す）。無ければ api_name のまま出す */
  stageLabels?: ReadonlyMap<string, string>
  /** 商談の行を押したとき */
  onOpenOpportunity?: (opportunityId: string) => void
  /** 「＋」で商談名を入れて作る。作る商談は、この取引先の商談になる */
  onCreateOpportunity?: (name: string) => Promise<void> | void
  /** プロジェクト（この取引先に結んだ、同じ組織の別の space）の節。渡さなければ出さない */
  projectsSection?: AccountProjectsSectionData
  /** 活動（ToDo）の節。渡さなければ出さない */
  activitySection?: ActivitySectionData
  /** その他の項目（カスタム項目）の節。渡さなければ出さない */
  customFieldsSection?: CustomFieldsSectionData
  /** 別の画面（責任者・商談の Inspector）から開いたときの戻り先 */
  back?: { label: string; onBack: () => void }
}

const NO_CONTACTS: readonly CrmContact[] = []
const NO_OPPORTUNITIES: readonly CrmOpportunity[] = []
const NO_STAGE_LABELS: ReadonlyMap<string, string> = new Map()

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

/**
 * 取引先の Inspector（右の 400px）。基本情報をその場で直す（保存ボタンは無く、外れたら保存）。
 * 関連は責任者・商談の節（ToDo は後の PR で足す）。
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
  contacts = NO_CONTACTS,
  onOpenContact,
  onCreateContact,
  opportunities = NO_OPPORTUNITIES,
  stageLabels = NO_STAGE_LABELS,
  onOpenOpportunity,
  onCreateOpportunity,
  projectsSection,
  activitySection,
  customFieldsSection,
  back,
}: AccountInspectorProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [addingContact, setAddingContact] = useState(false)
  const [contactDraft, setContactDraft] = useState('')
  const [addingOpportunity, setAddingOpportunity] = useState(false)
  const [opportunityDraft, setOpportunityDraft] = useState('')

  const submitContact = () => {
    const lastName = contactDraft.trim()
    if (lastName === '' || !onCreateContact) return
    setContactDraft('')
    setAddingContact(false)
    void onCreateContact(lastName)
  }

  const submitOpportunity = () => {
    const name = opportunityDraft.trim()
    if (name === '' || !onCreateOpportunity) return
    setOpportunityDraft('')
    setAddingOpportunity(false)
    void onCreateOpportunity(name)
  }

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
        <span className="text-xs text-gray-500 flex-shrink-0">取引先</span>
        <h2 className="flex-1 min-w-0 truncate text-sm font-semibold text-gray-900">{account.name}</h2>
        {account.archived_at && (
          <span className="text-2xs text-gray-500 border border-gray-200 rounded px-1.5 py-0.5 flex-shrink-0">アーカイブ済み</span>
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
              <p className="text-sm text-gray-900 min-h-5">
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

        <section aria-label="責任者" className="space-y-2">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold text-gray-700">{`責任者 (${contacts.length})`}</h3>
            {canEdit && onCreateContact && (
              <button
                type="button"
                aria-label="責任者を追加"
                onClick={() => setAddingContact(true)}
                className="ml-auto p-1 rounded text-gray-500 hover:text-gray-900 hover:bg-gray-100 transition-colors"
              >
                <Plus />
              </button>
            )}
          </div>
          {addingContact && (
            <input
              type="text"
              autoFocus
              aria-label="責任者の姓"
              placeholder="姓を入力して Enter"
              value={contactDraft}
              onChange={(e) => setContactDraft(e.target.value)}
              onKeyDown={(e) => {
                // 日本語の変換を確定する Enter では作らない
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  submitContact()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setAddingContact(false)
                  setContactDraft('')
                }
              }}
              className={`${INPUT_CLASS} border-dashed`}
            />
          )}
          {contacts.length === 0 ? (
            <p className="text-xs text-gray-400">責任者はまだいません</p>
          ) : (
            <ul className="-mx-2">
              {contacts.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => onOpenContact?.(c.id)}
                    className="w-full flex items-center gap-3 px-2 py-1.5 rounded-md text-left text-sm hover:bg-gray-50 transition-colors"
                  >
                    <span className="text-gray-900 truncate">{c.name}</span>
                    <span className="ml-auto text-xs text-gray-500 truncate flex-shrink-0 max-w-[40%]">{c.title ?? ''}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section aria-label="商談" className="space-y-2">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold text-gray-700">{`商談 (${opportunities.length})`}</h3>
            {canEdit && onCreateOpportunity && (
              <button
                type="button"
                aria-label="商談を追加"
                onClick={() => setAddingOpportunity(true)}
                className="ml-auto p-1 rounded text-gray-500 hover:text-gray-900 hover:bg-gray-100 transition-colors"
              >
                <Plus />
              </button>
            )}
          </div>
          {addingOpportunity && (
            <input
              type="text"
              autoFocus
              aria-label="商談名"
              placeholder="商談名を入力して Enter"
              value={opportunityDraft}
              onChange={(e) => setOpportunityDraft(e.target.value)}
              onKeyDown={(e) => {
                // 日本語の変換を確定する Enter では作らない
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  submitOpportunity()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setAddingOpportunity(false)
                  setOpportunityDraft('')
                }
              }}
              className={`${INPUT_CLASS} border-dashed`}
            />
          )}
          {opportunities.length === 0 ? (
            <p className="text-xs text-gray-400">商談はまだありません</p>
          ) : (
            <ul className="-mx-2">
              {opportunities.map((o) => (
                <li key={o.id}>
                  <button
                    type="button"
                    onClick={() => onOpenOpportunity?.(o.id)}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left text-sm hover:bg-gray-50 transition-colors"
                  >
                    <span className="text-gray-900 truncate min-w-0">{o.name}</span>
                    <span className="ml-auto flex-shrink-0 text-2xs text-gray-600 border border-gray-200 rounded px-1.5 py-0.5 whitespace-nowrap">
                      {stageLabels.get(o.stage_name) ?? o.stage_name}
                    </span>
                    <span className="flex-shrink-0 w-24 text-right text-xs text-gray-500 tabular-nums truncate">
                      {formatAmountYen(o.amount)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {projectsSection && <AccountProjectsSection {...projectsSection} canEdit={canEdit} />}

        {customFieldsSection && <CustomFieldsSection {...customFieldsSection} canEdit={canEdit} />}

        {activitySection && <ActivitySection {...activitySection} canEdit={canEdit} />}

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
              <div className="rounded-md border border-red-100 bg-red-50 px-3 py-2">
                {opportunities.length > 0 ? (
                  <p className="text-xs text-gray-700">
                    商談が {opportunities.length} 件あるため削除できません。先に商談を消すか、別の取引先へ付け替えてください。使わなくなっただけなら、アーカイブにしてください。
                  </p>
                ) : (
                  <p className="text-xs text-gray-700">
                    この取引先を削除します。{contacts.length > 0 && `責任者 ${contacts.length} 人も一緒に消えます。`}元に戻せません。使わなくなっただけなら、アーカイブにしてください。
                  </p>
                )}
                <div className="mt-2 flex items-center gap-2">
                  {opportunities.length === 0 && (
                    <button
                      type="button"
                      onClick={() => void onDelete()}
                      className="h-7 rounded-md px-2.5 text-xs font-medium bg-red-600 text-white hover:bg-red-500 transition-colors"
                    >
                      削除する
                    </button>
                  )}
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
