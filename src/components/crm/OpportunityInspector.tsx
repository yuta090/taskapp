'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { X as XIcon } from '@phosphor-icons/react'
import { AccountPicker } from '@/components/crm/AccountPicker'
import { AccountProjectsSection, type AccountProjectsSectionData } from '@/components/crm/AccountProjectsSection'
import { ActivitySection, type ActivitySectionData } from '@/components/crm/ActivitySection'
import { CustomFieldsSection, type CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import { ContactRolesSection, type ContactRolesSectionData } from '@/components/crm/ContactRolesSection'
import { Field, INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import type { AccountSearchRow } from '@/lib/crm/accountSearch'
import { formatAmountYen, parseAmountInput, sortedStages } from '@/lib/crm/opportunityFields'
import type { CrmOpportunity, CrmOpportunityStage, CrmOpportunityUpdate } from '@/types/database'

export interface OpportunityBack {
  /** 戻り先の名前（「← 株式会社A」の「株式会社A」） */
  label: string
  onBack: () => void
}

interface OpportunityInspectorProps {
  opportunity: CrmOpportunity
  /** 商談のフェーズの全件（無効なものも含む）。帯には有効なものだけを出す */
  stages: readonly CrmOpportunityStage[]
  /** 取引先の全件（名前の表示と、取引先の選び直しの候補） */
  accounts: ReadonlyArray<AccountSearchRow>
  /** 担当にできる人（営業のチェックがある社内の人） */
  owners: ReadonlyArray<{ id: string; name: string }>
  /** 編集できる人（チェックの「編集」あり） */
  canEdit: boolean
  /** 消せる人（付けられる人で、編集もできる人。取引先と同じ決まり） */
  canDelete: boolean
  onUpdate: (patch: CrmOpportunityUpdate) => Promise<void> | void
  onDelete: () => Promise<void> | void
  onClose: () => void
  /** 取引先の名前を押したとき */
  onOpenAccount: (accountId: string) => void
  /** 責任者（SF の OpportunityContactRole）の節。渡さなければ出さない */
  contactRolesSection?: ContactRolesSectionData
  /** プロジェクト（商談の取引先に結んだプロジェクト）の節。一覧と「プロジェクトを作る」。渡さなければ出さない */
  projectsSection?: AccountProjectsSectionData
  /** 活動（ToDo）の節。渡さなければ出さない */
  activitySection?: ActivitySectionData
  /** その他の項目（カスタム項目）の節。渡さなければ出さない */
  customFieldsSection?: CustomFieldsSectionData
  /** 別の画面（取引先の Inspector）から開いたときの戻り先 */
  back?: OpportunityBack
}

type TextField = 'name' | 'type' | 'lead_source' | 'next_step' | 'description'

const INTEGER_PATTERN = /^\d{1,3}$/

/**
 * 商談の Inspector（右の 400px）。上にフェーズの帯、下に項目。項目をその場で直す（保存ボタンは無く、外れたら保存）。
 * 商談が切り替わったときの入力・削除確認の状態は、呼び出し側が key={opportunity.id} で作り直して捨てる。
 */
export function OpportunityInspector({
  opportunity,
  stages,
  accounts,
  owners,
  canEdit,
  canDelete,
  onUpdate,
  onDelete,
  onClose,
  onOpenAccount,
  contactRolesSection,
  projectsSection,
  activitySection,
  customFieldsSection,
  back,
}: OpportunityInspectorProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  // 帯に出すのは有効なフェーズ（並び順）。無効になったフェーズにいる商談は、今どこかが分かるようそのフェーズも出す
  const bandStages = useMemo(
    () => sortedStages(stages.filter((s) => s.is_active || s.api_name === opportunity.stage_name)),
    [stages, opportunity.stage_name]
  )

  // 今のフェーズを帯の真ん中へ寄せる（10 段あると画面の外に出るため）。親を巻き込まないよう、帯の scrollLeft だけを動かす
  const bandRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const band = bandRef.current
    const current = band?.querySelector<HTMLElement>('[aria-pressed="true"]')
    if (!band || !current) return
    band.scrollLeft = Math.max(0, current.offsetLeft - (band.clientWidth - current.offsetWidth) / 2)
  }, [opportunity.stage_name, bandStages])

  const text = (field: TextField, label: string, opts: { required?: boolean; multiline?: boolean } = {}) => (
    <Field
      label={label}
      value={(opportunity[field] as string | null) ?? ''}
      canEdit={canEdit}
      required={opts.required}
      multiline={opts.multiline}
      onCommit={(next) => {
        // 説明は NOT NULL なので空文字のまま、ほかの空は null にする
        const stored = field === 'description' ? next : next === '' ? null : next
        void onUpdate({ [field]: stored } as CrmOpportunityUpdate)
      }}
    />
  )

  const account = opportunity.account_id ? accounts.find((a) => a.id === opportunity.account_id) : undefined
  const ownerKnown = opportunity.owner_id == null || owners.some((o) => o.id === opportunity.owner_id)
  const ownerName =
    opportunity.owner_id == null ? '' : (owners.find((o) => o.id === opportunity.owner_id)?.name ?? '（確認できない人）')

  return (
    <div className="h-full flex flex-col bg-surface" data-testid="crm-opportunity-inspector">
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
        <span className="text-xs text-gray-500 flex-shrink-0">商談</span>
        <h2 className="flex-1 min-w-0 truncate text-sm font-semibold text-gray-900">{opportunity.name}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="閉じる"
          className="p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors flex-shrink-0"
        >
          <XIcon />
        </button>
      </div>

      {/* フェーズの帯: 折り返さず横スクロール */}
      <div className="px-4 py-2 border-b border-gray-100 flex-shrink-0">
        <div
          ref={bandRef}
          role="group"
          aria-label="フェーズ"
          className="relative flex flex-nowrap items-center gap-1 overflow-x-auto pb-1"
        >
          {bandStages.map((s) => {
            const current = s.api_name === opportunity.stage_name
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={current}
                disabled={!canEdit}
                onClick={() => {
                  if (!current) void onUpdate({ stage_name: s.api_name })
                }}
                className={`h-7 px-2.5 flex-shrink-0 whitespace-nowrap text-xs font-medium rounded-md border transition-colors disabled:cursor-default ${
                  current
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-surface text-gray-700 border-gray-200 hover:bg-gray-50 disabled:hover:bg-surface'
                }`}
              >
                {s.label}
              </button>
            )
          })}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-4">
        <section aria-label="基本情報" className="space-y-3">
          <h3 className="text-xs font-semibold text-gray-700">基本情報</h3>
          {text('name', '商談名', { required: true })}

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
                value={opportunity.account_id}
                onChange={(id) => void onUpdate({ account_id: id })}
                ariaLabel="取引先を変える"
                placeholder="取引先を変える"
              />
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field
              label="金額"
              value={canEdit ? (opportunity.amount == null ? '' : String(opportunity.amount)) : formatAmountYen(opportunity.amount)}
              canEdit={canEdit}
              validate={(v) =>
                parseAmountInput(v) === undefined ? '金額は 0 以上の数字で入力してください（小数は 2 桁まで）' : null
              }
              onCommit={(next) => {
                const amount = parseAmountInput(next)
                if (amount !== undefined) void onUpdate({ amount })
              }}
            />
            {canEdit ? (
              <div>
                <label className={LABEL_CLASS}>
                  完了予定日
                  <input
                    type="date"
                    aria-label="完了予定日"
                    value={opportunity.close_date}
                    onChange={(e) => {
                      // 完了予定日は必須。空にされたら何もしない（入力欄は元の値のまま）
                      if (e.target.value !== '' && e.target.value !== opportunity.close_date) {
                        void onUpdate({ close_date: e.target.value })
                      }
                    }}
                    className={`mt-1 ${INPUT_CLASS} font-normal`}
                  />
                </label>
              </div>
            ) : (
              <div>
                <span className={LABEL_CLASS}>完了予定日</span>
                <p className="text-sm text-gray-900 min-h-5">{opportunity.close_date}</p>
              </div>
            )}
            <Field
              label="確度（%）"
              value={opportunity.probability == null ? '' : String(opportunity.probability)}
              canEdit={canEdit}
              validate={(v) =>
                v === '' || (INTEGER_PATTERN.test(v) && Number(v) <= 100) ? null : '確度は 0 から 100 までの整数で入力してください'
              }
              onCommit={(next) => void onUpdate({ probability: next === '' ? null : Number(next) })}
            />
            {canEdit ? (
              <div>
                <label className={LABEL_CLASS}>
                  担当
                  <select
                    aria-label="担当"
                    value={opportunity.owner_id ?? ''}
                    onChange={(e) => void onUpdate({ owner_id: e.target.value === '' ? null : e.target.value })}
                    className={`mt-1 ${INPUT_CLASS} font-normal`}
                  >
                    <option value="">未設定</option>
                    {!ownerKnown && opportunity.owner_id && <option value={opportunity.owner_id}>（確認できない人）</option>}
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
          </div>

          {text('type', '種別')}
          {text('lead_source', 'リードソース')}
          {text('next_step', '次のステップ')}
        </section>

        <section className="space-y-3">{text('description', '説明', { multiline: true })}</section>

        {contactRolesSection && (
          <ContactRolesSection {...contactRolesSection} accountId={opportunity.account_id} canEdit={canEdit} />
        )}

        {projectsSection && <AccountProjectsSection {...projectsSection} canEdit={canEdit} />}

        {customFieldsSection && <CustomFieldsSection {...customFieldsSection} canEdit={canEdit} />}

        {activitySection && <ActivitySection {...activitySection} canEdit={canEdit} />}

        {canEdit && canDelete && (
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
                <p className="text-xs text-gray-700">この商談を削除します。元に戻せません。</p>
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
