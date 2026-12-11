import { NextRequest } from 'next/server'
import { authorizeSfSyncRequest, sfJson } from '@/lib/crm/sf-sync/routeGuard'
import { parseSettingsInput } from '@/lib/crm/sf-sync/settings'

/**
 * Salesforce 同期の設定の保存（PR21a）。裁定: .claude/handoffs/crm/pr21-sf-import-decision.md
 * 本人のクライアントで rpc_crm_sf_save_settings を呼ぶ。権限・二要素認証・規則は関数の中でも検査される（最後の砦）。
 * 変えたら確定を外す。外したかを reset で返す。
 */
export const runtime = 'nodejs'

const RPC_STATUS: Record<string, { status: number; error: string }> = {
  '42501': { status: 403, error: 'forbidden' },
  '22023': { status: 400, error: 'invalid_body' },
  P0002: { status: 409, error: 'not_connected' },
}

export async function POST(request: NextRequest) {
  const guard = await authorizeSfSyncRequest(request)
  if (!guard.ok) return guard.response
  const { supabase, spaceId, body } = guard.auth

  const parsed = parseSettingsInput(body)
  if (!parsed.ok) return sfJson({ error: 'invalid_body', message: parsed.message }, 400)
  const v = parsed.value

  const { data, error } = await supabase.rpc('rpc_crm_sf_save_settings', {
    p_space: spaceId,
    p_direction: v.direction,
    p_objects: v.objects,
    p_field_map: v.fieldMap,
    p_conflict_winner: v.conflictWinner,
  })
  if (error) {
    const mapped = RPC_STATUS[error.code ?? '']
    return mapped ? sfJson({ error: mapped.error }, mapped.status) : sfJson({ error: 'failed' }, 500)
  }
  return sfJson({ ok: true, reset: data === true })
}
