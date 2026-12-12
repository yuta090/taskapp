import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isCrmEnabledForOrg } from '@/lib/crm/access'
import { readSfConfig } from '@/lib/crm/sf/routeConfig'
import { supabaseSfConnRepo } from '@/lib/crm/sf/tokenStore'
import { runCronSync } from '@/lib/crm/sf-sync/cronSync'
import { runSync } from '@/lib/crm/sf-sync/sync'
import { createSyncDeps } from '@/lib/crm/sf-sync/syncDeps'
import { createAdminClient } from '@/lib/supabase/admin'

export const runtime = 'nodejs'
// 1 回に扱う space は 5 つまで（順番に動かす）
export const maxDuration = 300

/**
 * POST /api/cron/crm-sf-sync
 *
 * pg_cron が 15 分間隔で app_invoke_connector('crm_sf_sync') 経由(pg_net)で叩く内部 API（PR21b）。
 * 心拍が止まった実行の掃除・2 分以上 queued の実行の引き取り・期限が来た space の同期（cronSync.ts）。
 * 認証: Authorization: Bearer ${CRON_SECRET}。
 */
export async function POST(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET
  if (!cronSecret) {
    console.error('[crm-sf-sync] CRON_SECRET is not configured')
    return NextResponse.json({ error: 'CRON_SECRET not configured' }, { status: 500 })
  }
  if (request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const config = readSfConfig()
  if (!config) return NextResponse.json({ error: 'not_configured' }, { status: 503 })

  const admin = createAdminClient({ channel: 'cron' }) as SupabaseClient
  const connRepo = supabaseSfConnRepo(admin)
  const deps = createSyncDeps(config, admin, (actorUserId) => createAdminClient({ channel: 'connector', actorUserId }) as SupabaseClient)
  const summary = await runCronSync({
    db: admin,
    readConnection: async (spaceId) => {
      const row = await connRepo.read(spaceId)
      return row ? { connId: row.connId, sfOrgId: row.sfOrgId, status: row.status } : null
    },
    run: (args) => runSync(deps, args),
    isCrmEnabled: (orgId) => isCrmEnabledForOrg(orgId),
  })
  return NextResponse.json(summary)
}
