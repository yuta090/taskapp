'use client'

import { useState } from 'react'
import { useSfSync } from '@/lib/hooks/useSfSync'
import type { SyncObject } from '@/lib/crm/sf-sync/ids'
import {
  applyStopReasonText,
  canConfirmRun,
  parseApplyCounts,
  parseDryCounts,
  parseMissingFields,
  stopReasonText,
  isFieldSelected,
  toggleField,
  toggleObject,
  type DryObjectCounts,
  type DryResult,
  type DrySample,
  type SfApproval,
  type SyncSettingsView,
} from '@/lib/crm/sf-sync/view'

const PRIMARY_BUTTON_CLASS =
  'h-8 rounded-md px-3 text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-500 transition-colors disabled:opacity-40 disabled:hover:bg-indigo-600'
const SMALL_BUTTON_CLASS =
  'h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors disabled:opacity-40'

const OBJECT_LABEL: Record<SyncObject, string> = { Account: '取引先', Contact: '責任者' }

/** ルートの失敗の列挙 → 画面の文言。知らない値は一般の文言 */
const ERROR_TEXT: Record<string, string> = {
  forbidden: '権限がありません。上の表で自分の「編集」のチェックを確かめてください。',
  mfa_required: '二要素認証のコードを入れ直してから、もう一度お試しください。',
  invalid_body: '設定の内容が正しくありません。画面を読み込み直してください。',
  not_connected: 'Salesforce につながっていません。先に接続してください。',
  needs_reauth: 'Salesforce への接続が切れています。つなぎ直してください。',
  no_settings: '設定がまだ保存されていません。',
  already_running: '予行がすでに実行中です。終わるまでお待ちください。',
  temporary: 'Salesforce に一時的につながりません。少し待ってからお試しください。',
  config_error: 'Salesforce との接続の設定に問題があります。管理者に連絡してください。',
  sf_error: 'Salesforce から読み取れませんでした。少し待ってからお試しください。',
  not_confirmable: 'この予行では確定できません。設定か接続が変わった可能性があります。予行をもう一度実行してください。',
  not_found: '予行の記録が見つかりません。予行をもう一度実行してください。',
  not_confirmed: '確定されていないため、同期できません。予行を実行して確定してください。',
}

/** 今すぐ同期の失敗だけ、予行ではなく同期の言葉にする */
const SYNC_NOW_ERROR_TEXT: Record<string, string> = {
  already_running: '同期がすでに実行中です。終わるまでお待ちください。',
}

function errorText(err: unknown, fallback: string): string {
  const code = err instanceof Error ? err.message : ''
  return ERROR_TEXT[code] ?? fallback
}

const num = (n: number) => n.toLocaleString('en-US')

const REASON_TEXT: Record<string, string> = {
  ambiguous_match: '同じ名前の行が複数あり、決められない',
  invalid_id: 'Salesforce の ID が正しくない',
  required_empty: '必須の項目が空',
  too_long: '長すぎて入らない',
  invalid_value: '値が正しくない',
}

const KIND_TEXT: Record<DrySample['kind'], string> = { create: '作る', rewrite: '書き換える', unmappable: '写せない' }

function formatDateTime(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('ja-JP')
}

interface Props {
  spaceId: string
  /** いまの接続の Salesforce 組織 ID（最後の予行をこの組織のものに絞る） */
  sfOrgId: string
}

/**
 * プロジェクト設定「営業」の Salesforce 同期（取り込み）。
 * 向きは「取り込みだけ」。対象（取引先・責任者）と項目はチェックを変えた瞬間に保存する（保存ボタンは無い）。
 * 予行は Salesforce の件数と差を調べるだけで、データは何も変えない。結果は件数だけを出し、顧客の値・メールは出さない。
 * 裁定: .claude/handoffs/crm/pr21-sf-import-decision.md（21a）
 */
