'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { DEFAULT_STALE_TIME_MS } from '@/lib/query/constants'
import { localTimestamp } from '@/lib/crm/time'
import { SYNC_OBJECTS, type SyncObject } from '@/lib/crm/sf-sync/ids'
import type { CatalogField } from '@/lib/crm/sf-sync/fields'
import { defaultSettings, isRunStale, toApproval, type FieldCatalogs, type SfApproval, type SyncSettingsView } from '@/lib/crm/sf-sync/view'

/**
 * プロジェクト設定「営業」の Salesforce 同期（取り込み）の設定と予行。
 * 裁定: .claude/handoffs/crm/pr21-sf-import-decision.md（21a）・確定と同期は .claude/handoffs/crm/pr21b-apply-design.md（21b）
 *
 * - 設定・最後の予行は、列を指定して読む（authenticated には列ごとの select だけ grant している）
 * - 保存ボタンは無い。チェックを変えた瞬間に画面の値を変え、サーバーへは押した順に 1 本ずつ送る
 * - 項目の一覧・保存・予行は API ルート（Cookie 認証・Origin の確認・二要素認証・権限 2 つ）を通す
 */
export interface SfRunView {
  id: string
  mode: 'dry' | 'apply'
  state: 'queued' | 'running' | 'done' | 'stopped' | 'failed' | 'abandoned'
  heartbeat_at: string | null
  started_at: string | null
  finished_at: string | null
  counts: unknown
  stop_reason: string | null
  created_at: string
}

const SETTINGS_COLUMNS = 'direction, objects, field_map, conflict_winner, state, approved_run_id, approved_at, paused_at, sync_interval_minutes'
const RUN_COLUMNS = 'id, mode, state, heartbeat_at, started_at, finished_at, counts, stop_reason, created_at'
const POLL_MS = 3000
const FIELDS_STALE_MS = 5 * 60 * 1000

export interface UseSfSyncOptions {
  spaceId: string
  /** いまの接続の Salesforce 組織 ID。最後の予行はこの組織のものだけを出す（つなぎ直しで旧組織の結果を見せない） */
  sfOrgId: string
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

export interface UseSfSyncResult {
  /** 保存済みの設定。まだ保存していなければ null */
  settings: SyncSettingsView | null
  /** 画面に出す設定。保存済みならそれ、無ければ項目の一覧から作った既定 */
  effective: SyncSettingsView
  catalogs: FieldCatalogs | null
  fieldsPending: boolean
  /** 項目の一覧が取れなかった理由（ルートの列挙）。取れていれば null */
  fieldsError: string | null
  reloadFields: () => void
  /** 設定の読み込みが一度も終わっていない間だけ true */
  isPending: boolean
  isError: boolean
  lastRun: SfRunView | null
  /** 動いている予行がある（心拍が止まったものは含めない） */
  running: boolean
  /** 最後の予行が、心拍が 10 分以上止まったまま残っている（時間切れ）。押し直せる */
  stale: boolean
  /** 設定を保存している最中（押した順に送っている間）。この間は予行を始めない */
  saving: boolean
  /** 直前の保存が失敗したときの理由（ルートの列挙）。次の保存が成功するまで残り、その間は予行を始めない */
  saveError: string | null
  /** すぐ画面に反映し、サーバーへ送る。失敗は理由（ルートの列挙）を例外で返し、読み直す */
  saveSettings: (next: SyncSettingsView) => Promise<void>
  /** 予行を始める。設定が未保存なら先に保存する。失敗は理由を例外で返す */
  startDryRun: () => Promise<void>
  /** 確定の状態。設定が未保存なら null */
  approval: SfApproval | null
  /** 予行の結果で確定する。押した瞬間に確定済みにする。失敗は理由（ルートの列挙）を例外で返し、読み直す */
  confirm: (runId: string) => Promise<void>
  /** 最後の同期（書き込み）の記録 */
  lastApply: SfRunView | null
  /** 動いている同期がある（心拍が止まったものは含めない） */
  applyRunning: boolean
  /** 今すぐ同期する。失敗は理由（ルートの列挙）を例外で返す */
  startSyncNow: () => Promise<void>
}

/** 設定の入れ物の中身。画面で変える値（view）と確定の状態（approval）を 1 回の読み込みで持つ */
type SettingsData = { view: SyncSettingsView; approval: SfApproval }

const UNCONFIRMED: SfApproval = toApproval({ state: 'unconfirmed' })

function queuedRun(id: string, mode: SfRunView['mode']): SfRunView {
  return { id, mode, state: 'queued', heartbeat_at: null, started_at: null, finished_at: null, counts: {}, stop_reason: null, created_at: localTimestamp() }
}

async function postJson(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  })
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, data }
}

function errorCodeOf(data: Record<string, unknown>): string {
  return typeof data.error === 'string' ? data.error : 'unknown'
}

