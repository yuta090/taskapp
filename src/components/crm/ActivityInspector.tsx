'use client'

import { useState } from 'react'
import { X as XIcon } from '@phosphor-icons/react'
import { CustomFieldsSection, type CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import { Field, INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import {
  ACTIVITY_PRIORITIES,
  fromJstInputValue,
  plusHours,
  shiftEnd,
  sortedStatuses,
  toJstInputValue,
} from '@/lib/crm/activityFields'
import { reminderPatch } from '@/lib/crm/todoReminder'
import type { CrmActivity, CrmActivityUpdate, CrmTaskStatus } from '@/types/database'

export interface ActivityOwnerOption {
  id: string
  name: string
}

/** 関連先（商談・取引先・責任者）。押すと、その Inspector へ移る */
export interface ActivityRelated {
  kind: 'opportunity' | 'account' | 'contact'
  id: string
  name: string
}

const RELATED_LABEL: Record<ActivityRelated['kind'], string> = {
  opportunity: '商談',
  account: '取引先',
  contact: '責任者',
}

/**
 * 行動の開始・終了の 1 項目（日本時間）。datetime-local（終日なら date）。
 * 打っている途中では保存せず、外れたら・Enter で確定する。onCommit が false を返す（受け付けない）と元の値に戻す。
 */
function EventTimeInput({
  label,
  value,
  allDay,
  canEdit,
  onCommit,
}: {
  label: string
  /** DB の時刻（時差つきの文字列） */
  value: string | null
  allDay: boolean
  canEdit: boolean
  /** 入力が読めなければ null。受け付けたら true */
  onCommit: (iso: string | null) => boolean
}) {
  const current = toJstInputValue(value, allDay)
  const [draft, setDraft] = useState(current)
  // 別の人の更新や保存の結果で値が変わったら、入力欄もそれに追いつく（描画中に直す定石。effect は使わない）
  const [seen, setSeen] = useState(current)
  if (seen !== current) {
    setSeen(current)
    setDraft(current)
  }

  if (!canEdit) {
    return (
      <div>
        <span className={LABEL_CLASS}>{label}</span>
        <p className="text-sm text-gray-900 min-h-5">
          {current !== '' ? current.replaceAll('-', '/').replace('T', ' ') : <span className="text-gray-400">未設定</span>}
        </p>
      </div>
    )
  }

  const commit = () => {
    if (draft === current) return
    if (!onCommit(fromJstInputValue(draft))) setDraft(current)
  }

  return (
    <label className={LABEL_CLASS}>
      {label}
      <input
        type={allDay ? 'date' : 'datetime-local'}
        aria-label={label}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) commit()
        }}
        className={`mt-1 ${INPUT_CLASS} font-normal`}
      />
    </label>
  )
}

interface ActivityInspectorProps {
  activity: CrmActivity
  statuses: readonly CrmTaskStatus[]
  owners: readonly ActivityOwnerOption[]
  related: readonly ActivityRelated[]
  canEdit: boolean
  canDelete: boolean
  onUpdate: (patch: CrmActivityUpdate) => Promise<void> | void
  onDelete: () => Promise<void> | void
  onClose: () => void
  onOpenRelated?: (target: { kind: ActivityRelated['kind']; id: string }) => void
  /** その他の項目（カスタム項目）の節。渡さなければ出さない */
  customFieldsSection?: CustomFieldsSectionData
  /** 別の画面（商談・取引先・責任者の Inspector）から開いたときの戻り先 */
  back?: { label: string; onBack: () => void }
}

/**
 * 活動（ToDo・行動）の Inspector（右の 400px）。行動（Event）は、状況・優先度・期日の代わりに開始・終了・終日・場所を出す。項目をその場で直す（保存ボタンは無く、外れたら・選んだら保存）。
 * 見るだけの人には入力欄を出さない。削除は中の確認ボックス（モーダルにしない）。
 * 活動が切り替わったときの入力・削除確認の状態は、呼び出し側が key={activity.id} で作り直して捨てる。
 */