export function SalesforceSyncSettings({ spaceId, sfOrgId }: Props) {
  const sync = useSfSync({ spaceId, sfOrgId })
  const [notice, setNotice] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [syncStarting, setSyncStarting] = useState(false)

  const { effective, catalogs } = sync

  const save = async (next: SyncSettingsView) => {
    if (next === effective) return
    setNotice(null)
    try {
      await sync.saveSettings(next)
    } catch (err) {
      setNotice(errorText(err, '保存できませんでした。もう一度お試しください。'))
    }
  }

  const runConfirm = async (runId: string) => {
    if (confirming || sync.saving || sync.saveError) return
    setConfirming(true)
    setNotice(null)
    try {
      await sync.confirm(runId)
    } catch (err) {
      setNotice(errorText(err, '確定できませんでした。もう一度お試しください。'))
    } finally {
      setConfirming(false)
    }
  }

  const runSyncNow = async () => {
    if (syncStarting || sync.applyRunning) return
    setSyncStarting(true)
    setNotice(null)
    try {
      await sync.startSyncNow()
    } catch (err) {
      const code = err instanceof Error ? err.message : ''
      setNotice(SYNC_NOW_ERROR_TEXT[code] ?? errorText(err, '同期を始められませんでした。もう一度お試しください。'))
    } finally {
      setSyncStarting(false)
    }
  }

  const runDry = async () => {
    if (starting || sync.running || sync.saving || sync.saveError) return
    setStarting(true)
    setNotice(null)
    try {
      await sync.startDryRun()
    } catch (err) {
      setNotice(errorText(err, '予行を始められませんでした。もう一度お試しください。'))
    } finally {
      setStarting(false)
    }
  }

  return (
    <div data-testid="crm-sf-sync" className="mt-4 rounded-lg border border-gray-200 px-3 py-3">
      <h4 className="text-xs font-medium text-gray-900">取り込みの設定</h4>
      <p className="mt-0.5 text-xs text-gray-500">変えるとすぐ保存されます。Salesforce の値が TaskApp に入ります。</p>

      {notice && (
        <p role="alert" className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {notice}
        </p>
      )}

      {sync.isPending ? (
        <div data-testid="crm-sf-sync-loading" className="mt-3 h-24 rounded-lg bg-gray-100 animate-pulse" />
      ) : sync.isError ? (
        <p data-testid="crm-sf-sync-error" className="mt-3 text-xs text-gray-600">
          設定を読み込めませんでした。画面を読み込み直してください。
        </p>
      ) : (
        <>
          <fieldset className="mt-3">
            <legend className="text-xs text-gray-700">向き</legend>
            <div className="mt-1.5 flex flex-col gap-1.5">
              <label className="inline-flex items-center gap-2 text-xs text-gray-700">
                <input type="radio" name={`crm-sf-direction-${spaceId}`} checked readOnly className="h-3.5 w-3.5 accent-indigo-600" />
                取り込みだけ（Salesforce → TaskApp）
              </label>
              <label className="inline-flex items-center gap-2 text-xs text-gray-500">
                <input type="radio" name={`crm-sf-direction-${spaceId}`} disabled className="h-3.5 w-3.5" />
                書き出しだけ（準備中）
              </label>
              <label className="inline-flex items-center gap-2 text-xs text-gray-500">
                <input type="radio" name={`crm-sf-direction-${spaceId}`} disabled className="h-3.5 w-3.5" />
                双方向（準備中）
              </label>
            </div>
          </fieldset>

          <fieldset className="mt-3">
            <legend className="text-xs text-gray-700">取り込む対象</legend>
            <div className="mt-1.5 flex gap-4">
              {(['Account', 'Contact'] as const).map((o) => {
                const on = effective.objects.includes(o)
                return (
                  <label key={o} className="inline-flex items-center gap-2 text-xs text-gray-700">
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={on && effective.objects.length <= 1}
                      onChange={() => save(toggleObject(effective, o, catalogs))}
                      className="h-3.5 w-3.5 accent-indigo-600"
                    />
                    {OBJECT_LABEL[o]}
                  </label>
                )
              })}
            </div>
          </fieldset>

          <div className="mt-3">
            <p className="text-xs text-gray-700">取り込む項目</p>
            {sync.fieldsPending ? (
              <div data-testid="crm-sf-fields-loading" className="mt-1.5 h-16 rounded-lg bg-gray-100 animate-pulse" />
            ) : sync.fieldsError ? (
              <div data-testid="crm-sf-fields-error" className="mt-1.5 flex items-center gap-2 text-xs text-gray-600">
                <span>{errorText(new Error(sync.fieldsError), 'Salesforce の項目の一覧を読み込めませんでした。')}</span>
                <button type="button" onClick={sync.reloadFields} className={SMALL_BUTTON_CLASS}>
                  読み込み直す
                </button>
              </div>
            ) : (
              effective.objects.map((o) => (
                <div key={o} data-testid={`crm-sf-fields-${o}`} className="mt-2">
                  <p className="text-xs font-medium text-gray-900">{OBJECT_LABEL[o]}</p>
                  <ul className="mt-1 grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
                    {(catalogs?.[o] ?? []).map((c) => {
                      const checked = isFieldSelected(effective, o, c.name)
                      return (
                        <li key={c.name} className="flex items-center gap-2 text-xs">
                          <label className={`inline-flex items-center gap-2 ${c.selectable ? 'text-gray-700' : 'text-gray-500'}`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={!c.selectable || c.required}
                              onChange={() => save(toggleField(effective, o, c.name, catalogs))}
                              className="h-3.5 w-3.5 accent-indigo-600"
                            />
                            <span>{c.label}</span>
                          </label>
                          {c.required && <span className="text-[11px] text-gray-500">必須</span>}
                          {!c.selectable && <span className="text-[11px] text-gray-500">取り込めません</span>}
                        </li>
                      )
                    })}
                  </ul>
                </div>
              ))
            )}
          </div>

          <div className="mt-4 border-t border-gray-100 pt-3">
            <div className="flex items-center gap-3">
              <button type="button" disabled={starting || sync.running || sync.saving || sync.saveError !== null} onClick={runDry} className={PRIMARY_BUTTON_CLASS}>
                予行を実行
              </button>
              <p className="text-xs text-gray-500">予行では、データは何も変わりません。件数だけを調べます。</p>
            </div>
            {(sync.saving || sync.saveError !== null) && (
              <p data-testid="crm-sf-save-blocked" className="mt-2 text-xs text-gray-600">
                {sync.saving
                  ? '設定を保存しています。保存が終わってから予行を実行できます。'
                  : '設定を保存できていないため、予行は実行できません。項目を選び直して保存し直すか、画面を読み込み直してください。'}
              </p>
            )}
            <DryRunStatus run={sync.lastRun} stale={sync.stale} />
            {canConfirmRun(sync.lastRun, sync.approval, Date.now()) && sync.lastRun && (
              <ConfirmBox
                intervalMinutes={sync.approval?.intervalMinutes ?? 15}
                disabled={confirming || sync.saving || sync.saveError !== null}
                onConfirm={() => runConfirm(sync.lastRun!.id)}
              />
            )}
          </div>

          <SyncStatus
            approval={sync.approval}
            lastApply={sync.lastApply}
            applyRunning={sync.applyRunning}
            starting={syncStarting}
            onSyncNow={runSyncNow}
          />
        </>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 予行の状態と結果
// ---------------------------------------------------------------------------

function DryRunStatus({ run, stale }: { run: ReturnType<typeof useSfSync>['lastRun']; stale: boolean }) {
  if (!run) return null
  if ((run.state === 'queued' || run.state === 'running') && !stale) {
    return (
      <p data-testid="crm-sf-dry-running" role="status" className="mt-3 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700">
        Salesforce の件数と差を調べています。件数が多いと数分かかります。
      </p>
    )
  }
  const result = run.state === 'done' ? parseDryCounts(run.counts) : null
  if (!result) {
    const text =
      run.state === 'done'
        ? '前回の予行の結果を読み取れませんでした。もう一度実行してください。'
        : stopReasonText(run.state === 'queued' || run.state === 'running' ? 'heartbeat_lost' : run.stop_reason)
    const missing = run.state === 'stopped' && run.stop_reason === 'field_missing' ? parseMissingFields(run.counts) : []
    return (
      <p data-testid="crm-sf-dry-stopped" className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-gray-700">
        {text}
        {missing.length > 0 && <span className="mt-1 block font-mono">{missing.join('・')}</span>}
      </p>
    )
  }
  return <DryResultView result={result} finishedAt={run.finished_at} />
}

function CountsLine({ label, c }: { label: string | null; c: DryObjectCounts }) {
  return (
    <div className="mt-2">
      {label && <p className="text-xs font-medium text-gray-900">{label}</p>}
      <p className="text-xs text-gray-700">
        作る {num(c.create)} 件・書き換える {num(c.rewrite)} 件（うち CSV で取り込んだ行 {num(c.csvRewrite)} 件）・写せない {num(c.unmappable)} 件
      </p>
      <p className="text-xs text-gray-500">
        {c.truncated ? `調べた ${num(c.checked)} 行の結果です。` : ''}Salesforce の総数 {num(c.sfTotal)} 件
        {c.same > 0 ? `・変わらない ${num(c.same)} 件` : ''}
        {c.deleted > 0 ? `・Salesforce で削除済み ${num(c.deleted)} 件` : ''}
        {c.ownerUnmapped > 0 ? `・担当者が対応づかない ${num(c.ownerUnmapped)} 件` : ''}
        {c.unresolvedRefs > 0 ? `・親の取引先が見つからない ${num(c.unresolvedRefs)} 件` : ''}
      </p>
    </div>
  )
}

function DryResultView({ result, finishedAt }: { result: DryResult; finishedAt: string | null }) {
  const objects = (Object.keys(result.byObject) as SyncObject[]).filter((o) => result.byObject[o])
  return (
    <div data-testid="crm-sf-dry-result" className="mt-3 rounded-md border border-gray-200 px-3 py-2">
      <p className="text-xs text-gray-500">前回の予行{finishedAt ? `（${formatDateTime(finishedAt)}）` : ''}</p>
      {objects.length > 0 ? (
        objects.map((o) => <CountsLine key={o} label={OBJECT_LABEL[o]} c={result.byObject[o]!} />)
      ) : (
        <CountsLine label={null} c={result.total} />
      )}
      {result.users && (
        <p className="mt-2 text-xs text-gray-700">
          担当者の自動対応: 一致 {num(result.users.matched)} 人・Salesforce だけにいる人 {num(result.users.unmatchedSf)} 人・TaskApp
          だけにいる人 {num(result.users.unmatchedMembers)} 人
          {result.users.ambiguous > 0 ? `・候補が複数 ${num(result.users.ambiguous)} 人` : ''}
        </p>
      )}
      {result.samples.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-gray-600">内訳の見本（最大 20 件）</summary>
          <ul className="mt-1 space-y-0.5">
            {result.samples.map((s, i) => (
              <li key={`${s.sfId ?? 'invalid'}-${i}`} className="text-xs text-gray-600">
                {OBJECT_LABEL[s.object]} <span className="font-mono">{s.sfId ?? '（ID が正しくない）'}</span>・{KIND_TEXT[s.kind]}
                {s.reason ? `（${REASON_TEXT[s.reason] ?? s.reason}）` : s.fields.length > 0 ? `（${s.fields.join('・')}）` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 確定と同期（PR21b）。設計: .claude/handoffs/crm/pr21b-apply-design.md の 3・6・7
// ---------------------------------------------------------------------------

function ConfirmBox({ intervalMinutes, disabled, onConfirm }: { intervalMinutes: number; disabled: boolean; onConfirm: () => void }) {
  return (
    <div data-testid="crm-sf-confirm" className="mt-3 rounded-md border border-indigo-200 bg-indigo-50 px-3 py-2">
      <p className="text-xs text-gray-700">
        この予行の内容で確定すると、{intervalMinutes} 分ごとに Salesforce から取り込みます。取り込んだ行の選んだ項目は、TaskApp
        では書き換えられなくなります（Salesforce で直してください）。
      </p>
      <button type="button" disabled={disabled} onClick={onConfirm} className={`mt-2 ${PRIMARY_BUTTON_CLASS}`}>
        確定して同期を始める
      </button>
    </div>
  )
}

function SyncStatus({
  approval,
  lastApply,
  applyRunning,
  starting,
  onSyncNow,
}: {
  approval: SfApproval | null
  lastApply: ReturnType<typeof useSfSync>['lastApply']
  applyRunning: boolean
  starting: boolean
  onSyncNow: () => void
}) {
  const state = approval?.state ?? 'unconfirmed'
  return (
    <div className="mt-4 border-t border-gray-100 pt-3">
      <h4 className="text-xs font-medium text-gray-900">同期</h4>
      <div data-testid="crm-sf-sync-state" className="mt-1">
        {state === 'confirmed' ? (
          <div className="flex items-center gap-3">
            <p className="text-xs text-gray-700">
              {approval!.intervalMinutes} 分ごとに取り込んでいます
              {approval!.approvedAt ? `（${formatDateTime(approval!.approvedAt)} に確定）` : ''}。設定を変えると同期が止まります。
            </p>
            <button type="button" disabled={starting || applyRunning} onClick={onSyncNow} className={`shrink-0 ${SMALL_BUTTON_CLASS}`}>
              今すぐ同期
            </button>
          </div>
        ) : state === 'paused' ? (
          <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-gray-700">
            同期は止まっています。予行を実行して、結果を確かめてから確定し直すと再開します。
          </p>
        ) : (
          <p className="text-xs text-gray-500">まだ同期していません。予行を実行して、結果を確かめてから確定してください。</p>
        )}
      </div>
      <ApplyStatus run={lastApply} running={applyRunning} />
    </div>
  )
}

function ApplyStatus({ run, running }: { run: ReturnType<typeof useSfSync>['lastApply']; running: boolean }) {
  if (!run) return null
  if (running) {
    return (
      <p data-testid="crm-sf-apply-running" role="status" className="mt-2 rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs text-gray-700">
        Salesforce から取り込んでいます。
      </p>
    )
  }
  const counts = run.state === 'done' ? parseApplyCounts(run.counts) : null
  if (!counts) {
    const reason = run.state === 'abandoned' || run.state === 'queued' || run.state === 'running' ? 'heartbeat_lost' : run.stop_reason
    return (
      <p data-testid="crm-sf-apply-stopped" className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-gray-700">
        {run.state === 'done' ? '前回の同期の結果を読み取れませんでした。' : applyStopReasonText(reason)}
      </p>
    )
  }
  const skipped = counts.idConflict + counts.otherOrg + counts.invalid + counts.unconvertible
  return (
    <div data-testid="crm-sf-apply-result" className="mt-2 rounded-md border border-gray-200 px-3 py-2">
      <p className="text-xs text-gray-500">前回の同期{run.finished_at ? `（${formatDateTime(run.finished_at)}）` : ''}</p>
      <p className="text-xs text-gray-700">
        作った {num(counts.created)} 件・書き換えた {num(counts.updated)} 件・変わらない {num(counts.unchanged)} 件
      </p>
      {(counts.pendingRefs > 0 || skipped > 0) && (
        <p className="text-xs text-gray-500">
          {counts.pendingRefs > 0 ? `親の取引先を待っている ${num(counts.pendingRefs)} 件（次回以降につなぎます）` : ''}
          {counts.pendingRefs > 0 && skipped > 0 ? '・' : ''}
          {skipped > 0 ? `取り込めなかった ${num(skipped)} 件（Salesforce で値を直すと、次の同期で取り込みます）` : ''}
        </p>
      )}
    </div>
  )
}
