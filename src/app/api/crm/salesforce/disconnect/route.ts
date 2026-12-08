import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { mfaGuardResponse } from '@/lib/auth/apiMfaGuard'
import { checkSfPermission, isSameOrigin, readSfConfig, sfDeps } from '@/lib/crm/sf/routeConfig'
import { disconnectSf, supabaseSfConnRepo } from '@/lib/crm/sf/tokenStore'

/**
 * Salesforce 接続の切断。裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md
 * 確認は connect と同じ。行を消してから revoke を送る。revoke の失敗は切断を止めず、revoked:false で返す。
 */
export const runtime = 'nodejs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const STATUS = { not_connected: 404, changed: 409, failed: 500 } as const

export async function POST(request: NextRequest) {
  const config = readSfConfig()
  if (!config) return NextResponse.json({ error: 'not_configured' }, { status: 503 })
  if (!isSameOrigin(request, config.appOrigin)) {
    return NextResponse.json({ error: 'invalid_origin' }, { status: 403 })
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const mfaBlock = await mfaGuardResponse(supabase as unknown as SupabaseClient, user)
  if (mfaBlock) return mfaBlock

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid_body' }, { status: 400 })
  }
  const spaceId = (body && typeof body === 'object' ? (body as { spaceId?: unknown }).spaceId : null) ?? null
  if (typeof spaceId !== 'string' || !UUID_RE.test(spaceId)) {
    return NextResponse.json({ error: 'invalid_body' }, { status: 400 })
  }

  const perm = await checkSfPermission(supabase as unknown as SupabaseClient, spaceId)
  if (!perm.ok) {
    if (perm.reason === 'failed') return NextResponse.json({ error: 'failed' }, { status: 500 })
    return NextResponse.json({ error: perm.reason }, { status: perm.reason === 'not_found' ? 404 : 403 })
  }

  const admin = createAdminClient({ channel: 'app', actorUserId: user.id }) as SupabaseClient
  const result = await disconnectSf(supabaseSfConnRepo(admin), spaceId, sfDeps(config))
  if (!result.ok) return NextResponse.json({ error: result.code }, { status: STATUS[result.code] })
  return NextResponse.json({ ok: true, revoked: result.revoked })
}
