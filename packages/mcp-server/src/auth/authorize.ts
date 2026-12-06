/**
 * MCP Authorization Module
 *
 * 全てのMCPツールはこのモジュールを通じて権限チェックを行う
 */

import { getSupabaseClient } from '../supabase/client.js'
import { AUTH_REASON_LABELS, actionNotAllowedReason } from '../lib/authReasonLabels.js'

export type ActionType = 'read' | 'write' | 'delete' | 'bulk'

/**
 * change_log トリガー（誰が・どの経路で書いたか。supabase 側 PR #1027）向けの送信元区分。
 * service_role の書き込みで DB がこのヘッダー（x-agentpm-channel）を信用するのは
 * この値の並びだけ（DB側の許可リストと一致させること）。
 */
export type Channel =
  | 'app'
  | 'cli'
  | 'mcp'
  | 'stdio'
  | 'portal'
  | 'cron'
  | 'webhook'
  | 'connector'
  | 'admin'
  | 'system'

export interface AuthContext {
  keyId: string
  userId: string | null
  orgId: string
  scope: 'space' | 'org' | 'user'
  /** scope=space の鍵（プロジェクト設定で作った鍵）が属するプロジェクト。取れなければ null */
  spaceId?: string | null
  allowedSpaceIds: string[] | null
  allowedActions: ActionType[]
  /** どの受け口で認証したか（CLI / MCP / stdio）。API キーの行データには無いので必ず呼び出し元が渡す */
  channel: Channel
  /**
   * 鍵の「営業データを扱う」の印と、鍵の出どころ（'manual' / 'oauth'）。OAuth の合鍵（rpc_validate_oauth_token）から
   * 作ったときだけ入る。リモート MCP の口（/api/mcp と /api/mcp/crm）が、口と鍵の種類の組み合わせを断るために読む。
   * 権限の本体ではない（CRM の道具は crm_authorize が DB で印を確かめ直す）
   */
  crmEnabled?: boolean
  issuedVia?: string
}

export interface AuthorizeResult {
  allowed: boolean
  role?: string
  scope?: string
  reason: string
}

export interface AuthorizeParams {
  ctx: AuthContext
  spaceId: string
  action: ActionType
  resourceType?: string
  resourceId?: string
}

/**
 * 権限チェックを実行
 * DB側のmcp_authorize関数を呼び出す
 */
export async function authorize(params: AuthorizeParams): Promise<AuthorizeResult> {
  const { ctx, spaceId, action, resourceType, resourceId } = params
  const supabase = getSupabaseClient()

  // space_idが必須（横断アクセスでも操作対象は明示）
  if (!spaceId) {
    return {
      allowed: false,
      reason: AUTH_REASON_LABELS.spaceIdRequired
    }
  }

  // アクションがAPIキーで許可されているかローカルチェック
  if (!ctx.allowedActions.includes(action)) {
    return {
      allowed: false,
      reason: actionNotAllowedReason(action)
    }
  }

  // scope='user'でallowed_space_idsが設定されている場合のローカルチェック
  if (ctx.scope === 'user' && ctx.allowedSpaceIds && !ctx.allowedSpaceIds.includes(spaceId)) {
    return {
      allowed: false,
      reason: AUTH_REASON_LABELS.spaceNotAllowed
    }
  }

  // DB側で詳細な権限チェック
  const { data, error } = await supabase.rpc('mcp_authorize', {
    p_key_id: ctx.keyId,
    p_user_id: ctx.userId,
    p_space_id: spaceId,
    p_action: action,
    p_resource_type: resourceType || null,
    p_resource_id: resourceId || null,
  })

  if (error) {
    // 詳しい内容はサーバーの記録だけに残す。この reason は「権限エラー: 」を付けて
    // 呼んだ人にそのまま返る決まりなので、DBの生の文言を混ぜない
    console.error('mcp_authorize failed:', error.code, error.message)
    return {
      allowed: false,
      reason: '権限を確認できませんでした。しばらくしてからやり直してください'
    }
  }

  return data as AuthorizeResult
}

/**
 * 監査ログを記録
 */
export async function logUsage(params: {
  ctx: AuthContext
  spaceId: string
  action: ActionType
  toolName: string
  resourceType?: string
  resourceId?: string
  success: boolean
  errorMessage?: string
  metadata?: Record<string, unknown>
}): Promise<void> {
  const supabase = getSupabaseClient()

  try {
    await supabase.rpc('mcp_log_usage', {
      p_key_id: params.ctx.keyId,
      p_user_id: params.ctx.userId,
      p_space_id: params.spaceId,
      p_action: params.action,
      p_tool_name: params.toolName,
      p_resource_type: params.resourceType || null,
      p_resource_id: params.resourceId || null,
      p_success: params.success,
      p_error_message: params.errorMessage || null,
      p_metadata: params.metadata || {},
    })
  } catch (err) {
    // 監査ログの失敗は操作をブロックしない
    console.error('Failed to log usage:', err)
  }
}

/**
 * 権限チェック + 監査ログを一括で行うヘルパー
 */
export async function authorizeAndLog(params: {
  ctx: AuthContext
  spaceId: string
  action: ActionType
  toolName: string
  resourceType?: string
  resourceId?: string
}): Promise<AuthorizeResult> {
  const result = await authorize({
    ctx: params.ctx,
    spaceId: params.spaceId,
    action: params.action,
    resourceType: params.resourceType,
    resourceId: params.resourceId,
  })

  // 監査ログを非同期で記録（結果を待たない）
  void logUsage({
    ctx: params.ctx,
    spaceId: params.spaceId,
    action: params.action,
    toolName: params.toolName,
    resourceType: params.resourceType,
    resourceId: params.resourceId,
    success: result.allowed,
    errorMessage: result.allowed ? undefined : result.reason,
  })

  return result
}

/**
 * 認証コンテキストをAPIキーから作成
 */
export function createAuthContext(
  keyData: {
    key_id: string
    user_id: string | null
    org_id: string
    scope: string
    allowed_space_ids: string[] | null
    allowed_actions: string[]
    space_id?: string | null
    crm_enabled?: boolean
    issued_via?: string
  },
  channel: Channel,
): AuthContext {
  return {
    keyId: keyData.key_id,
    userId: keyData.user_id,
    orgId: keyData.org_id,
    scope: keyData.scope as 'space' | 'org' | 'user',
    spaceId: keyData.space_id ?? null,
    allowedSpaceIds: keyData.allowed_space_ids,
    allowedActions: keyData.allowed_actions as ActionType[],
    channel,
    ...(keyData.crm_enabled !== undefined ? { crmEnabled: keyData.crm_enabled } : {}),
    ...(keyData.issued_via !== undefined ? { issuedVia: keyData.issued_via } : {}),
  }
}
