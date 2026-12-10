import { after, NextRequest } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { sfDeps } from '@/lib/crm/sf/routeConfig'
import { getSfAccessToken, supabaseSfConnRepo } from '@/lib/crm/sf/tokenStore'
import { runDryRun, supabaseDryRunRepo } from '@/lib/crm/sf-sync/dryRun'
import { withSfNotifications } from '@/lib/crm/sf-sync/notify'
import { authorizeSfSyncRequest, sfJson } from '@/lib/crm/sf-sync/routeGuard'
import { localTimestamp } from '@/lib/crm/time'

/**
 * Salesforce 同期の予行を始める（PR21a）。裁定: .claude/handoffs/crm/pr21-sf-import-decision.md
 * 実行の記録（crm_sf_sync_runs）を queued で作って 202 を返し、本体は after() で動かす。
 * 予行が書くのはこの記録だけ。crm_ のデータの表・change_log のデータ行には書かない。
 * 結果は画面が crm_sf_sync_runs を読んで出す（counts は件数・項目名・理由コードだけで、顧客の値は入れない）。
 */
export const runtime = 'nodejs'
export const maxDuration = 60

/** この時間、心拍が無い queued / running は止まったものとして abandoned にしてから作る */
const STALE_MS = 10 * 60 * 1000

export async function POST(request: NextRequest) {
  const guard = await authorizeSfSyncRequest(request)
  if (!guard.ok) return guard.response
  const { config, user, spaceId, orgId } = guard.auth

  const admin = createAdminClient({ channel: 'connector', actorUserId: user.id }) as SupabaseClient

  const settings = await admin.from('crm_sf_sync_settings').select('space_id').eq('space_id', spaceId)
  if (settings.error) return sfJson({ error: 'failed' }, 500)
  if (!settings.data || settings.data.length === 0) return sfJson({ error: 'no_settings' }, 409)

  const connRepo = supabaseSfConnRepo(admin)
  let conn
  try {
    conn = await connRepo.read(spaceId)
  } catch {
    return sfJson({ error: 'failed' }, 500)
  }
  if (!conn) return sfJson({ error: 'not_connected' }, 409)
  if (conn.status !== 'active') return sfJson({ error: 'needs_reauth' }, 409)

  // 止まったまま残った実行を片づける（失敗しても続ける。残っていれば下の insert が 23505 で止める）
  const now = Date.now()
  await admin
    .from('crm_sf_sync_runs')
    .update({ state: 'abandoned', stop_reason: 'heartbeat_lost', finished_at: localTimestamp(new Date(now)) })
    .eq('space_id', spaceId)
    .in('state', ['queued', 'running'])
    .lt('heartbeat_at', localTimestamp(new Date(now - STALE_MS)))

  const inserted = await admin
    .from('crm_sf_sync_runs')
    .insert({
      space_id: spaceId,
      org_id: orgId,
      mode: 'dry',
      state: 'queued',
      requested_by: user.id,
      // 開始時の接続を固定する。切断・再接続で組織が入れ替わっても、結果を取り違えないための基準
      conn_id: conn.connId,
      sf_org_id: conn.sfOrgId,
    })
    .select('id')
  if (inserted.error) {
    return inserted.error.code === '23505' ? sfJson({ error: 'already_running' }, 409) : sfJson({ error: 'failed' }, 500)
  }
  const runId = (inserted.data?.[0] as { id?: string } | undefined)?.id
  if (!runId) return sfJson({ error: 'failed' }, 500)

  const deps = withSfNotifications(sfDeps(config), admin)
  after(() =>
    runDryRun(
      {
        repo: supabaseDryRunRepo(admin),
        getToken: (id) => getSfAccessToken(connRepo, id, deps),
        rest: { fetch },
      },
      { runId, spaceId },
    ).catch(() => {}),
  )
  return sfJson({ runId }, 202)
}
