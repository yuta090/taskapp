'use client'

import { useRef, useState } from 'react'
import { AccountPicker } from '@/components/crm/AccountPicker'
import { INPUT_CLASS, LABEL_CLASS } from '@/components/crm/InspectorField'
import type { AccountSearchRow } from '@/lib/crm/accountSearch'
import { defaultOpportunityNameFor } from '@/lib/crm/leadFields'
import type { ConvertLeadInput } from '@/lib/hooks/useCrmLeads'

interface LeadConvertPanelProps {
  /** リードの会社名（新しい取引先名・商談名の既定） */
  company: string
  /** 取引先の全件（「既存」の候補） */
  accounts: ReadonlyArray<AccountSearchRow>
  /** 担当にできる人 */
  owners: ReadonlyArray<{ id: string; name: string }>
  /** 担当の既定（リードの担当 → 自分 → 未設定の順に、呼び出し側が決めて渡す） */
  defaultOwnerId: string | null
  /** 取引を開始する。成功したら true（呼び出し側が画面を切り替える）、失敗したら false（通知は呼び出し側が出す） */
  onConvert: (input: ConvertLeadInput) => Promise<boolean>
  onCancel: () => void
}

/**
 * 取引の開始のパネル。リードの Inspector の中に開く（モーダルは使わない）。
 * 押したあとは通信が終わるまで押し直せない。
 */
export function LeadConvertPanel({ company, accounts, owners, defaultOwnerId, onConvert, onCancel }: LeadConvertPanelProps) {
  const [mode, setMode] = useState<'new' | 'existing'>('new')
  const [accountName, setAccountName] = useState(company)
  const [accountId, setAccountId] = useState<string | null>(null)
  const [createOpportunity, setCreateOpportunity] = useState(true)
  const [opportunityName, setOpportunityName] = useState(defaultOpportunityNameFor(company))
  const [ownerId, setOwnerId] = useState(owners.some((o) => o.id === defaultOwnerId) ? (defaultOwnerId ?? '') : '')
  const [busy, setBusy] = useState(false)
  // state の更新は次の描画までかかるので、連打は ref でも止める
  const busyRef = useRef(false)

  const canSubmit = mode === 'new' ? accountName.trim() !== '' : accountId != null

  const submit = async () => {
    if (busyRef.current || !canSubmit) return
    busyRef.current = true
    setBusy(true)
    try {
      await onConvert({
        accountId: mode === 'existing' ? accountId : null,
        accountName: mode === 'new' ? accountName.trim() : null,
        createOpportunity,
        opportunityName: createOpportunity ? opportunityName.trim() : null,
        ownerId: ownerId === '' ? null : ownerId,
      })
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <section aria-label="取引の開始" className="rounded-md border border-indigo-100 bg-indigo-50 px-3 py-3 space-y-3">
      <h3 className="text-xs font-semibold text-gray-900">取引を開始する</h3>
      <p className="text-2xs text-gray-600">リードから、取引先・責任者・商談を作ります。開始すると、このリードは直せなくなります。</p>

      <fieldset className="space-y-2">
        <legend className={LABEL_CLASS}>取引先</legend>
        <label className="flex items-center gap-2 text-sm text-gray-900">
          <input type="radio" name="convert-account-mode" checked={mode === 'new'} onChange={() => setMode('new')} />
          新しく作る
        </label>
        {mode === 'new' && (
          <input
            type="text"
            aria-label="取引先名"
            value={accountName}
            onChange={(e) => setAccountName(e.target.value)}
            className={INPUT_CLASS}
          />
        )}
        <label className="flex items-center gap-2 text-sm text-gray-900">
          <input type="radio" name="convert-account-mode" checked={mode === 'existing'} onChange={() => setMode('existing')} />
          既存の取引先に入れる
        </label>
        {mode === 'existing' && (
          <AccountPicker accounts={accounts} value={accountId} onChange={setAccountId} ariaLabel="既存の取引先" placeholder="取引先を検索" />
        )}
      </fieldset>

      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm text-gray-900">
          <input type="checkbox" checked={createOpportunity} onChange={(e) => setCreateOpportunity(e.target.checked)} />
          商談を作る
        </label>
        {createOpportunity && (
          <input
            type="text"
            aria-label="商談名"
            value={opportunityName}
            onChange={(e) => setOpportunityName(e.target.value)}
            className={INPUT_CLASS}
          />
        )}
      </div>

      <label className={LABEL_CLASS}>
        担当
        <select aria-label="担当" value={ownerId} onChange={(e) => setOwnerId(e.target.value)} className={`mt-1 ${INPUT_CLASS} font-normal`}>
          <option value="">未設定</option>
          {owners.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
      </label>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy || !canSubmit}
          className="h-8 rounded-md px-3 text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          取引を開始
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="h-8 rounded-md px-3 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 disabled:opacity-50 transition-colors"
        >
          やめる
        </button>
      </div>
    </section>
  )
}
