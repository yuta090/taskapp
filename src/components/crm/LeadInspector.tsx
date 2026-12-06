'use client'

import { useState } from 'react'
import { X as XIcon } from '@phosphor-icons/react'
import { LeadConvertPanel } from '@/components/crm/LeadConvertPanel'
import { CustomFieldsSection, type CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import { Field, INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import type { AccountSearchRow } from '@/lib/crm/accountSearch'
import { switchableLeadStatuses } from '@/lib/crm/leadFields'
import type { ConvertLeadInput } from '@/lib/hooks/useCrmLeads'
import type { CrmLead, CrmLeadStatus, CrmLeadUpdate } from '@/types/database'

export interface LeadBack {
  /** 戻り先の名前（「← 株式会社A」の「株式会社A」） */
  label: string
  onBack: () => void
}

interface LeadInspectorProps {
  lead: CrmLead
  /** リード状況の全件（手で選べるのは取引開始済みを除いたもの） */
  statuses: ReadonlyArray<CrmLeadStatus>
  /** 取引先の全件（「既存の取引先に入れる」の候補） */
  accounts: ReadonlyArray<AccountSearchRow>
  /** 担当にできる人（営業のチェックがある社内の人） */
  owners: ReadonlyArray<{ id: string; name: string }>
  /** 自分（取引の開始の担当の既定） */
  meId: string | null
  /** 編集できる人（チェックの「編集」あり）。取引開始済みのリードは編集できる人でも読むだけ */
  canEdit: boolean
  /** 削除できる人（編集できて、かつ管理者） */
  canDelete: boolean
  onUpdate: (patch: CrmLeadUpdate) => Promise<void> | void
  /** 取引を開始する。成功したら true（通知は呼び出し側が出す） */
  onConvert: (input: ConvertLeadInput) => Promise<boolean>
  onDelete: () => Promise<void> | void
  onClose: () => void
  /** 取引開始済みのリードから、作られた取引先を開く */
  onOpenAccount: (accountId: string) => void
  /** 取引開始済みのリードから、作られた責任者を開く */
  onOpenContact: (contactId: string) => void
  /** 取引開始済みのリードから、作られた商談を開く */
  onOpenOpportunity: (opportunityId: string) => void
  /** その他の項目（カスタム項目）の節。渡さなければ出さない */
  customFieldsSection?: CustomFieldsSectionData
  back?: LeadBack
}

type TextField =
  | 'last_name'
  | 'first_name'
  | 'last_name_kana'
  | 'first_name_kana'
  | 'company'
  | 'company_kana'
  | 'title'
  | 'email'
  | 'phone'
  | 'mobile_phone'
  | 'website'
  | 'lead_source'
  | 'industry'
  | 'rating'
  | 'description'

// 厳密な検証はしない。空白や @ が無いなど、明らかな打ち間違いだけを止める
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * リードの Inspector（右の 400px）。項目をその場で直す（保存ボタンは無く、外れたら保存）。
 * 「取引を開始」でパネルを中に開く。取引開始済みのリードは読むだけ（DB も更新を断る）。
 * リードが切り替わったときの入力・パネル・削除確認の状態は、呼び出し側が key={lead.id} で作り直して捨てる。
 */
export function LeadInspector({
  lead,
  statuses,
  accounts,
  owners,
  meId,
  canEdit,
  canDelete,
  onUpdate,
  onConvert,
  onDelete,
  onClose,
  onOpenAccount,
  onOpenContact,
  onOpenOpportunity,
  customFieldsSection,
  back,
}: LeadInspectorProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [converting, setConverting] = useState(false)

  const editable = canEdit && !lead.is_converted

  const text = (
    field: TextField,
    label: string,
    opts: { required?: boolean; multiline?: boolean; validate?: (v: string) => string | null } = {}
  ) => (
    <Field
      label={label}
      value={(lead[field] as string | null) ?? ''}
      canEdit={editable}
      required={opts.required}
      multiline={opts.multiline}
      validate={opts.validate}
      onCommit={(next) => {
        // 説明は NOT NULL なので空文字のまま、ほかの空は null にする（姓・会社名は空にできない）
        const stored = field === 'description' || field === 'last_name' || field === 'company' ? next : next === '' ? null : next
        void onUpdate({ [field]: stored } as CrmLeadUpdate)
      }}
    />
  )

  const switchable = switchableLeadStatuses(statuses)
  const statusLabel = statuses.find((s) => s.api_name === lead.status)?.label ?? lead.status
  const ownerKnown = lead.owner_id == null || owners.some((o) => o.id === lead.owner_id)
  const ownerName = lead.owner_id == null ? '' : (owners.find((o) => o.id === lead.owner_id)?.name ?? '（確認できない人）')
  // 取引の開始の担当の既定: リードの担当 → 自分 → 未設定
  const defaultOwnerId = lead.owner_id && owners.some((o) => o.id === lead.owner_id) ? lead.owner_id : meId && owners.some((o) => o.id === meId) ? meId : null

  return (
    <div className="h-full flex flex-col bg-surface" data-testid="crm-lead-inspector">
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
        <span className="text-xs text-gray-500 flex-shrink-0">リード</span>
        <h2 className="flex-1 min-w-0 truncate text-sm font-semibold text-gray-900">{lead.name}</h2>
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
        {lead.is_converted && (
          <section aria-label="取引開始済み" className="rounded-md border border-gray-200 bg-gray-50 px-3 py-3 space-y-2">
            <h3 className="text-xs font-semibold text-gray-900">取引開始済み</h3>
            <p className="text-2xs text-gray-600">
              {lead.converted_date ? `${lead.converted_date} に取引を開始しました。` : '取引を開始しました。'}このリードは直せません。
            </p>
            <p className="text-2xs text-gray-600">活動は、変換先の責任者・取引先に付けてください。</p>
            <div className="flex items-center gap-2 flex-wrap">
              {lead.converted_account_id && (
                <button
                  type="button"
                  onClick={() => onOpenAccount(lead.converted_account_id as string)}
                  className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-indigo-ink border border-gray-200 hover:bg-gray-50 transition-colors"
                >
                  取引先を開く
                </button>
              )}
              {lead.converted_contact_id && (
                <button
                  type="button"
                  onClick={() => onOpenContact(lead.converted_contact_id as string)}
                  className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-indigo-ink border border-gray-200 hover:bg-gray-50 transition-colors"
                >
                  責任者を開く
                </button>
              )}
              {lead.converted_opportunity_id && (
                <button
                  type="button"
                  onClick={() => onOpenOpportunity(lead.converted_opportunity_id as string)}
                  className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-indigo-ink border border-gray-200 hover:bg-gray-50 transition-colors"
                >
                  商談を開く
                </button>
              )}
            </div>
          </section>
        )}

        {editable && !converting && (
          <button
            type="button"
            onClick={() => setConverting(true)}
            className="h-8 rounded-md px-3 text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-500 transition-colors"
          >
            取引を開始
          </button>
        )}
        {editable && converting && (
          <LeadConvertPanel
            company={lead.company}
            accounts={accounts}
            owners={owners}
            defaultOwnerId={defaultOwnerId}
            onConvert={async (input) => {
              const ok = await onConvert(input)
              if (ok) setConverting(false)
              return ok
            }}
            onCancel={() => setConverting(false)}
          />
        )}

        <section aria-label="基本情報" className="space-y-3">
          <h3 className="text-xs font-semibold text-gray-700">基本情報</h3>
          <div className="grid grid-cols-2 gap-3">
            {text('last_name', '姓', { required: true })}
            {text('first_name', '名')}
            {text('last_name_kana', '姓（フリガナ）')}
            {text('first_name_kana', '名（フリガナ）')}
          </div>
          {text('company', '会社名', { required: true })}
          {text('company_kana', '会社名（フリガナ）')}
          {text('title', '役職')}
          {text('email', 'メール', {
            validate: (v) => (v === '' || EMAIL_PATTERN.test(v) ? null : 'メールアドレスの形で入力してください'),
          })}
          {text('phone', '電話')}
          {text('mobile_phone', '携帯')}
          {text('website', 'Web サイト')}

          {editable ? (
            <div>
              <label className={LABEL_CLASS}>
                状況
                <select
                  aria-label="状況"
                  value={lead.status}
                  onChange={(e) => void onUpdate({ status: e.target.value })}
                  className={`mt-1 ${INPUT_CLASS} font-normal`}
                >
                  {!switchable.some((s) => s.api_name === lead.status) && <option value={lead.status}>{statusLabel}</option>}
                  {switchable.map((s) => (
                    <option key={s.api_name} value={s.api_name}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          ) : (
            <div>
              <span className={LABEL_CLASS}>状況</span>
              <p className="text-sm text-gray-900 min-h-5">{statusLabel}</p>
            </div>
          )}

          {editable ? (
            <div>
              <label className={LABEL_CLASS}>
                担当
                <select
                  aria-label="担当"
                  value={lead.owner_id ?? ''}
                  onChange={(e) => void onUpdate({ owner_id: e.target.value === '' ? null : e.target.value })}
                  className={`mt-1 ${INPUT_CLASS} font-normal`}
                >
                  <option value="">未設定</option>
                  {!ownerKnown && lead.owner_id && <option value={lead.owner_id}>（確認できない人）</option>}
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
          {text('industry', '業種')}
          {text('rating', '評価')}
        </section>

        <section className="space-y-3">{text('description', '説明', { multiline: true })}</section>

        {customFieldsSection && <CustomFieldsSection {...customFieldsSection} canEdit={editable} />}

        {canDelete && (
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
                <p className="text-xs text-gray-700">このリードを削除します。元に戻せません。</p>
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
