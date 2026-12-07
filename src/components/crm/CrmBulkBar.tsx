'use client'

import { useEffect, useRef, useState } from 'react'
import { CheckSquare, X as XIcon } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { BULK_UPDATE_MAX, runBulkUpdate, type CrmUpdateOptions } from '@/lib/crm/bulkUpdate'

/** 一覧のツールバーに置く「選択」ボタン（編集できる人にだけ出す） */
export function CrmSelectModeButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label="まとめて変更"
      title="複数の行の担当などをまとめて変える"
      className={`flex flex-shrink-0 items-center gap-1 h-7 px-2.5 text-xs font-medium rounded-md border transition-colors ${
        active ? 'bg-indigo-50 border-indigo-300 text-indigo-ink' : 'bg-surface border-gray-200 text-gray-700 hover:bg-gray-50'
      }`}
    >
      <CheckSquare className="text-sm" aria-hidden />
      <span>{active ? '選択中' : '選択'}</span>
    </button>
  )
}

interface Option {
  value: string
  label: string
}

interface CrmBulkBarProps {
  /** 選んでいる行（見えている行だけ。一覧の順） */
  selectedIds: readonly string[]
  /** 見えている行の数（「すべて選ぶ」の件数） */
  visibleCount: number
  allChecked: boolean
  onToggleAll: () => void
  onExit: () => void
  /** 変えられた行を選択から外す */
  onDeselect: (ids: readonly string[]) => void
  /** まとめて変えている間は true（一覧側で選び直し・抜けるのを止める） */
  onBusyChange: (busy: boolean) => void
  owners: ReadonlyArray<{ id: string; name: string }>
  /** options はフックの 1 件の更新関数へそのまま渡す（一覧に無い行は失敗にし、送る直前にまだ対象か確かめる） */
  updateOwner: (id: string, ownerId: string, options: CrmUpdateOptions) => Promise<unknown>
  /** フェーズ（商談だけ）。渡したときだけ出す */
  stages?: readonly Option[]
  updateStage?: (id: string, stageName: string, options: CrmUpdateOptions) => Promise<unknown>
}

const SELECT_CLASS =
  'h-7 px-2 text-xs text-gray-700 bg-surface border border-gray-200 rounded-md disabled:opacity-40 disabled:cursor-not-allowed'

/**
 * 選択モードのあいだ一覧の下に出す、まとめて変えるバー（タスク一覧の型）。
 * 1 件ずつの更新を選んだ行の分だけ呼ぶ。変えられた行は選択から外し、失敗した行は選んだまま件数と理由を出す
 * （もう一度選び直して試せるように）。
 */
