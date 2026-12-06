'use client'

import { useState } from 'react'
import { toast } from 'sonner'
import { ArrowDown, ArrowUp } from '@phosphor-icons/react'
import { INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import {
  useCrmPicklistSettings,
  type CreatePicklistRowInput,
  type PicklistRow,
  type UpdatePicklistRowPatch,
} from '@/lib/hooks/useCrmPicklistSettings'
import {
  FORECAST_CATEGORIES,
  PICKLIST_KINDS,
  PICKLIST_KIND_LABELS,
  picklistErrorMessage,
  validatePicklistApiName,
  validatePicklistLabel,
  validateProbability,
  type PicklistKind,
} from '@/lib/crm/picklistSettings'
import type { CrmLeadStatus, CrmOpportunityStage, CrmTaskStatus } from '@/types/database'

const ICON_BUTTON_CLASS =
  'p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-gray-400'
const CHECK_LABEL_CLASS = 'inline-flex items-center gap-1.5 text-xs text-gray-700'
const CHECKBOX_CLASS = 'h-3.5 w-3.5 rounded border-gray-300 disabled:opacity-40'
const SMALL_BUTTON_CLASS =
  'h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors disabled:opacity-40 disabled:hover:bg-surface'

type Update = (id: string, patch: UpdatePicklistRowPatch) => Promise<unknown>

/** 入力欄で Enter を押したとき、日本語の変換の確定では保存しない */
const commitOnEnter = (commit: () => void) => (e: React.KeyboardEvent) => {
  if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit()
}

function PicklistRowItem({
  kind,
  row,
  others,
  isFirst,
  isLast,
  moveBlocked,
  onUpdate,
  onMove,
  onDelete,
}: {
  kind: PicklistKind
  row: PicklistRow
  /** 同じ種類のほかの行（API 名の重複を先に断る） */
  others: PicklistRow[]
  isFirst: boolean
  isLast: boolean
  /** 同じ順位の行を改名した直後。DB の並びに取り直すまで並べ替えない */
  moveBlocked: boolean
  onUpdate: Update
  onMove: (id: string, direction: 'up' | 'down') => Promise<unknown>
  onDelete: (id: string) => Promise<unknown>
}) {
  const stage = kind === 'stage' ? (row as CrmOpportunityStage) : null
  const leadStatus = kind === 'lead_status' ? (row as CrmLeadStatus) : null
  const taskStatus = kind === 'task_status' ? (row as CrmTaskStatus) : null

  const [label, setLabel] = useState(row.label)
  const [apiName, setApiName] = useState(row.api_name)
  const [probability, setProbability] = useState(stage ? String(stage.default_probability) : '')
  const [error, setError] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  // 保存の結果で値が変わったら、入力欄もそれに追いつく（描画中に直す定石。effect は使わない）
  const [seenLabel, setSeenLabel] = useState(row.label)
  if (seenLabel !== row.label) {
    setSeenLabel(row.label)
    setLabel(row.label)
  }
  const [seenApi, setSeenApi] = useState(row.api_name)
  if (seenApi !== row.api_name) {
    setSeenApi(row.api_name)
    setApiName(row.api_name)
  }
  const probabilityNow = stage ? String(stage.default_probability) : ''
  const [seenProbability, setSeenProbability] = useState(probabilityNow)
  if (seenProbability !== probabilityNow) {
    setSeenProbability(probabilityNow)
    setProbability(probabilityNow)
  }

  const commitLabel = () => {
    const next = label.trim()
    if (next === row.label) {
      setLabel(row.label)
      setError(null)
      return
    }
    const message = validatePicklistLabel(next)
    if (message) {
      setError(message)
      return
    }
    setError(null)
    setLabel(next)
    void onUpdate(row.id, { label: next })
  }

  const commitApiName = () => {
    const next = apiName.trim()
    if (next === row.api_name) {
      setApiName(row.api_name)
      setError(null)
      return
    }
    const message = validatePicklistApiName(next) ?? (others.some((o) => o.api_name === next) ? '同じ API 名が既にあります' : null)
    if (message) {
      setError(message)
      return
    }
    setError(null)
    setApiName(next)
    void onUpdate(row.id, { apiName: next })
  }

  const commitProbability = () => {
    if (!stage) return
    const text = probability.trim()
    const value = text === '' ? Number.NaN : Number(text)
    if (value === stage.default_probability) {
      setProbability(probabilityNow)
      setError(null)
      return
    }
    const message = validateProbability(value)
    if (message) {
      setError(message)
      return
    }
    setError(null)
    void onUpdate(row.id, { defaultProbability: value })
  }

  const name = row.label

  return (
    <li data-testid={`crm-picklist-row-${row.api_name}`} className="px-3 py-2.5 border-b border-gray-100 last:border-b-0">
      <div className="flex items-center gap-2">
        <input
          type="text"
          aria-label={`${name}の表示名`}
          value={label}
          onChange={(e) => {
            setLabel(e.target.value)
            setError(null)
          }}
          onBlur={commitLabel}
          onKeyDown={commitOnEnter(commitLabel)}
          className={`flex-1 min-w-0 ${INPUT_CLASS}`}
        />
        <input
          type="text"
          aria-label={`${name}のAPI名`}
          value={apiName}
          onChange={(e) => {
            setApiName(e.target.value)
            setError(null)
          }}
          onBlur={commitApiName}
          onKeyDown={commitOnEnter(commitApiName)}
          className={`flex-1 min-w-0 ${INPUT_CLASS}`}
        />
        <button
          type="button"
          aria-label={`${name}を上へ`}
          disabled={isFirst || moveBlocked}
          title={moveBlocked ? '並び順を取り直しています' : undefined}
          onClick={() => void onMove(row.id, 'up')}
          className={ICON_BUTTON_CLASS}
        >
          <ArrowUp />
        </button>
        <button
          type="button"
          aria-label={`${name}を下へ`}
          disabled={isLast || moveBlocked}
          title={moveBlocked ? '並び順を取り直しています' : undefined}
          onClick={() => void onMove(row.id, 'down')}
          className={ICON_BUTTON_CLASS}
        >
          <ArrowDown />
        </button>
        {!confirmingDelete && (
          <button
            type="button"
            aria-label={`${name}を削除`}
            onClick={() => setConfirmingDelete(true)}
            className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-red-600 border border-gray-200 hover:bg-red-50 transition-colors"
          >
            削除
          </button>
        )}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
        {row.is_default ? (
          <button type="button" aria-label={`${name}は既定です`} disabled className={SMALL_BUTTON_CLASS}>
            既定
          </button>
        ) : (
          <button type="button" aria-label={`${name}を既定にする`} onClick={() => void onUpdate(row.id, { isDefault: true })} className={SMALL_BUTTON_CLASS}>
            既定にする
          </button>
        )}

        {stage && (
          <>
            <label className={CHECK_LABEL_CLASS}>
              <input
                type="checkbox"
                aria-label={`${name}を有効にする`}
                checked={stage.is_active}
                // 既定のフェーズは無効にできない（先に別のフェーズを既定にする）
                disabled={stage.is_default}
                onChange={(e) => void onUpdate(row.id, { isActive: e.target.checked })}
                className={CHECKBOX_CLASS}
              />
              有効
            </label>
            <label className={CHECK_LABEL_CLASS}>
              <input
                type="checkbox"
                aria-label={`${name}は完了`}
                checked={stage.is_closed}
                onChange={(e) => void onUpdate(row.id, { isClosed: e.target.checked })}
                className={CHECKBOX_CLASS}
              />
              完了
            </label>
            <label className={CHECK_LABEL_CLASS}>
              <input
                type="checkbox"
                aria-label={`${name}は受注`}
                checked={stage.is_won}
                onChange={(e) => void onUpdate(row.id, { isWon: e.target.checked })}
                className={CHECKBOX_CLASS}
              />
              受注
            </label>
            <label className={CHECK_LABEL_CLASS}>
              <input
                type="checkbox"
                aria-label={`${name}は受注後の手続き中`}
                checked={stage.is_post_win}
                onChange={(e) => void onUpdate(row.id, { isPostWin: e.target.checked })}
                className={CHECKBOX_CLASS}
              />
              受注後の手続き中
            </label>
            <label className={CHECK_LABEL_CLASS}>
              確度（%）
              <input
                type="number"
                min={0}
                max={100}
                aria-label={`${name}の確度`}
                value={probability}
                onChange={(e) => {
                  setProbability(e.target.value)
                  setError(null)
                }}
                onBlur={commitProbability}
                onKeyDown={commitOnEnter(commitProbability)}
                className={`w-20 ${INPUT_CLASS}`}
              />
            </label>
            <label className={CHECK_LABEL_CLASS}>
              売上予測分類
              <select
                aria-label={`${name}の売上予測分類`}
                value={stage.forecast_category}
                onChange={(e) => void onUpdate(row.id, { forecastCategory: e.target.value })}
                className={`${INPUT_CLASS} w-auto`}
              >
                {FORECAST_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}

        {leadStatus && (
          <label className={CHECK_LABEL_CLASS}>
            <input
              type="checkbox"
              aria-label={`${name}は取引開始済み`}
              checked={leadStatus.is_converted}
              onChange={(e) => void onUpdate(row.id, { isConverted: e.target.checked })}
              className={CHECKBOX_CLASS}
            />
            取引開始済み
          </label>
        )}

        {taskStatus && (
          <label className={CHECK_LABEL_CLASS}>
            <input
              type="checkbox"
              aria-label={`${name}は完了`}
              checked={taskStatus.is_closed}
              onChange={(e) => void onUpdate(row.id, { isClosed: e.target.checked })}
              className={CHECKBOX_CLASS}
            />
            完了
          </label>
        )}
      </div>

      {error && <p className="mt-1 text-2xs text-red-600">{error}</p>}
      {confirmingDelete && (
        <div className="mt-2 flex items-center gap-2 rounded-md border border-red-100 bg-red-50 px-3 py-2">
          <span className="flex-1 text-xs text-gray-700">消しますか？ 使われている選択肢は消せません（無効にしてください）</span>
          <button
            type="button"
            onClick={() => {
              setConfirmingDelete(false)
              void onDelete(row.id)
            }}
            className="h-7 rounded-md px-2.5 text-xs font-medium bg-red-600 text-white hover:bg-red-500 transition-colors"
          >
            消す
          </button>
          <button type="button" onClick={() => setConfirmingDelete(false)} className={SMALL_BUTTON_CLASS}>
            やめる
          </button>
        </div>
      )}
    </li>
  )
}

/**
 * プロジェクト設定の「営業」の中の「選択肢の設定」。商談のフェーズ・リードの状況・ToDo の状況ごとに、
 * 表示名・API 名・並び・既定・属性を直し、足し、使われていないものを消す。付けられる人だけが見る（呼び出し側で絞る）。CRM を見られない人には「CRM の閲覧権限が必要です」だけを出す。
 * 直すのはその場で保存（保存ボタンは無い）。API 名を変えると、使っている商談・リード・ToDo の値も新しい名前になる（確度・売上予測分類は変わらない）。
 * 使われている選択肢の「完了・受注・取引開始済み」は変えられず、消せない（DB が断る。フェーズは無効にする）。
 */
export function PicklistSettings({ spaceId, canRead }: { spaceId: string; canRead: boolean }) {
  const [kind, setKind] = useState<PicklistKind>('stage')
  // CRM を見られない人には、一覧が RLS で空になる。取りに行かず、断りだけを出す
  const { rows, isPending, isLoadingError, isRefetchError, refetch, moveBlocked, createRow, updateRow, deleteRow, moveRow } = useCrmPicklistSettings({
    spaceId,
    kind,
    enabled: canRead,
    prefetchOthers: true,
  })

  const [label, setLabel] = useState('')
  const [apiName, setApiName] = useState('')
  const [isDefault, setIsDefault] = useState(false)
  const [isClosed, setIsClosed] = useState(false)
  const [isWon, setIsWon] = useState(false)
  const [isPostWin, setIsPostWin] = useState(false)
  const [isConverted, setIsConverted] = useState(false)
  const [probability, setProbability] = useState('50')
  const [forecast, setForecast] = useState('Pipeline')
  const [addError, setAddError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)

  const fail = (err: unknown, fallback: string) => toast.error(picklistErrorMessage(err, fallback))

  const handleUpdate: Update = (id, patch) => updateRow(id, patch).catch((err) => fail(err, '保存できませんでした'))
  // 入れ替える相手は、いま描いている rows の隣の行から決めて渡す（裏の取得でキャッシュだけ変わっても、見えていない行と入れ替えない）
  const handleMove = (id: string, direction: 'up' | 'down') => {
    const index = rows.findIndex((r) => r.id === id)
    const neighbor = index < 0 ? undefined : rows[direction === 'up' ? index - 1 : index + 1]
    if (!neighbor || moveBlocked) return Promise.resolve()
    return moveRow(id, direction, neighbor.id).catch((err) => fail(err, '並べ替えられませんでした'))
  }
  const handleDelete = (id: string) => deleteRow(id).catch((err) => fail(err, '削除できませんでした'))

  const resetAdd = () => {
    setLabel('')
    setApiName('')
    setIsDefault(false)
    setIsClosed(false)
    setIsWon(false)
    setIsPostWin(false)
    setIsConverted(false)
    setProbability('50')
    setForecast('Pipeline')
  }

  const handleAdd = async () => {
    if (adding) return
    const api = apiName.trim()
    const text = label.trim() === '' ? api : label.trim()
    const probabilityValue = probability.trim() === '' ? Number.NaN : Number(probability)
    const message =
      validatePicklistApiName(api) ??
      validatePicklistLabel(text) ??
      (rows.some((r) => r.api_name === api) ? '同じ API 名が既にあります' : null) ??
      (kind === 'stage'
        ? (validateProbability(probabilityValue) ??
          (isWon && !isClosed ? '受注にするには、完了にもしてください' : null) ??
          (isPostWin && isClosed ? '受注後の手続き中は、完了していないフェーズにだけ付けられます' : null))
        : null)
    if (message) {
      setAddError(message)
      return
    }
    setAddError(null)
    setAdding(true)
    const input: CreatePicklistRowInput =
      kind === 'stage'
        ? { apiName: api, label: text, isDefault, isClosed, isWon, isPostWin, defaultProbability: probabilityValue, forecastCategory: forecast }
        : kind === 'lead_status'
          ? { apiName: api, label: text, isDefault, isConverted }
          : { apiName: api, label: text, isDefault, isClosed }
    try {
      await createRow(input)
      resetAdd()
    } catch (err) {
      setAddError(picklistErrorMessage(err, '追加できませんでした'))
    } finally {
      setAdding(false)
    }
  }

  if (!canRead) {
    return (
      <div data-testid="crm-picklist-settings" className="mt-8">
        <h3 className="text-[13px] font-medium text-gray-900">選択肢の設定</h3>
        <p className="mt-0.5 text-xs text-gray-500">CRM の閲覧権限が必要です</p>
      </div>
    )
  }

  return (
    <div data-testid="crm-picklist-settings" className="mt-8">
      <h3 className="text-[13px] font-medium text-gray-900">選択肢の設定</h3>
      <p className="mt-0.5 text-xs text-gray-500">
        商談のフェーズ・リードの状況・ToDo の状況を直します。API 名を変えると、使っている商談・リード・ToDo も新しい名前になります（手で直した確度などは変わりません）。使われている選択肢は消せないので、フェーズは無効にしてください。
      </p>

      <div role="tablist" aria-label="選択肢の種類" className="mt-3 flex items-center gap-1 border-b border-gray-200">
        {PICKLIST_KINDS.map((k) => {
          const selected = k === kind
          return (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => {
                setKind(k)
                setAddError(null)
                resetAdd()
              }}
              className={`h-8 px-3 text-xs font-medium -mb-px border-b-2 transition-colors ${
                selected ? 'border-indigo-600 text-indigo-ink' : 'border-transparent text-gray-500 hover:text-gray-700'
              }`}
            >
              {PICKLIST_KIND_LABELS[k]}
            </button>
          )
        })}
      </div>

      {isLoadingError || isRefetchError ? (
        // 取り直しに失敗したときは、手元の一覧（未保存の並びかもしれない）を隠し、取り直せるようにする
        <div className="mt-3 flex items-center gap-3">
          <p className="text-xs text-red-600">{isRefetchError ? '最新の並びを読み込めませんでした' : '選択肢を読み込めませんでした'}</p>
          <button
            type="button"
            onClick={() => refetch()}
            className="h-7 px-3 text-xs font-medium rounded-md border border-gray-200 text-gray-700 hover:bg-gray-50"
          >
            もう一度読み込む
          </button>
        </div>
      ) : isPending ? (
        <div className="mt-3 h-16 rounded-md bg-gray-100" aria-hidden />
      ) : rows.length === 0 ? (
        <p className="mt-3 text-xs text-gray-500">まだ選択肢がありません</p>
      ) : (
        <ul className="mt-3 border border-gray-200 rounded-lg overflow-hidden">
          {rows.map((r, i) => (
            <PicklistRowItem
              key={`${kind}-${r.id}`}
              kind={kind}
              row={r}
              others={rows.filter((o) => o.id !== r.id)}
              isFirst={i === 0}
              isLast={i === rows.length - 1}
              moveBlocked={!!moveBlocked}
              onUpdate={handleUpdate}
              onMove={handleMove}
              onDelete={handleDelete}
            />
          ))}
        </ul>
      )}

      <div className="mt-4 rounded-lg border border-gray-200 px-3 py-3 space-y-3" data-testid="crm-picklist-add">
        <p className="text-xs font-medium text-gray-700">{`${PICKLIST_KIND_LABELS[kind]}を足す`}</p>
        <div className="grid grid-cols-2 gap-3">
          <label className={LABEL_CLASS}>
            表示名（空なら API 名と同じ）
            <input
              type="text"
              aria-label="新しい選択肢の表示名"
              value={label}
              onChange={(e) => {
                setLabel(e.target.value)
                setAddError(null)
              }}
              className={`mt-1 ${INPUT_CLASS} font-normal`}
            />
          </label>
          <label className={LABEL_CLASS}>
            API 名
            <input
              type="text"
              aria-label="新しい選択肢のAPI名"
              value={apiName}
              onChange={(e) => {
                setApiName(e.target.value)
                setAddError(null)
              }}
              className={`mt-1 ${INPUT_CLASS} font-normal`}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <label className={CHECK_LABEL_CLASS}>
            <input
              type="checkbox"
              aria-label="新しい選択肢は既定"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              className={CHECKBOX_CLASS}
            />
            既定にする
          </label>
          {(kind === 'stage' || kind === 'task_status') && (
            <label className={CHECK_LABEL_CLASS}>
              <input
                type="checkbox"
                aria-label="新しい選択肢は完了"
                checked={isClosed}
                onChange={(e) => {
                  setIsClosed(e.target.checked)
                  setAddError(null)
                }}
                className={CHECKBOX_CLASS}
              />
              完了
            </label>
          )}
          {kind === 'stage' && (
            <>
              <label className={CHECK_LABEL_CLASS}>
                <input
                  type="checkbox"
                  aria-label="新しい選択肢は受注"
                  checked={isWon}
                  onChange={(e) => {
                    setIsWon(e.target.checked)
                    setAddError(null)
                  }}
                  className={CHECKBOX_CLASS}
                />
                受注
              </label>
              <label className={CHECK_LABEL_CLASS}>
                <input
                  type="checkbox"
                  aria-label="新しい選択肢は受注後の手続き中"
                  checked={isPostWin}
                  onChange={(e) => {
                    setIsPostWin(e.target.checked)
                    setAddError(null)
                  }}
                  className={CHECKBOX_CLASS}
                />
                受注後の手続き中
              </label>
              <label className={CHECK_LABEL_CLASS}>
                確度（%）
                <input
                  type="number"
                  min={0}
                  max={100}
                  aria-label="新しい選択肢の確度"
                  value={probability}
                  onChange={(e) => {
                    setProbability(e.target.value)
                    setAddError(null)
                  }}
                  className={`w-20 ${INPUT_CLASS}`}
                />
              </label>
              <label className={CHECK_LABEL_CLASS}>
                売上予測分類
                <select
                  aria-label="新しい選択肢の売上予測分類"
                  value={forecast}
                  onChange={(e) => setForecast(e.target.value)}
                  className={`${INPUT_CLASS} w-auto`}
                >
                  {FORECAST_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          {kind === 'lead_status' && (
            <label className={CHECK_LABEL_CLASS}>
              <input
                type="checkbox"
                aria-label="新しい選択肢は取引開始済み"
                checked={isConverted}
                onChange={(e) => setIsConverted(e.target.checked)}
                className={CHECKBOX_CLASS}
              />
              取引開始済み
            </label>
          )}
        </div>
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
