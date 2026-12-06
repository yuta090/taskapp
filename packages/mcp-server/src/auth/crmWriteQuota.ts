/**
 * 営業データ（CRM）の書き込みの回数の上限。鍵ごとに 1 分に 60 回まで。
 * crm_upsert・crm_convert_lead・crm_delete（確定のとき）の合計で数える。数えるのは DB（crm_consume_write_quota）なので、
 * サーバーが複数あっても数が合う。上限を超えたら、待つ秒数つきの日本語で断る。
 */

import { getSupabaseClient } from '../supabase/client.js'
import { ToolUserError } from '../errors.js'
import { hideDbError } from '../lib/dbErrors.js'
import type { AuthContext } from './authorize.js'

export const CRM_WRITE_LIMIT_PER_MINUTE = 60

interface QuotaResult {
  allowed?: boolean
  retry_after_seconds?: number
}

/** 書き込みの枠を 1 回分使う。使い切っていたら ToolUserError(429) */
export async function consumeCrmWriteQuota(ctx: Pick<AuthContext, 'keyId'>): Promise<void> {
  const supabase = getSupabaseClient()
  const { data, error } = await supabase.rpc('crm_consume_write_quota', {
    p_key_id: ctx.keyId,
    p_limit: CRM_WRITE_LIMIT_PER_MINUTE,
  })
  if (error) {
    throw hideDbError(error, 'crm_consume_write_quota', '書き込みの回数を確認できませんでした。しばらくしてからやり直してください')
  }

  const result = data as QuotaResult | null
  if (!result || typeof result.allowed !== 'boolean') {
    throw new Error('書き込みの回数を確認できませんでした。しばらくしてからやり直してください')
  }
  if (!result.allowed) {
    const wait = Math.max(1, Math.ceil(Number(result.retry_after_seconds) || 0))
    throw new ToolUserError(
      `営業データの書き込みは、1 分に ${CRM_WRITE_LIMIT_PER_MINUTE} 回までです。上限に達しました。${wait} 秒ほど待ってからやり直してください`,
      429
    )
  }
}
