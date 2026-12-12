/**
 * 定期の同期（cron crm-sf-sync。pg_cron が 15 分ごとに呼ぶ）。
 *  1. 心拍が 10 分止まった queued / running を abandoned（heartbeat_lost）にする
 *  2. 2 分以上 queued のままの apply の run を動かす
 *  3. state が confirmed で、最後の apply の run から sync_interval_minutes が過ぎた space に run を作って動かす
 * 1 回の呼び出しで扱う space は 5 つまで。順番に動かす（前の run が終わってから次）。
 *
 * 時刻: 判定は DB に比べさせる。「いまからさかのぼった時刻」だけアプリの時計で作る（localTimestamp。toISOString は使わない）。
 * 理由は runs.ts に書いたのと同じ（DB に時刻比較の関数が無く、分単位の閾値に対して時計のずれは小さい）。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { localTimestamp } from '@/lib/crm/time'
import { abandonStaleRuns, createApplyRun, QUEUED_PICKUP_MS } from './runs'

export const MAX_SPACES_PER_CALL = 5
/** 期限の判定で読む、confirmed の space の上限 */
const MAX_CONFIRMED_SPACES = 200

export type CronDeps = {
  db: SupabaseClient
  /** いまの接続（無ければ null）。run に固定するために読む */
  readConnection: (spaceId: string) => Promise<{ connId: string; sfOrgId: string; status: 'active' | 'needs_reauth' } | null>
  run: (args: { runId: string; spaceId: string }) => Promise<void>
  /** 営業機能が開いている組織か */
  isCrmEnabled: (orgId: string) => boolean
  now?: () => number
}

export type CronSummary = { abandoned: number; queued: number; due: number }

type Job = { runId: string; spaceId: string }

export async function runCronSync(deps: CronDeps): Promise<CronSummary> {
  const { db } = deps
  const nowMs = (deps.now ?? Date.now)()
  const at = (msAgo: number) => localTimestamp(new Date(nowMs - msAgo))

  // 1) 止まった実行の掃除
  const abandoned = await abandonStaleRuns(db, { nowMs })

  // 2) 2 分以上 queued の apply の run（1 つの space に動く run は 1 本だけなので、space は重ならない）
  const jobs: Job[] = []
  const queuedRes = await db
    .from('crm_sf_sync_runs')
    .select('id, space_id')
    .eq('mode', 'apply')
    .eq('state', 'queued')
    .lt('created_at', at(QUEUED_PICKUP_MS))
    .order('created_at', { ascending: true })
    .limit(MAX_SPACES_PER_CALL)
  for (const r of (queuedRes.error ? [] : queuedRes.data ?? []) as Array<{ id: string; space_id: string }>) {
    if (jobs.length < MAX_SPACES_PER_CALL) jobs.push({ runId: r.id, spaceId: r.space_id })
  }
  const queued = jobs.length

  // 3) 期限が来た confirmed の space に run を作る
  if (jobs.length < MAX_SPACES_PER_CALL) {
    const settingsRes = await db
      .from('crm_sf_sync_settings')
      .select('space_id, org_id, sync_interval_minutes, approved_at')
      .eq('state', 'confirmed')
      .eq('direction', 'import')
      .order('space_id', { ascending: true })
      .limit(MAX_CONFIRMED_SPACES)
    const taken = new Set(jobs.map((j) => j.spaceId))
    const rows = (settingsRes.error ? [] : settingsRes.data ?? []) as Array<{
      space_id: string
      org_id: string
      sync_interval_minutes: number
      approved_at: string | null
    }>
    for (const s of rows) {
      if (jobs.length >= MAX_SPACES_PER_CALL) break
      if (taken.has(s.space_id) || !deps.isCrmEnabled(s.org_id)) continue
      if (!(await isDue(db, s, at))) continue
      let conn
      try {
        conn = await deps.readConnection(s.space_id)
      } catch {
        continue
      }
      if (!conn || conn.status !== 'active') continue
      const made = await createApplyRun(db, { spaceId: s.space_id, orgId: s.org_id, requestedBy: null, connId: conn.connId, sfOrgId: conn.sfOrgId })
      if (made.ok) jobs.push({ runId: made.runId, spaceId: s.space_id })
    }
  }
  const due = jobs.length - queued

  // 順番に動かす。1 つが落ちても次へ進む（runSync は投げない作りだが、念のため）
  for (const job of jobs) {
    try {
      await deps.run(job)
    } catch {
      console.error('crm sf: cron run threw', job.spaceId)
    }
  }
  return { abandoned, queued, due }
}

/** 直近の apply が間隔の外にあり、止まったまま再確定を待っているのでもないか */
async function isDue(
  db: SupabaseClient,
  s: { space_id: string; sync_interval_minutes: number; approved_at: string | null },
  at: (msAgo: number) => string,
): Promise<boolean> {
  const recent = await db
    .from('crm_sf_sync_runs')
    .select('id')
    .eq('space_id', s.space_id)
    .eq('mode', 'apply')
    .gt('created_at', at(s.sync_interval_minutes * 60 * 1000))
    .limit(1)
  if (recent.error || (recent.data?.length ?? 0) > 0) return false

  // 指紋が合わずに止まった space は、再確定（approved_at が新しくなる）まで run を作らない。設定は confirmed のままなので、
  // 作り直すと同じ通知が 15 分ごとに届いてしまう
  const last = await db
    .from('crm_sf_sync_runs')
    .select('created_at, stop_reason')
    .eq('space_id', s.space_id)
    .eq('mode', 'apply')
    .order('created_at', { ascending: false })
    .limit(1)
  if (last.error) return false
  const row = last.data?.[0] as { created_at: string; stop_reason: string | null } | undefined
  if (row?.stop_reason === 'fingerprint_mismatch' && s.approved_at && Date.parse(row.created_at) >= Date.parse(s.approved_at)) return false
  return true
}
