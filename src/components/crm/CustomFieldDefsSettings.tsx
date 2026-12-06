'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { ArrowDown, ArrowUp } from '@phosphor-icons/react'
import { INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import { useCrmCustomFieldDefs } from '@/lib/hooks/useCrmCustomFieldDefs'
import {
  CUSTOM_FIELD_DATA_TYPES,
  CUSTOM_FIELD_SOBJECTS,
  CUSTOM_FIELD_SOBJECT_LABELS,
  CUSTOM_FIELD_TYPE_LABELS,
  apiNameFromInput,
  customFieldErrorMessage,
  parsePicklistText,
  picklistText,
  validateApiName,
  validateLabel,
  validatePicklistValues,
  type CustomFieldDataType,
  type CustomFieldSobject,
} from '@/lib/crm/customFields'
import type { CrmCustomFieldDef } from '@/types/database'

const TEXTAREA_CLASS =
  'w-full px-2 py-1.5 text-sm text-gray-900 bg-surface border border-gray-200 rounded-md hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500'
const ICON_BUTTON_CLASS =
  'p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-400'

function DefRow({
  def,
  isFirst,
  isLast,
  onUpdate,
  onMove,
  onDelete,
}: {
  def: CrmCustomFieldDef
  isFirst: boolean
  isLast: boolean
  onUpdate: (id: string, patch: { label?: string; picklistValues?: string[] }) => Promise<unknown>
  onMove: (id: string, direction: 'up' | 'down') => Promise<unknown>
  onDelete: (id: string) => Promise<unknown>
}) {
  const [label, setLabel] = useState(def.label)
  const [choices, setChoices] = useState(picklistText(def.picklist_values))
  const [error, setError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  // 保存の結果で値が変わったら、入力欄もそれに追いつく（描画中に直す定石。effect は使わない）
  const [seenLabel, setSeenLabel] = useState(def.label)
  if (seenLabel !== def.label) {
    setSeenLabel(def.label)
    setLabel(def.label)
  }
  const choicesNow = picklistText(def.picklist_values)
  const [seenChoices, setSeenChoices] = useState(choicesNow)
  if (seenChoices !== choicesNow) {
    setSeenChoices(choicesNow)
    setChoices(choicesNow)
  }

  const commitLabel = () => {
    const next = label.trim()
    if (next === def.label) {
      setLabel(def.label)
      setError(null)
      return
    }
    const message = validateLabel(next)
    if (message) {
      setError(message)
      return
    }
    setError(null)
    setLabel(next)
    void onUpdate(def.id, { label: next })
  }

  const commitChoices = () => {
    const next = parsePicklistText(choices)
    if (picklistText(next) === choicesNow) {
      setChoices(choicesNow)
      setError(null)
      return
    }
    const message = validatePicklistValues('picklist', next)
    if (message) {
      setError(message)
      return
    }
    setError(null)
    setChoices(picklistText(next))
    void onUpdate(def.id, { picklistValues: next })
  }

  return (
    <li data-testid={`crm-custom-field-def-${def.api_name}`} className="px-3 py-2.5 border-b border-gray-100 last:border-b-0">
      <div className="flex items-center gap-2">
        <input
          type="text"
          aria-label={`${def.label}の表示名`}
          value={label}
          onChange={(e) => {
            setLabel(e.target.value)
            setError(null)
          }}
          onBlur={commitLabel}
          onKeyDown={(e) => {
            // 日本語の変換の確定の Enter では確定しない
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) commitLabel()
          }}
          className={`flex-1 min-w-0 ${INPUT_CLASS}`}
        />
        <button
          type="button"
          aria-label={`${def.label}を上へ`}
          disabled={isFirst}
          onClick={() => void onMove(def.id, 'up')}
          className={ICON_BUTTON_CLASS}
        >
          <ArrowUp />
        </button>
        <button
          type="button"
          aria-label={`${def.label}を下へ`}
          disabled={isLast}
          onClick={() => void onMove(def.id, 'down')}
          className={ICON_BUTTON_CLASS}
        >
          <ArrowDown />
        </button>
        {!confirmingDelete && (
          <button
            type="button"
            aria-label={`${def.label}を削除`}
            onClick={() => setConfirmingDelete(true)}
            className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-red-600 border border-gray-200 hover:bg-red-50 transition-colors"
          >
            削除
          </button>
        )}
      </div>
      <p className="mt-1 text-2xs text-gray-500">
        <code>{def.api_name}</code>
        <span className="mx-1.5">・</span>
        {CUSTOM_FIELD_TYPE_LABELS[def.data_type]}
      </p>
      {def.data_type === 'picklist' && (
        <label className={`${LABEL_CLASS} mt-2`}>
          選択肢（1 行に 1 つ）
          <textarea
            aria-label={`${def.label}の選択肢`}
            value={choices}
            rows={Math.min(Math.max(def.picklist_values.length, 2), 6)}
            onChange={(e) => {
              setChoices(e.target.value)
              setError(null)
            }}
            onBlur={commitChoices}
            className={`mt-1 ${TEXTAREA_CLASS} font-normal`}
          />
        </label>
      )}
      {error && <p className="mt-1 text-2xs text-red-600">{error}</p>}
      {confirmingDelete && (
        <div className="mt-2 flex items-center gap-2 rounded-md border border-red-100 bg-red-50 px-3 py-2">
          <span className="flex-1 text-xs text-gray-700">消しますか？ 入っている値は残ります</span>
          <button
            type="button"
            onClick={() => void onDelete(def.id)}
            className="h-7 rounded-md px-2.5 text-xs font-medium bg-red-600 text-white hover:bg-red-500 transition-colors"
          >
            消す
          </button>
          <button
            type="button"
            onClick={() => setConfirmingDelete(false)}
            className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors"
          >
            やめる
          </button>
        </div>
      )}
    </li>
  )
}

/**
 * プロジェクト設定の「営業」の中の「項目の設定」。取引先・責任者・商談・リード・ToDo ごとに、
 * 会社ごとの項目（カスタム項目）を足す・直す・並べ替える・消す。付けられる人だけが見る（呼び出し側で絞る）。CRM を見られない人には「CRM の閲覧権限が必要です」だけを出す。
 * 直すのはその場で保存（保存ボタンは無い）。消しても各行に入っている値は残る（Inspector の「定義の無い項目」に出る）。
 */
export function CustomFieldDefsSettings({ spaceId, canRead }: { spaceId: string; canRead: boolean }) {
  // CRM を見られない人には、定義の一覧が RLS で空になる。取りに行かず、断りだけを出す
  const { defsOf, isPending, isLoadingError, createDef, updateDef, deleteDef, moveDef } = useCrmCustomFieldDefs({
    spaceId,
    enabled: canRead,
  })
  const [sobject, setSobject] = useState<CustomFieldSobject>('Account')

  const [label, setLabel] = useState('')
  const [apiName, setApiName] = useState('')
  const [dataType, setDataType] = useState<CustomFieldDataType>('text')
  const [choices, setChoices] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  const list = defsOf(sobject)

  const fail = (err: unknown, fallback: string) => toast.error(customFieldErrorMessage(err, fallback))

  const handleUpdate = (id: string, patch: { label?: string; picklistValues?: string[] }) =>
    updateDef(id, patch).catch((err) => fail(err, '保存できませんでした'))
  const handleMove = (id: string, direction: 'up' | 'down') =>
    moveDef(id, direction).catch((err) => fail(err, '並べ替えられませんでした'))
  const handleDelete = (id: string) => deleteDef(id).catch((err) => fail(err, '削除できませんでした'))

  const handleAdd = async () => {
    if (adding) return
    const trimmedLabel = label.trim()
    const fullApiName = apiNameFromInput(apiName)
    const picklistValues = dataType === 'picklist' ? parsePicklistText(choices) : undefined
    const message =
      validateLabel(trimmedLabel) ??
      validateApiName(fullApiName) ??
      (list.some((d) => d.api_name.toLowerCase() === fullApiName.toLowerCase()) ? '同じ API 名の項目が既にあります' : null) ??
      validatePicklistValues(dataType, picklistValues ?? [])
    if (message) {
      setAddError(message)
      return
    }
    setAddError(null)
    setAdding(true)
    try {
      await createDef({ sobject, apiName: fullApiName, label: trimmedLabel, dataType, picklistValues })
      setLabel('')
      setApiName('')
      setDataType('text')
      setChoices('')
    } catch (err) {
      setAddError(customFieldErrorMessage(err, '追加できませんでした'))
    } finally {
      setAdding(false)
    }
  }

  if (!canRead) {
    return (
      <div data-testid="crm-custom-field-defs-settings" className="mt-8">
        <h3 className="text-[13px] font-medium text-gray-900">項目の設定</h3>
        <p className="mt-0.5 text-xs text-gray-500">CRM の閲覧権限が必要です</p>
      </div>
    )
  }

  return (
    <div data-testid="crm-custom-field-defs-settings" className="mt-8">
      <h3 className="text-[13px] font-medium text-gray-900">項目の設定</h3>
      <p className="mt-0.5 text-xs text-gray-500">
        取引先・責任者などの画面の「その他の項目」に出す、会社ごとの項目を作ります。消しても、入っている値は残ります。
      </p>

      <div role="tablist" aria-label="項目を付ける種類" className="mt-3 flex items-center gap-1 border-b border-gray-200">
        {CUSTOM_FIELD_SOBJECTS.map((s) => {
          const selected = s === sobject
          return (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => {
                setSobject(s)
                setAddError(null)
              }}
              className={`h-8 px-3 text-xs font-medium -mb-px border-b-2 transition-colors ${
                selected ? 'border-indigo-600 text-indigo-ink' : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}
            >
              {CUSTOM_FIELD_SOBJECT_LABELS[s]}
            </button>
          )
        })}
      </div>

      {isLoadingError ? (
        <p className="mt-3 text-xs text-red-600">項目を読み込めませんでした</p>
      ) : isPending ? (
        <div className="mt-3 h-16 rounded-md bg-gray-100" aria-hidden />
      ) : list.length === 0 ? (
        <p className="mt-3 text-xs text-gray-500">まだ項目がありません</p>
      ) : (
        <ul className="mt-3 border border-gray-200 rounded-lg overflow-hidden">
          {list.map((d, i) => (
            <DefRow
              key={d.id}
              def={d}
              isFirst={i === 0}
              isLast={i === list.length - 1}
              onUpdate={handleUpdate}
              onMove={handleMove}
              onDelete={handleDelete}
            />
          ))}
        </ul>
      )}

      <div className="mt-4 rounded-lg border border-gray-200 px-3 py-3 space-y-3" data-testid="crm-custom-field-def-add">
        <p className="text-xs font-medium text-gray-700">{`${CUSTOM_FIELD_SOBJECT_LABELS[sobject]}に項目を足す`}</p>
        <div className="grid grid-cols-2 gap-3">
          <label className={LABEL_CLASS}>
            表示名
            <input
              type="text"
              aria-label="新しい項目の表示名"
              value={label}
              onChange={(e) => {
                setLabel(e.target.value)
                setAddError(null)
              }}
              className={`mt-1 ${INPUT_CLASS} font-normal`}
            />
          </label>
          <label className={LABEL_CLASS}>
            API 名（最後の __c は自動で付きます）
            <input
              type="text"
              aria-label="新しい項目の API 名"
              value={apiName}
              onChange={(e) => {
                setApiName(e.target.value)
                setAddError(null)
              }}
              className={`mt-1 ${INPUT_CLASS} font-normal`}
            />
          </label>
        </div>
        <label className={`${LABEL_CLASS} block`}>
          型
          <select
            aria-label="新しい項目の型"
            value={dataType}
            onChange={(e) => {
              setDataType(e.target.value as CustomFieldDataType)
              setAddError(null)
            }}
            className={`mt-1 ${INPUT_CLASS} font-normal`}
          >
            {CUSTOM_FIELD_DATA_TYPES.map((t) => (
              <option key={t} value={t}>
                {CUSTOM_FIELD_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </label>
        {dataType === 'picklist' && (
          <label className={`${LABEL_CLASS} block`}>
            選択肢（1 行に 1 つ）
            <textarea
              aria-label="新しい項目の選択肢"
              value={choices}
              rows={4}
              onChange={(e) => {
                setChoices(e.target.value)
                setAddError(null)
              }}
              className={`mt-1 ${TEXTAREA_CLASS} font-normal`}
            />
          </label>
        )}
        {addError && <p className="text-2xs text-red-600">{addError}</p>}
        <button
          type="button"
          disabled={adding}
          onClick={() => void handleAdd()}
          className="h-8 rounded-md px-3 text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-500 transition-colors disabled:opacity-50"
        >
          追加
        </button>
      </div>
    </div>
  )
}
