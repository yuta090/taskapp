import { after, NextRequest } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { supabaseSfConnRepo } from '@/lib/crm/sf/tokenStore'
import { createApplyRun, abandonStaleRuns } from '@/lib/crm/sf-sync/runs'
import { authorizeSfSyncRequest, sfJson } from '@/lib/crm/sf-sync/routeGuard'
import { runSync } from '@/lib/crm/sf-sync/sync'
import { createSyncDeps } from '@/lib/crm/sf-sync/syncDeps'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Salesforce 同期を今すぐ動かす（PR21b）。設計: .claude/handoffs/crm/pr21b-apply-design.md の 6
 * 確定済みの設定で、apply の実行の記録（crm_sf_sync_runs）を queued で作って 202 を返し、本体は after() で動かす。
 * 守りは予行のルートと同じ（Cookie のみ・Origin・二要素認証・manage と write）。書き込みは crm_sf_apply だけが行う。
 */
export const runtime = 'nodejs'
export const maxDuration = 60

export async function POST(request: NextRequest) {
  const guard = await authorizeSfSyncRequest(request)
  if (!guard.ok) return guard.response
  const { config, user, spaceId, orgId } = guard.auth

  const admin = createAdminClient({ channel: 'connector', actorUserId: user.id }) as SupabaseClient

  const settings = await admin.from('crm_sf_sync_settings').select('state').eq('space_id', spaceId)
  if (settings.error) return sfJson({ error: 'failed' }, 500)
  if ((settings.data?.[0] as { state?: string } | undefined)?.state !== 'confirmed') return sfJson({ error: 'not_confirmed' }, 409)

  const connRepo = supabaseSfConnRepo(admin)
  let conn
  try {
    conn = await connRepo.read(spaceId)
  } catch {
    return sfJson({ error: 'failed' }, 500)
  }
  if (!conn) return sfJson({ error: 'not_connected' }, 409)
  if (conn.status !== 'active') return sfJson({ error: 'needs_reauth' }, 409)

  // 止まったまま残った実行を片づける（失敗しても続ける。残っていれば下の作成が 23505 で止める）
  await abandonStaleRuns(admin, { spaceId })

  const made = await createApplyRun(admin, { spaceId, orgId, requestedBy: user.id, connId: conn.connId, sfOrgId: conn.sfOrgId })
  if (!made.ok) return made.code === 'already_running' ? sfJson({ error: 'already_running' }, 409) : sfJson({ error: 'failed' }, 500)
  const runId = made.runId

  const deps = createSyncDeps(config, admin, (actorUserId) => createAdminClient({ channel: 'connector', actorUserId }) as SupabaseClient)
  after(() => runSync(deps, { runId, spaceId }).catch(() => {}))
  return sfJson({ runId }, 202)
}
