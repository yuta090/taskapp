'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import {
  customFieldInputText,
  formatCustomFieldValue,
  parseCustomFieldInput,
  splitCustomFieldValues,
  type CustomFieldDefShape,
} from '@/lib/crm/customFields'

/** Inspector の `customFieldsSection` に渡す、「その他の項目」の節の中身（渡さなければ節を出さない） */
export interface CustomFieldsSectionData {
  /** この種類（取引先・責任者など）のカスタム項目の定義。手元のキャッシュから呼び出し側が絞って渡す */
  defs: ReadonlyArray<CustomFieldDefShape & { id: string }>
  /** 行の custom_fields */
  values: unknown
  /** 項目を設定できる人（定義が 0 件のとき、設定画面への案内を出す） */
  canManage: boolean
  /** 項目の設定の画面（案内のリンク先） */
  settingsHref: string
  /** 1 項目を保存する。保存できなければ理由の文を返し、できたら null（手元の値の反映・失敗時の巻き戻しは呼び出し側） */
  onSave: (apiName: string, value: string | number | boolean | null) => Promise<string | null>
}

interface CustomFieldsSectionProps extends CustomFieldsSectionData {
  /** 編集できる人（チェックの「編集」あり）。それ以外は文字で見せる */
  canEdit: boolean
}

/** 日付・日時は、値がそろった時点で保存する（選択・チェックは別の入力欄で選んだ時点）。文字の入力は外れたとき（Enter）に保存する */
const SAVE_ON_CHANGE = new Set(['date', 'datetime'])

function CustomFieldRow({
  def,
  value,
  canEdit,
  onSave,
}: {
  def: CustomFieldDefShape
  value: unknown
  canEdit: boolean
  onSave: CustomFieldsSectionData['onSave']
}) {
  const inputText = customFieldInputText(def, value)
  const [draft, setDraft] = useState(inputText)
  const [error, setError] = useState<string | null>(null)
  // 続けて保存したとき、古い保存の結果が新しい入力・エラー表示を上書きしないよう、保存に通し番号を振る（最新のものだけ結果を反映する）
  const seqRef = useRef(0)
  const lastOkSeqRef = useRef(0)
  // 最後に保存できた（または手元に届いた）値。失敗したときの戻し先
  const lastOkRef = useRef(inputText)
  useEffect(() => {
    lastOkRef.current = inputText
  }, [inputText])

  // 別の人の更新や保存の結果で値が変わったら、入力欄もそれに追いつく（描画中に直す定石。effect は使わない）
  const [seenText, setSeenText] = useState(inputText)
  if (seenText !== inputText) {
    setSeenText(inputText)
    setDraft(inputText)
  }

  if (!canEdit) {
    const shown = formatCustomFieldValue(def, value)
    return (
      <div>
        <span className={LABEL_CLASS}>{def.label}</span>
        <p className="text-sm text-gray-900 whitespace-pre-wrap break-words min-h-5">
          {shown !== '' ? shown : <span className="text-gray-400">未入力</span>}
        </p>
      </div>
    )
  }

  const commit = async (raw: string | boolean) => {
    if (typeof raw === 'string' && raw.trim() === inputText.trim()) {
      setDraft(inputText)
      setError(null)
      return
    }
    const parsed = parseCustomFieldInput(def, raw)
    if (!parsed.ok) {
      setError(parsed.message)
      return
    }
    setError(null)
    const committedText = typeof raw === 'string' ? raw.trim() : null
    if (committedText !== null) setDraft(committedText)
    const seq = ++seqRef.current
    const message = await onSave(def.api_name, parsed.value)
    if (!message) {
      if (seq > lastOkSeqRef.current) {
        lastOkSeqRef.current = seq
        if (committedText !== null) lastOkRef.current = committedText
      }
      return
    }
    // 古い保存の失敗は、あとから入力した値にも画面のエラーにも触らない
    if (seq !== seqRef.current) return
    // 入力欄は、保存した文字のままのときだけ最後に保存できた値へ戻す（続けて打っている途中の文字は消さない）
    setDraft((cur) => (committedText === null || cur === committedText ? lastOkRef.current : cur))
    setError(message)
  }

  const ariaLabel = def.label

  let control: React.ReactNode
  if (def.data_type === 'checkbox') {
    control = (
      <input
        type="checkbox"
        aria-label={ariaLabel}
        checked={value === true}
        onChange={(e) => void commit(e.target.checked)}
        className="h-4 w-4 rounded border-gray-300 text-indigo-600 focus:ring-2 focus:ring-indigo-500/40"
      />
    )
  } else if (def.data_type === 'picklist') {
    const known = value === null || value === undefined || def.picklist_values.includes(String(value))
    control = (
      <select
        aria-label={ariaLabel}
        value={inputText}
        onChange={(e) => void commit(e.target.value)}
        className={`mt-1 ${INPUT_CLASS} font-normal`}
      >
        <option value="">未設定</option>
        {!known && <option value={inputText}>{inputText}</option>}
        {def.picklist_values.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
    )
  } else if (def.data_type === 'textarea') {
    control = (
      <textarea
        aria-label={ariaLabel}
        value={draft}
        rows={4}
        onChange={(e) => {
          setDraft(e.target.value)
          setError(null)
        }}
        onBlur={() => void commit(draft)}
        className="mt-1 w-full px-2 py-1.5 text-sm text-gray-900 bg-surface border border-gray-200 rounded-md hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500 font-normal"
      />
    )
  } else {
    const htmlType = def.data_type === 'date' ? 'date' : def.data_type === 'datetime' ? 'datetime-local' : 'text'
    const inputMode =
      def.data_type === 'number' || def.data_type === 'currency' || def.data_type === 'percent'
        ? 'decimal'
        : def.data_type === 'email'
          ? 'email'
          : def.data_type === 'phone'
            ? 'tel'
            : def.data_type === 'url'
              ? 'url'
              : undefined
    control = (
      <input
        type={htmlType}
        inputMode={inputMode}
        aria-label={ariaLabel}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value)
          setError(null)
          // 日付・日時は、途中まで打った間は空で届くので、そろった値のときだけここで保存する（消すのは外れたとき）
          if (SAVE_ON_CHANGE.has(def.data_type) && e.target.value !== '') void commit(e.target.value)
        }}
        onBlur={() => void commit(draft)}
        onKeyDown={(e) => {
          // 日本語の変換の確定の Enter では確定しない
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) void commit(draft)
        }}
        className={`mt-1 ${INPUT_CLASS} font-normal`}
      />
    )
  }

  return (
    <div>
      {def.data_type === 'checkbox' ? (
        <label className="flex items-center gap-2 text-sm text-gray-900">
          {control}
          {def.label}
        </label>
      ) : (
        <label className={LABEL_CLASS}>
          {def.label}
          {control}
        </label>
      )}
      {error && <p className="mt-1 text-2xs text-red-600">{error}</p>}
    </div>
  )
}

