import { NextRequest } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createAdminClient } from '@/lib/supabase/admin'
import { sfDeps } from '@/lib/crm/sf/routeConfig'
import { getSfAccessToken, supabaseSfConnRepo } from '@/lib/crm/sf/tokenStore'
import { buildFieldCatalog, type CatalogField } from '@/lib/crm/sf-sync/fields'
import { SYNC_OBJECTS, type SyncObject } from '@/lib/crm/sf-sync/ids'
import { withSfNotifications } from '@/lib/crm/sf-sync/notify'
import { describeSobject, SfRestError } from '@/lib/crm/sf-sync/rest'
import { authorizeSfSyncRequest, sfJson } from '@/lib/crm/sf-sync/routeGuard'
import type { CustomFieldDefShape } from '@/lib/crm/customFields'

/**
 * Salesforce の項目一覧（PR21a）。設定画面の「どの項目を取り込むか」に使う。
 * 取引先・責任者の describe を取り、取り込める項目（標準・登録済みの独自項目）と、取り込めない項目に分けて返す。
 * 返すのは項目名・表示名・種類・選べるかだけ。トークン・SF のエラー本文は返さない。
 */
export const runtime = 'nodejs'

const TOKEN_STATUS = { not_connected: 409, needs_reauth: 409, temporary: 503, config_error: 503 } as const

export async function POST(request: NextRequest) {
  const guard = await authorizeSfSyncRequest(request)
  if (!guard.ok) return guard.response
  const { config, supabase, user, spaceId } = guard.auth

  const admin = createAdminClient({ channel: 'connector', actorUserId: user.id }) as SupabaseClient
  const token = await getSfAccessToken(supabaseSfConnRepo(admin), spaceId, withSfNotifications(sfDeps(config), admin))
  if (!token.ok) return sfJson({ error: token.code }, TOKEN_STATUS[token.code])

  try {
    const conn = { instanceUrl: token.instanceUrl, accessToken: token.accessToken }
    // 取引先・責任者の describe と、カスタム項目の定義の読み込みを、すべて並べて待つ
    const loaded = await Promise.all(
      SYNC_OBJECTS.map(async (sobject) => {
        const [described, defs] = await Promise.all([
          describeSobject({ fetch }, conn, sobject),
          supabase
            .from('crm_custom_field_defs')
            .select('api_name, label, data_type, picklist_values, sort_order')
            .eq('space_id', spaceId)
            .eq('sobject', sobject),
        ])
        return { sobject, described, defs }
      }),
    )
    const fields = {} as Record<SyncObject, CatalogField[]>
    for (const { sobject, described, defs } of loaded) {
      if (defs.error) return sfJson({ error: 'failed' }, 500)
      fields[sobject] = buildFieldCatalog(sobject, described, (defs.data ?? []) as CustomFieldDefShape[])
    }
    return sfJson({ fields })
  } catch (e) {
    if (e instanceof SfRestError) return sfJson({ error: 'sf_error', reason: e.code }, 502)
    return sfJson({ error: 'failed' }, 500)
  }
}
