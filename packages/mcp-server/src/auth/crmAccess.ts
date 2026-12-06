/**
 * CRM（営業データ）の第2層の認可。
 *
 * 第1層（authorize → DB の mcp_authorize）は「鍵 × space × 役割」までしか見ない。CRM の道具は service role で
 * 表を読むので RLS が効かない。そこで CRM の道具は、第1層（checkAuth）のあとに **必ずこの関数** を通す。
 * DB の crm_authorize が、鍵の「営業データを扱う」の印・鍵の持ち主・今も社内か・その space の CRM のチェックを確かめる。
 *
 * 断った理由は、呼んだ人に見せてよい決まった日本語にする（DB の中身は出さない）。
 */

import { getSupabaseClient } from '../supabase/client.js'
import { ToolUserError } from '../errors.js'
import { hideDbError } from '../lib/dbErrors.js'
import { AUTH_REASON_LABELS, actionNotAllowedReason } from '../lib/authReasonLabels.js'
import type { AuthContext } from './authorize.js'

export type CrmAction = 'read' | 'write'

const USER_REQUIRED_MESSAGE = 'この鍵には持ち主が設定されていないため、営業データを扱えません。鍵を作り直してください'

/** crm_authorize が返す reason（短い英語の符号）を、呼んだ人に見せる日本語にする */
export function crmDenyMessage(reason: string, action: CrmAction): string {
  switch (reason) {
    case 'user_required':
    case 'user_mismatch':
      return USER_REQUIRED_MESSAGE
    case 'key_invalid':
      return AUTH_REASON_LABELS.invalidOrExpiredApiKey
    case 'key_not_crm':
      return 'このAPIキーは営業データを扱えません。APIキーの設定で「営業データを扱う」をオンにしてください'
    case 'action_not_allowed':
      return actionNotAllowedReason(action)
    case 'space_not_allowed':
      return AUTH_REASON_LABELS.spaceNotAllowed
    case 'not_internal':
      return '営業データを扱えるのは、社内のメンバーだけです'
    case 'no_crm_access':
      return 'このプロジェクトの営業データを扱う設定がありません。営業データの画面で、使い始める設定をした人に頼んでください'
    case 'read_only':
      return 'このプロジェクトの営業データは、見るだけの設定です（書き換えはできません）'
    default:
      return '営業データを扱えません'
  }
}

/**
 * 鍵の持ち主が、その space の CRM を action（read / write）できるかを DB で確かめる。できなければ ToolUserError(403)。
 * ctx.userId が空の鍵（持ち主のいない古い鍵）は、DB を呼ぶ前に「鍵を作り直してください」で断る。
 */
export async function assertCrmAccess(ctx: AuthContext, spaceId: string, action: CrmAction): Promise<void> {
  if (!ctx.userId) throw new ToolUserError(USER_REQUIRED_MESSAGE, 403)

  const supabase = getSupabaseClient()
  const { data, error } = await supabase.rpc('crm_authorize', {
    p_key_id: ctx.keyId,
    p_user_id: ctx.userId,
    p_space_id: spaceId,
    p_action: action,
  })

  if (error) {
    throw hideDbError(error, 'crm_authorize', '権限を確認できませんでした。しばらくしてからやり直してください')
  }

  const result = data as { allowed?: boolean; reason?: string } | null
  if (!result || result.allowed !== true) {
    throw new ToolUserError(crmDenyMessage(result?.reason ?? '', action), 403)
  }
}
