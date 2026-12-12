import { NextRequest } from 'next/server'
import { authorizeSfSyncRequest, sfJson, UUID_RE } from '@/lib/crm/sf-sync/routeGuard'

/**
 * Salesforce 同期の確定（PR21b）。設計: .claude/handoffs/crm/pr21b-apply-design.md の 3
 * 本人のクライアントで rpc_crm_sf_confirm を呼ぶ。権限・二要素認証・「いまの設定・接続で作った最新の予行か」は関数の中でも検査される（最後の砦）。
 * Cookie のみ・Origin・二要素認証は予行のルートと同じ入口（routeGuard）。
 */
export const runtime = 'nodejs'

const RPC_STATUS: Record<string, { status: number; error: string }> = {
  '42501': { status: 403, error: 'forbidden' },
  '22023': { status: 409, error: 'not_confirmable' },
  P0002: { status: 404, error: 'not_found' },
}

export async function POST(request: NextRequest) {
  const guard = await authorizeSfSyncRequest(request)
  if (!guard.ok) return guard.response
  const { supabase, spaceId, body } = guard.auth

  const runId = body.runId
  if (typeof runId !== 'string' || !UUID_RE.test(runId)) return sfJson({ error: 'invalid_body' }, 400)

  const { error } = await supabase.rpc('rpc_crm_sf_confirm', { p_space: spaceId, p_run: runId })
  if (error) {
    const mapped = RPC_STATUS[error.code ?? '']
    return mapped ? sfJson({ error: mapped.error }, mapped.status) : sfJson({ error: 'failed' }, 500)
  }
  return sfJson({ ok: true })
}