/**
 * Inspector に出す「その他の項目」の節（カスタム項目）。定義のある項目を、型に合った入力欄で出す。
 * 入力はその場で保存する（保存ボタンは無く、外れたとき・選んだときに保存）。見るだけの人には文字で出す。
 * 定義の無いキー（定義を消したあとに残った値）は「定義の無い項目」として読むだけで出す。
 */
export function CustomFieldsSection({ defs, values, canManage, settingsHref, canEdit, onSave }: CustomFieldsSectionProps) {
  const { defined, orphans } = splitCustomFieldValues(defs, values)

  if (defs.length === 0 && orphans.length === 0) {
    if (!canManage) return null
    return (
      <section aria-label="その他の項目" data-testid="crm-custom-fields" className="space-y-1">
        <h3 className="text-xs font-semibold text-gray-700">その他の項目</h3>
        <p className="text-2xs text-gray-500">
          会社ごとの項目は、
          <Link href={settingsHref} className="text-indigo-ink hover:underline underline-offset-2">
            設定の「営業」→「項目の設定」
          </Link>
          で追加できます。
        </p>
      </section>
    )
  }

  return (
    <section aria-label="その他の項目" data-testid="crm-custom-fields" className="space-y-3">
      <h3 className="text-xs font-semibold text-gray-700">その他の項目</h3>
      {defined.map(({ def, value }) => (
        <CustomFieldRow key={def.id} def={def} value={value} canEdit={canEdit} onSave={onSave} />
      ))}
      {defs.length === 0 && canManage && (
        <p className="text-2xs text-gray-500">
          新しい項目は、
          <Link href={settingsHref} className="text-indigo-ink hover:underline underline-offset-2">
            設定の「営業」→「項目の設定」
          </Link>
          で追加できます。
        </p>
      )}
      {orphans.length > 0 && (
        <div className="pt-2 border-t border-gray-100 space-y-2" data-testid="crm-custom-fields-orphans">
          <h4 className="text-2xs font-medium text-gray-500">定義の無い項目</h4>
          {orphans.map((o) => (
            <div key={o.key}>
              <span className={LABEL_CLASS}>{o.key}</span>
              <p className="text-sm text-gray-700 whitespace-pre-wrap break-words">{o.text}</p>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}