export function ActivityInspector({
  activity,
  statuses,
  owners,
  related,
  canEdit,
  canDelete,
  onUpdate,
  onDelete,
  onClose,
  onOpenRelated,
  customFieldsSection,
  back,
}: ActivityInspectorProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [timeError, setTimeError] = useState<string | null>(null)
  // アラームの保存（オン・オフ・日時）の最中の ToDo。終わる前に次の保存を送ると、遅れて届く先の保存が後から上書きするため、
  // その ToDo のチェックボックスと日時は終わるまで操作できない
  const [reminderSavingIds, setReminderSavingIds] = useState<ReadonlySet<string>>(new Set())
  const reminderSaving = reminderSavingIds.has(activity.id)
  const isEvent = activity.sobject === 'Event'
  const kindLabel = isEvent ? '行動' : 'ToDo'
  const orderedStatuses = sortedStatuses(statuses)
  const statusLabel = orderedStatuses.find((s) => s.api_name === activity.status)?.label ?? activity.status ?? ''
  const ownerKnown = activity.owner_id == null || owners.some((o) => o.id === activity.owner_id)
  const ownerName = activity.owner_id == null ? '' : (owners.find((o) => o.id === activity.owner_id)?.name ?? '（確認できない人）')

  const saveReminder = (patch: CrmActivityUpdate) => {
    if (reminderSaving) return
    const id = activity.id
    setReminderSavingIds((ids) => new Set(ids).add(id))
    Promise.resolve(onUpdate(patch))
      .catch(() => {})
      .finally(() =>
        setReminderSavingIds((ids) => {
          const next = new Set(ids)
          next.delete(id)
          return next
        })
      )
  }

  // 開始を動かしたら、終了も同じ幅だけずらす（終了が開始より前にならない）
  const commitStart = (iso: string | null): boolean => {
    if (iso == null) return false
    setTimeError(null)
    const end = activity.end_at
    onUpdate(activity.start_at && end ? { start_at: iso, end_at: shiftEnd(activity.start_at, iso, end) } : { start_at: iso })
    return true
  }
  const commitEnd = (iso: string | null): boolean => {
    if (iso == null) return false
    if (activity.start_at && new Date(iso).getTime() < new Date(activity.start_at).getTime()) {
      setTimeError('終了は開始より後にしてください')
      return false
    }
    setTimeError(null)
    onUpdate({ end_at: iso })
    return true
  }
  // 終日: 開始・終了を日付だけ（0:00）にする。外すときは、終了が開始以前なら 1 時間後にする
  const toggleAllDay = (next: boolean) => {
    setTimeError(null)
    const start = activity.start_at
    const end = activity.end_at
    if (next) {
      const day = (iso: string | null) => (iso ? fromJstInputValue(toJstInputValue(iso, true)) : null)
      const startDay = day(start)
      const endDay = day(end) ?? startDay
      onUpdate({ is_all_day: true, ...(startDay ? { start_at: startDay } : {}), ...(endDay ? { end_at: endDay } : {}) })
      return
    }
    const endsBefore = start != null && (end == null || new Date(end).getTime() <= new Date(start).getTime())
    onUpdate({ is_all_day: false, ...(endsBefore && start ? { end_at: plusHours(start, 1) } : {}) })
  }

  return (
    <div className="h-full flex flex-col bg-surface" data-testid="crm-activity-inspector">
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
        <span className="text-xs text-gray-500 flex-shrink-0">{kindLabel}</span>
        <h2 className="flex-1 min-w-0 truncate text-sm font-semibold text-gray-900">{activity.subject}</h2>
        {activity.is_closed && (
          <span className="text-2xs text-gray-500 border border-gray-200 rounded px-1.5 py-0.5 flex-shrink-0">完了</span>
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
          <Field label="件名" value={activity.subject} canEdit={canEdit} required onCommit={(next) => void onUpdate({ subject: next })} />

          {!isEvent && (
            <>
              {canEdit ? (
                <label className={LABEL_CLASS}>
                  期日
                  <input
                    type="date"
                    aria-label="期日"
                    value={activity.activity_date ?? ''}
                    onChange={(e) => void onUpdate({ activity_date: e.target.value === '' ? null : e.target.value })}
                    className={`mt-1 ${INPUT_CLASS} font-normal`}
                  />
                </label>
              ) : (
                <div>
                  <span className={LABEL_CLASS}>期日</span>
                  <p className="text-sm text-gray-900 min-h-5">
                    {activity.activity_date ? activity.activity_date.replaceAll('-', '/') : <span className="text-gray-400">未設定</span>}
                  </p>
                </div>
              )}

              {/* アラーム: オンにすると既定は期日の 9:00（期日が無ければ明日の 9:00）。時刻は直せる */}
              {canEdit ? (
                <div className="space-y-2">
                  <label className="flex items-center gap-2 text-sm text-gray-900">
                    <input
                      type="checkbox"
                      aria-label="アラーム"
                      checked={activity.is_reminder_set}
                      disabled={reminderSaving}
                      onChange={(e) => saveReminder(reminderPatch(e.target.checked, activity.activity_date))}
                      className="rounded border-gray-300"
                    />
                    アラーム
                  </label>
                  {activity.is_reminder_set && (
                    <EventTimeInput
                      label="アラームの日時"
                      value={activity.reminder_at}
                      allDay={false}
                      canEdit={!reminderSaving}
                      onCommit={(iso) => {
                        if (iso == null) return false
                        saveReminder({ reminder_at: iso })
                        return true
                      }}
                    />
                  )}
                </div>
              ) : (
                <div>
                  <span className={LABEL_CLASS}>アラーム</span>
                  <p className="text-sm text-gray-900 min-h-5">
                    {activity.is_reminder_set && activity.reminder_at ? (
                      toJstInputValue(activity.reminder_at, false).replaceAll('-', '/').replace('T', ' ')
                    ) : (
                      <span className="text-gray-400">なし</span>
                    )}
                  </p>
                </div>
              )}

              {canEdit ? (
                <label className={LABEL_CLASS}>
                  状況
                  <select
                    aria-label="状況"
                    value={activity.status ?? ''}
                    onChange={(e) => void onUpdate({ status: e.target.value })}
                    className={`mt-1 ${INPUT_CLASS} font-normal`}
                  >
                    {orderedStatuses.map((s) => (
                      <option key={s.api_name} value={s.api_name}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div>
                  <span className={LABEL_CLASS}>状況</span>
                  <p className="text-sm text-gray-900 min-h-5">{statusLabel}</p>
                </div>
              )}

              {canEdit ? (
                <label className={LABEL_CLASS}>
                  優先度
                  <select
                    aria-label="優先度"
                    value={activity.priority ?? ''}
                    onChange={(e) => void onUpdate({ priority: e.target.value === '' ? null : e.target.value })}
                    className={`mt-1 ${INPUT_CLASS} font-normal`}
                  >
                    <option value="">未設定</option>
                    {activity.priority && !(ACTIVITY_PRIORITIES as readonly string[]).includes(activity.priority) && (
                      <option value={activity.priority}>{activity.priority}</option>
                    )}
                    {ACTIVITY_PRIORITIES.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <div>
                  <span className={LABEL_CLASS}>優先度</span>
                  <p className="text-sm text-gray-900 min-h-5">{activity.priority ?? <span className="text-gray-400">未設定</span>}</p>
                </div>
              )}
            </>
          )}

          {isEvent && (
            <>
              <EventTimeInput label="開始" value={activity.start_at} allDay={activity.is_all_day} canEdit={canEdit} onCommit={commitStart} />
              <EventTimeInput label="終了" value={activity.end_at} allDay={activity.is_all_day} canEdit={canEdit} onCommit={commitEnd} />
              {timeError && (
                <p role="alert" className="text-2xs text-red-600">
                  {timeError}
                </p>
              )}
              {canEdit && (
                <label className="flex items-center gap-2 text-sm text-gray-900">
                  <input
                    type="checkbox"
                    aria-label="終日"
                    checked={activity.is_all_day}
                    onChange={(e) => toggleAllDay(e.target.checked)}
                    className="rounded border-gray-300"
                  />
                  終日
                </label>
              )}
              {!canEdit && activity.is_all_day && <p className="text-xs text-gray-500">終日</p>}
              <Field label="場所" value={activity.location ?? ''} canEdit={canEdit} onCommit={(next) => void onUpdate({ location: next })} />
            </>
          )}

          {canEdit ? (
            <label className={LABEL_CLASS}>
              担当
              <select
                aria-label="担当"
                value={activity.owner_id ?? ''}
                onChange={(e) => void onUpdate({ owner_id: e.target.value === '' ? null : e.target.value })}
                className={`mt-1 ${INPUT_CLASS} font-normal`}
              >
                <option value="">未設定</option>
                {!ownerKnown && activity.owner_id && <option value={activity.owner_id}>（確認できない人）</option>}
                {owners.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <div>
              <span className={LABEL_CLASS}>担当</span>
              <p className="text-sm text-gray-900 min-h-5">{ownerName !== '' ? ownerName : <span className="text-gray-400">未設定</span>}</p>
            </div>
          )}

          <Field
            label="説明"
            value={activity.description}
            canEdit={canEdit}
            multiline
            onCommit={(next) => void onUpdate({ description: next })}
          />
        </section>

        <section aria-label="関連先" className="space-y-2">
          <h3 className="text-xs font-semibold text-gray-700">関連先</h3>
          {related.length === 0 ? (
            <p className="text-xs text-gray-400">関連先はありません</p>
          ) : (
            <ul className="-mx-2">
              {related.map((r) => (
                <li key={`${r.kind}:${r.id}`}>
                  <button
                    type="button"
                    onClick={() => onOpenRelated?.({ kind: r.kind, id: r.id })}
                    className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left text-sm hover:bg-gray-50 transition-colors"
                  >
                    <span className="flex-shrink-0 text-2xs text-gray-500 w-12">{RELATED_LABEL[r.kind]}</span>
                    <span className="text-gray-900 truncate">{r.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {customFieldsSection && <CustomFieldsSection {...customFieldsSection} canEdit={canEdit} />}

        {canDelete && (
          <section aria-label="削除" className="pt-2">
            {confirmingDelete ? (
              <div className="rounded-md border border-red-100 bg-surface p-3 space-y-2">
                <p className="text-xs text-gray-700">{`この${kindLabel}を削除します。元に戻せません。`}</p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void onDelete()}
                    className="h-7 px-2.5 text-xs font-medium rounded-md bg-red-600 text-white hover:bg-red-700 transition-colors"
                  >
                    削除する
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmingDelete(false)}
                    className="h-7 px-2.5 text-xs font-medium rounded-md border border-gray-200 text-gray-700 hover:bg-gray-50 transition-colors"
                  >
                    やめる
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingDelete(true)}
                className="h-7 px-2.5 text-xs font-medium rounded-md border border-red-100 text-red-600 hover:bg-red-50 transition-colors"
              >
                削除
              </button>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
