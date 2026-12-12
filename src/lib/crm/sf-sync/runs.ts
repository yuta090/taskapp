/**
 * 実行の記録（crm_sf_sync_runs）の作成と掃除。今すぐ同期（sync-now）と定期の同期（cron）が使う。
 * 書くのはこの表だけ。crm_ のデータの表には触らない。
 *
 * 時刻の比べ方: 心拍が止まったかの判定は、アプリの時計で「いまからさかのぼった時刻」を作り、DB に比べさせる
 * （DB に時刻比較の関数が無く、数分の閾値に対してサーバーの時計のずれは小さいため）。
 * 時刻の文字列は、toISOString() を使わず localTimestamp（時差つき）で作る。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { localTimestamp } from '@/lib/crm/time'

/** この時間、心拍が無い queued / running は止まったものとして abandoned にする */
export const STALE_MS = 10 * 60 * 1000
/** この時間 queued のまま動いていない apply の run は、cron が引き取って動かす */
export const QUEUED_PICKUP_MS = 2 * 60 * 1000

/** 心拍が止まった実行を abandoned にする（spaceId を渡せばその space だけ）。件数を返す。失敗しても投げない（残っていれば作成が 23505 で止める） */
export async function abandonStaleRuns(db: SupabaseClient, opts: { spaceId?: string; nowMs?: number } = {}): Promise<number> {
  const now = opts.nowMs ?? Date.now()
  let q = db
    .from('crm_sf_sync_runs')
    .update({ state: 'abandoned', stop_reason: 'heartbeat_lost', finished_at: localTimestamp(new Date(now)) })
    .in('state', ['queued', 'running'])
    .lt('heartbeat_at', localTimestamp(new Date(now - STALE_MS)))
  if (opts.spaceId) q = q.eq('space_id', opts.spaceId)
  const { data, error } = await q.select('id')
  if (error) return 0
  return data?.length ?? 0
}

export type CreateRunResult = { ok: true; runId: string } | { ok: false; code: 'already_running' | 'failed' }

/** 同期（apply）の run を queued で作る。開始時の接続を固定する。同時に動く run があれば already_running */
export async function createApplyRun(
  db: SupabaseClient,
  args: { spaceId: string; orgId: string; requestedBy: string | null; connId: string; sfOrgId: string },
): Promise<CreateRunResult> {
  const { data, error } = await db
    .from('crm_sf_sync_runs')
    .insert({
      space_id: args.spaceId,
      org_id: args.orgId,
      mode: 'apply',
      state: 'queued',
      requested_by: args.requestedBy,
      conn_id: args.connId,
      sf_org_id: args.sfOrgId,
    })
    .select('id')
  if (error) return { ok: false, code: error.code === '23505' ? 'already_running' : 'failed' }
  const runId = (data?.[0] as { id?: string } | undefined)?.id
  return runId ? { ok: true, runId } : { ok: false, code: 'failed' }
}