function toView(row: Record<string, unknown>): SyncSettingsView {
  const objects = (Array.isArray(row.objects) ? row.objects : []).filter((o): o is SyncObject =>
    (SYNC_OBJECTS as readonly string[]).includes(o as string),
  )
  const raw = row.field_map && typeof row.field_map === 'object' && !Array.isArray(row.field_map) ? (row.field_map as Record<string, unknown>) : {}
  const fieldMap: Partial<Record<SyncObject, string[]>> = {}
  for (const o of objects) {
    const list = raw[o]
    fieldMap[o] = Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string') : []
  }
  return {
    direction: 'import',
    objects,
    fieldMap,
    conflictWinner: row.conflict_winner === 'taskapp' ? 'taskapp' : 'salesforce',
  }
}

const isActive = (run: SfRunView | null | undefined) => run?.state === 'queued' || run?.state === 'running'

/** 動いている実行だけ 3 秒ごとに読み直す。心拍が止まった実行（画面から押し直せる）は読み直さない */
export function runPollInterval(run: SfRunView | null | undefined, nowMs: number): number | false {
  return run && isActive(run) && !isRunStale(run, nowMs) ? POLL_MS : false
}

export function useSfSync({ spaceId, sfOrgId, enabled = true }: UseSfSyncOptions): UseSfSyncResult {
  const supabase = useMemo(() => createClient() as unknown as SupabaseClient, [])
  const queryClient = useQueryClient()
  const settingsKey = crmQueryKeys.sfSyncSettings(spaceId)
  const runKey = crmQueryKeys.sfSyncLastRun(spaceId, sfOrgId)
  const applyKey = crmQueryKeys.sfSyncLastApply(spaceId, sfOrgId)

  const settingsQuery = useQuery({
    queryKey: settingsKey,
    enabled,
    staleTime: DEFAULT_STALE_TIME_MS,
    queryFn: async (): Promise<SettingsData | null> => {
      const { data, error } = await supabase.from('crm_sf_sync_settings').select(SETTINGS_COLUMNS).eq('space_id', spaceId).maybeSingle()
      if (error) throw error
      if (!data) return null
      const row = data as Record<string, unknown>
      return { view: toView(row), approval: toApproval(row) }
    },
  })

  // 最後の予行と最後の同期は、同じ形で mode だけ違う。並べて読む（待ち合わせない）
  const lastRunOf = (mode: SfRunView['mode']) => async (): Promise<SfRunView | null> => {
    const { data, error } = await supabase
      .from('crm_sf_sync_runs')
      .select(RUN_COLUMNS)
      .eq('space_id', spaceId)
      .eq('sf_org_id', sfOrgId)
      .eq('mode', mode)
      .order('created_at', { ascending: false })
      .limit(1)
    if (error) throw error
    return ((data as SfRunView[] | null)?.[0] ?? null) as SfRunView | null
  }

  const runQuery = useQuery({
    queryKey: runKey,
    enabled,
    staleTime: 0,
    refetchInterval: (query) => runPollInterval(query.state.data as SfRunView | null | undefined, Date.now()),
    queryFn: lastRunOf('dry'),
  })

  const applyQuery = useQuery({
    queryKey: applyKey,
    enabled,
    staleTime: 0,
    refetchInterval: (query) => runPollInterval(query.state.data as SfRunView | null | undefined, Date.now()),
    queryFn: lastRunOf('apply'),
  })

  const fieldsQuery = useQuery({
    queryKey: crmQueryKeys.sfFields(spaceId, sfOrgId),
    enabled,
    retry: false,
    staleTime: FIELDS_STALE_MS,
    refetchOnWindowFocus: false,
    queryFn: async (): Promise<Record<SyncObject, CatalogField[]>> => {
      const { status, data } = await postJson('/api/crm/salesforce/fields', { spaceId })
      if (status !== 200 || !data.fields || typeof data.fields !== 'object') throw new Error(errorCodeOf(data))
      return data.fields as Record<SyncObject, CatalogField[]>
    },
  })

  const catalogs: FieldCatalogs | null = fieldsQuery.data ?? null
  const settings = settingsQuery.data?.view ?? null
  const approval = settingsQuery.data?.approval ?? null
  const effective = useMemo(() => settings ?? defaultSettings(catalogs), [settings, catalogs])

  // 保存は押した順に 1 本ずつ（後に押したものが先に届いて、古い値で上書きされないように）
  const chain = useRef<Promise<unknown>>(Promise.resolve())
  // 保存の結果。最後の保存が成功したときだけ予行を始められる（失敗を握りつぶして、古い設定のまま予行を動かさない）
  const [pendingSaves, setPendingSaves] = useState(0)
  const [saveError, setSaveError] = useState<string | null>(null)
  const saveErrorRef = useRef<string | null>(null)
  const recordSave = (error: string | null) => {
    saveErrorRef.current = error
    setSaveError(error)
  }

  const saveSettings = useCallback(
    (next: SyncSettingsView): Promise<void> => {
      // 設定が変われば DB は確定を外す（rpc_crm_sf_save_settings）。画面も押した瞬間に「未確定」にする
      queryClient.setQueryData<SettingsData | null>(settingsKey, () => ({ view: next, approval: UNCONFIRMED }))
      setPendingSaves((n) => n + 1)
      const run = async () => {
        try {
          const { status, data } = await postJson('/api/crm/salesforce/sync-settings', {
            spaceId,
            direction: next.direction,
            objects: next.objects,
            fieldMap: next.fieldMap,
            conflictWinner: next.conflictWinner,
          })
          if (status !== 200) {
            void queryClient.invalidateQueries({ queryKey: settingsKey })
            throw new Error(errorCodeOf(data))
          }
          recordSave(null)
        } catch (err) {
          // 通信の失敗も含めて、失敗は残す（予行を止める）
          recordSave(err instanceof Error && err.message ? err.message : 'unknown')
          throw err
        } finally {
          setPendingSaves((n) => Math.max(0, n - 1))
        }
      }
      const result = chain.current.then(run, run)
      chain.current = result.catch(() => {})
      return result
    },
    [spaceId, queryClient, settingsKey],
  )

  const startDryRun = useCallback(async (): Promise<void> => {
    if (settings === null) await saveSettings(effective)
    else await chain.current
    // 待っていた保存のどれかが失敗していたら、画面の設定と保存された設定が違うかもしれない。始めない
    if (saveErrorRef.current !== null) throw new Error(saveErrorRef.current)
    const { status, data } = await postJson('/api/crm/salesforce/dry-run', { spaceId })
    if (status === 202 && typeof data.runId === 'string') {
      // 押した瞬間に「待っている」を出す（あとは 3 秒ごとに読み直す）
      queryClient.setQueryData(runKey, queuedRun(data.runId, 'dry'))
      void queryClient.invalidateQueries({ queryKey: runKey })
      return
    }
    // すでに動いている予行がある（409）ときも、いまの状態を読み直して見せる
    void queryClient.invalidateQueries({ queryKey: runKey })
    throw new Error(errorCodeOf(data))
  }, [settings, effective, saveSettings, spaceId, queryClient, runKey])

  const confirm = useCallback(
    async (runId: string): Promise<void> => {
      const { status, data } = await postJson('/api/crm/salesforce/confirm', { spaceId, runId })
      if (status !== 200) {
        void queryClient.invalidateQueries({ queryKey: settingsKey })
        throw new Error(errorCodeOf(data))
      }
      // 押した瞬間に確定済みにする（時刻などは次の読み直しで DB の値になる）
      queryClient.setQueryData<SettingsData | null>(settingsKey, (prev) =>
        prev ? { ...prev, approval: { ...prev.approval, state: 'confirmed', approvedRunId: runId, approvedAt: localTimestamp(), pausedAt: null } } : prev,
      )
      void queryClient.invalidateQueries({ queryKey: settingsKey })
    },
    [spaceId, queryClient, settingsKey],
  )

  const startSyncNow = useCallback(async (): Promise<void> => {
    const { status, data } = await postJson('/api/crm/salesforce/sync-now', { spaceId })
    if (status === 202 && typeof data.runId === 'string') {
      queryClient.setQueryData(applyKey, queuedRun(data.runId, 'apply'))
      void queryClient.invalidateQueries({ queryKey: applyKey })
      return
    }
    void queryClient.invalidateQueries({ queryKey: applyKey })
    throw new Error(errorCodeOf(data))
  }, [spaceId, queryClient, applyKey])

  const lastRun = runQuery.data ?? null
  const lastApply = applyQuery.data ?? null
  const active = isActive(lastRun)
  const applyActive = isActive(lastApply)

  // 動いているように見える間だけ、30 秒ごとに「止まったか」を判定し直す（心拍の行が変わらなくても画面を更新する）
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!active && !applyActive) return
    const timer = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [active, applyActive])
  const stale = lastRun !== null && isRunStale(lastRun, nowMs)
  const applyStale = lastApply !== null && isRunStale(lastApply, nowMs)

  // 同期が終わったら設定を読み直す（安全弁などで止まると、設定が paused になる）
  const wasApplyActive = useRef(false)
  useEffect(() => {
    if (wasApplyActive.current && !applyActive) void queryClient.invalidateQueries({ queryKey: settingsKey })
    wasApplyActive.current = applyActive
  }, [applyActive, queryClient, settingsKey])

  return {
    settings,
    effective,
    catalogs,
    fieldsPending: fieldsQuery.isPending && enabled,
    fieldsError: fieldsQuery.isError ? (fieldsQuery.error instanceof Error ? fieldsQuery.error.message : 'unknown') : null,
    reloadFields: () => void fieldsQuery.refetch(),
    isPending: settingsQuery.isPending && enabled,
    isError: settingsQuery.isError,
    lastRun,
    running: active && !stale,
    stale,
    saving: pendingSaves > 0,
    saveError,
    saveSettings,
    startDryRun,
    approval,
    confirm,
    lastApply,
    applyRunning: applyActive && !applyStale,
    startSyncNow,
  }
}