export function CrmBulkBar({
  selectedIds,
  visibleCount,
  allChecked,
  onToggleAll,
  onExit,
  onDeselect,
  onBusyChange,
  owners,
  updateOwner,
  stages,
  updateStage,
}: CrmBulkBarProps) {
  // 実行中に絞り込みが変わったら、まだ送っていない行のうち見えなくなった行は送らない（最新の選択と照らす）
  const latestSelected = useRef<ReadonlySet<string>>(new Set(selectedIds))
  useEffect(() => {
    latestSelected.current = new Set(selectedIds)
  }, [selectedIds])
  // バーが消えたら（選択モードを抜けた・画面を離れた）、まだ送っていない行は送らない
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const overLimit = selectedIds.length > BULK_UPDATE_MAX
  const disabled = busy || selectedIds.length === 0 || overLimit

  const stillTargeted = (id: string) => mounted.current && latestSelected.current.has(id)

  const run = async (what: string, label: string, update: (id: string, options: CrmUpdateOptions) => Promise<unknown>) => {
    const ids = [...selectedIds]
    if (ids.length === 0 || ids.length > BULK_UPDATE_MAX) return
    setBusy(true)
    onBusyChange(true)
    setFailure(null)
    try {
      const { succeeded, failed, skipped } = await runBulkUpdate(
        ids,
        // 更新関数の中で前の保存を待つ行もあるので、送る直前にもう一度確かめてもらう
        // （フックは shouldSend を渡されたら、確かめてから手元へ入れる。この変更で絞り込みから外れても止まらない）
        (id) => update(id, { requireRow: true, shouldSend: () => stillTargeted(id) }),
        { shouldRun: stillTargeted }
      )
      if (succeeded.length > 0) {
        onDeselect(succeeded)
        toast.success(`${succeeded.length} 件の${what}を「${label}」にしました`)
      }
      const notes: string[] = []
      if (failed.length > 0) notes.push(`${failed.length} 件は変えられませんでした（${failed[0].message}）`)
      // 見送る理由は「絞り込みで見えなくなった」だけでなく「同じ行の前の保存が失敗した」もある
      if (skipped.length > 0) {
        notes.push(`送るのを見送った ${skipped.length} 件は変えていません（対象から外れた・前の保存が失敗したなど）`)
      }
      if (notes.length > 0) {
        // バーが消えていたら、結果を出す場所が無いので toast で知らせる
        if (mounted.current) setFailure(notes.join('。'))
        else toast.error(notes.join('。'))
      }
    } finally {
      setBusy(false)
      onBusyChange(false)
    }
  }

  return (
    <div
      role="region"
      aria-label="まとめて変更"
      className="flex-shrink-0 flex flex-wrap items-center gap-3 border-t border-gray-200 bg-gray-50 px-4 py-2"
    >
      <span className="text-xs font-medium text-gray-700 tabular-nums">{`${selectedIds.length} 件選択`}</span>
      <button
        type="button"
        onClick={onToggleAll}
        disabled={busy || visibleCount === 0}
        className="text-xs text-gray-600 underline-offset-2 hover:underline disabled:opacity-40"
      >
        {allChecked ? 'すべて外す' : `表示中の ${visibleCount.toLocaleString('ja-JP')} 件をすべて選ぶ`}
      </button>

      <div className="h-4 w-px bg-gray-300" />

      <select
        aria-label="担当をまとめて変える"
        value=""
        disabled={disabled}
        onChange={(e) => {
          const ownerId = e.target.value
          if (ownerId === '') return
          const name = owners.find((o) => o.id === ownerId)?.name ?? ''
          void run('担当', name, (id, options) => updateOwner(id, ownerId, options))
        }}
        className={SELECT_CLASS}
      >
        <option value="">担当を変える</option>
        {owners.map((o) => (
          <option key={o.id} value={o.id}>
            {o.name}
          </option>
        ))}
      </select>

      {stages && updateStage && (
        <select
          aria-label="フェーズをまとめて変える"
          value=""
          disabled={disabled}
          onChange={(e) => {
            const stageName = e.target.value
            if (stageName === '') return
            const label = stages.find((s) => s.value === stageName)?.label ?? stageName
            void run('フェーズ', label, (id, options) => updateStage(id, stageName, options))
          }}
          className={SELECT_CLASS}
        >
          <option value="">フェーズを変える</option>
          {stages.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      )}

      {overLimit && (
        <span className="text-xs text-gray-500">{`まとめて変えられるのは ${BULK_UPDATE_MAX} 件までです`}</span>
      )}
      {busy && (
        <span role="status" className="text-xs text-gray-500">
          変更中…
        </span>
      )}
      {failure && !busy && (
        <span role="alert" className="text-xs text-red-600">
          {failure}
        </span>
      )}

      <div className="flex-1" />
      <button
        type="button"
        onClick={onExit}
        disabled={busy}
        className="flex items-center gap-1 px-2 py-1 text-xs text-gray-500 hover:text-gray-700 hover:bg-surface rounded transition-colors disabled:opacity-40"
      >
        <XIcon className="text-xs" aria-hidden />
        選択をやめる
      </button>
    </div>
  )
}
