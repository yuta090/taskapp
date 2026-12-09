/**
 * Salesforce 接続のルート（connect / callback / disconnect）が共有する設定・検査。
 *
 * 裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md
 * - redirect_uri は環境変数の固定値。リクエストの Host から作らない。
 * - state の署名は OAUTH_STATE_SECRET だけ（GOOGLE_STATE_SECRET へは落とさない）。
 * - 権限の確認は本人のクライアントで行う（admin クライアントだと auth.uid() が空になる）。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isCrmEnabledForOrg } from '@/lib/crm/access'
import { createSfDeps, type SfDeps } from './tokenStore'

export const SF_CALLBACK_PATH = '/api/crm/salesforce/callback'

export type SfConfig = {
  clientId: string
  clientSecret: string
  redirectUri: string
  stateSecret: string
  /** redirect URI の origin。リダイレクト先・Origin の照合はこれだけを使う */
  appOrigin: string
  secureCookie: boolean
}

export function readSfConfig(): SfConfig | null {
  const clientId = process.env.SF_CLIENT_ID ?? ''
  const clientSecret = process.env.SF_CLIENT_SECRET ?? ''
  const redirectUri = process.env.SF_REDIRECT_URI ?? ''
  const stateSecret = process.env.OAUTH_STATE_SECRET ?? ''
  if (!clientId || !clientSecret || !redirectUri || !stateSecret) return null
  let url: URL
  try {
    url = new URL(redirectUri)
  } catch {
    return null
  }
  if (url.pathname !== SF_CALLBACK_PATH) return null
  return {
    clientId,
    clientSecret,
    redirectUri,
    stateSecret,
    appOrigin: url.origin,
    secureCookie: url.protocol === 'https:',
  }
}

/** Origin ヘッダーが appOrigin と完全一致のときだけ true（無い・null・違う → false） */
export function isSameOrigin(request: Request, appOrigin: string): boolean {
  return request.headers.get('origin') === appOrigin
}

/** failed: spaces の読み取りの失敗（行が無いのとは区別する）。呼び出し側は 500 にする */
export type SfPermissionResult = { ok: true; orgId: string } | { ok: false; reason: 'not_found' | 'forbidden' | 'failed' }

/**
 * 営業機能が開いていて、チェックを付けられる人（app_can_manage_crm）かつ編集できる人（app_can_write_crm）か。
 * supabase は必ず本人のクライアント（Cookie のセッション）を渡す。
 */
export async function checkSfPermission(supabase: SupabaseClient, spaceId: string): Promise<SfPermissionResult> {
  const { data, error } = await supabase.from('spaces').select('org_id').eq('id', spaceId).maybeSingle()
  if (error) return { ok: false, reason: 'failed' }
  const orgId = (data as { org_id?: unknown } | null)?.org_id
  if (typeof orgId !== 'string' || !orgId) return { ok: false, reason: 'not_found' }
  if (!isCrmEnabledForOrg(orgId)) return { ok: false, reason: 'forbidden' }
  const args = { p_space: spaceId, p_org: orgId }
  const [manage, write] = await Promise.all([
    supabase.rpc('app_can_manage_crm', args),
    supabase.rpc('app_can_write_crm', args),
  ])
  if (manage.error || write.error) return { ok: false, reason: 'failed' }
  if (manage.data !== true || write.data !== true) return { ok: false, reason: 'forbidden' }
  return { ok: true, orgId }
}

export function sfDeps(config: SfConfig): SfDeps {
  return createSfDeps({ clientId: config.clientId, clientSecret: config.clientSecret })
}

/** 設定画面のパス（サーバーが orgId・spaceId から組み立てる） */
export function sfSettingsPath(orgId: string, spaceId: string): string {
  return `/${orgId}/project/${spaceId}/settings`
}
