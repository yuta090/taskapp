/**
 * 営業データ（CRM）を 1 件消す 2 段階（下見 → 確定）。本体は DB の crm_dry_run_delete / crm_confirm_delete。
 *
 * タスクの mcp_dry_run_delete / mcp_confirm_delete とは別の関数・別のトークンの種類（action='crm_delete'）。
 * 取り違えて、タスクの確認トークンで営業データが消えたり、その逆が起きたりしない。
 * 権限（書ける人か・取引先 / 商談 / リードは「付けられる人」か）は DB が下見と確定の両方で確かめる。
 * 断りの理由は、呼んだ人に見せてよい決まった日本語（ToolUserError）にする。
 */

import { getSupabaseClient } from '../supabase/client.js'
import { ToolUserError } from '../errors.js'
import { hideDbError } from '../lib/dbErrors.js'
import type { AuthContext } from './authorize.js'
import type { CrmObjectName } from '../lib/crmSf.js'

export interface CrmDryRunDeleteResult {
  object: string
  id: string
  /** 画面に出す名前（取引先名・件名など）。消す前に「これで合っているか」を見せるため */
  label: string
  confirmToken: string
  expiresInSeconds: number
}

export interface CrmConfirmDeleteResult {
  deletedCount: number
  object: string
  id: string
}

const USER_REQUIRED_MESSAGE = 'この鍵には持ち主が設定されていないため、営業データを扱えません。鍵を作り直してください'

function businessError(code: string | undefined): ToolUserError {
  switch (code) {
    case 'not_found':
      return new ToolUserError('そのレコードが見つかりません（このプロジェクトに無いか、すでに消えています）', 404)
    case 'forbidden':
      return new ToolUserError('このプロジェクトの営業データを消す権限がありません', 403)
    case 'manage_required':
      return new ToolUserError(
        '取引先・商談・リードを消せるのは、営業データを使える人を決められる人（プロジェクトの管理者・組織のオーナー）だけです',
        403
      )
    case 'target_mismatch':
      return new ToolUserError(
        '確認用のトークンは、別のレコード（または別のプロジェクト・種類）の下見のものです。何も消していません。消したいレコードの下見（dryRun=true）で出たトークンを使ってください',
        409
      )
    case 'invalid_token':
      return new ToolUserError(
        '確認用のトークンが無効か、期限切れ、またはすでに使われています。もう一度、下見（dryRun=true）からやり直してください',
        409
      )
    default:
      return new ToolUserError('消せませんでした。しばらくしてからやり直してください', 409)
  }
}

/** 消す前の下見。何も消さず、確認トークン（5 分有効・1 回だけ使える）を返す */
export async function dryRunCrmDelete(params: {
  ctx: Pick<AuthContext, 'keyId' | 'userId'>
  spaceId: string
  object: CrmObjectName
  id: string
}): Promise<CrmDryRunDeleteResult> {
  if (!params.ctx.userId) throw new ToolUserError(USER_REQUIRED_MESSAGE, 403)

  const supabase = getSupabaseClient()
  const { data, error } = await supabase.rpc('crm_dry_run_delete', {
    p_key_id: params.ctx.keyId,
    p_actor: params.ctx.userId,
    p_space: params.spaceId,
    p_object: params.object,
    p_id: params.id,
  })
  if (error) throw hideDbError(error, 'crm_dry_run_delete', '削除の下見に失敗しました。しばらくしてからやり直してください')

  const r = data as { success?: boolean; error?: string; object?: string; id?: string; label?: string; confirm_token?: string; expires_in_seconds?: number } | null
  if (!r || r.success !== true) throw businessError(r?.error)
  return {
    object: r.object ?? params.object,
    id: r.id ?? params.id,
    label: r.label ?? '',
    confirmToken: r.confirm_token ?? '',
    expiresInSeconds: r.expires_in_seconds ?? 0,
  }
}

/** 下見のトークンで、実際に 1 件消す。紐づく行があって消せないとき、トークンは使われずに残る */
export async function confirmCrmDelete(params: {
  ctx: Pick<AuthContext, 'keyId' | 'userId'>
  confirmToken: string
  /** 消すつもりの space と種類。下見したものと違えば、消さずに断る（範囲の外の space で確定させない） */
  spaceId: string
  object: CrmObjectName
  /** 消すつもりの行の id。下見した行と違えば、消さずに断る（トークンの取り違えの防止） */
  id: string
}): Promise<CrmConfirmDeleteResult> {
  if (!params.ctx.userId) throw new ToolUserError(USER_REQUIRED_MESSAGE, 403)

  const supabase = getSupabaseClient()
  const { data, error } = await supabase.rpc('crm_confirm_delete', {
    p_key_id: params.ctx.keyId,
    p_actor: params.ctx.userId,
    p_confirm_token: params.confirmToken,
    p_space: params.spaceId,
    p_object: params.object,
    p_expect_id: params.id,
  })
  if (error) {
    if (error.code === '23503') {
      throw new ToolUserError(
        'このレコードに紐づく商談などが残っているため、消せません。先に紐づくものを消すか、付け替えてください',
        409,
        { cause: error }
      )
    }
    throw hideDbError(error, 'crm_confirm_delete', '削除の確定に失敗しました。しばらくしてからやり直してください')
  }

  const r = data as { success?: boolean; error?: string; deleted_count?: number; object?: string; id?: string } | null
  if (!r || r.success !== true) throw businessError(r?.error)
  if (!r.deleted_count) throw businessError('not_found')
  return { deletedCount: r.deleted_count, object: r.object ?? '', id: r.id ?? '' }
}
