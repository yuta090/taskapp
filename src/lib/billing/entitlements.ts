import type { SupabaseClient } from '@supabase/supabase-js'
import {
  applyQuoteDeltasToLimits,
  sumApprovedQuoteDeltas,
  type BillingQuoteRow,
} from './quotes'

/**
 * Entitlement layer (phase 1).
 *
 * Source of truth is `org_billing.plan_id`. Feature availability per plan is
 * kept as a code-level map (PLAN_FEATURES) — no feature columns/tables are
 * added to the DB. This module only resolves "what plan/features does this
 * org have" — it does NOT gate any feature yet (that's a later phase).
 */

export type PlanId = 'free' | 'pro' | 'enterprise'
export type Feature =
  | 'line_pickup_dual_mode' // 会話からの自動タスク拾い（dual mode）
  | 'timed_line_reminders' // 時刻リマインド
  | 'own_line_account' // 自社名義Bot(白ラベル)の登録・共有→専用への移行開始
  | 'line_direct_dm' // 担当者への1:1個別DM配信（共有botは構造的に不可）
  | 'instant_line_notify' // 即時通知（Freeは日次digest統合のみ）
  | 'external_chat_channels' // LINE以外の他チャット連携（Discord等の共有Bot受信の新規紐付け）＝Proの売り。channel非依存
  | 'pooled_ai_key' // 当社提供のプールAI鍵を使える（BYO鍵の崖を撤去）。Pro専有。原価は当社持ち→org別月次上限で執行
  | 'remote_mcp' // 外部チャット(ChatGPT等)からのリモートMCP接続。**全プラン**。差は接続数(maxMcpConnections)で付ける
  | 'crm' // 営業機能（CRM）。**全プラン**。出し分けはプランでなく許可リスト(src/lib/crm/access.ts)と space ごとのチェックで行う

const PLAN_IDS: ReadonlySet<string> = new Set<PlanId>(['free', 'pro', 'enterprise'])

// Pro/Enterprise の中核価値（白ラベル・1:1DM・即時・時刻リマインド）を pro 以上に集約する。
// 事業判断(2026-07): 自動タスク拾い(line_pickup_dual_mode)は Free にも開放し入口として機能させる。
//   ただし差別化として Free は日次digestまとめのみ・即時通知(instant_line_notify)は Pro 専有とする
//   （＝「拾い」ではなく「即時性」で課金差をつける）。
export const PLAN_FEATURES: Record<PlanId, ReadonlySet<Feature>> = {
  free: new Set(['line_pickup_dual_mode', 'remote_mcp', 'crm']),
  pro: new Set([
    'line_pickup_dual_mode',
    'remote_mcp',
    'crm',
    'timed_line_reminders',
    'own_line_account',
    'line_direct_dm',
    'instant_line_notify',
    'external_chat_channels',
    'pooled_ai_key',
  ]),
  enterprise: new Set([
    'line_pickup_dual_mode',
    'remote_mcp',
    'crm',
    'timed_line_reminders',
    'own_line_account',
    'line_direct_dm',
    'instant_line_notify',
    'external_chat_channels',
    'pooled_ai_key',
  ]),
}

/**
 * 数量制限（プランごと）。機能フラグ(PLAN_FEATURES)とは別マップにする。
 * DBに列は足さない phase 1 方針を維持（コード内マップ）。null = 無制限。
 * monthlySharedPushQuota は共通LINE(共有bot)の送信クォータ。org_billing への書込
 * （新規作成RPC・Stripe webhook・reconcile）を契機に DBトリガー trg_org_billing_sync_push_quota
 * が効果的プランから org_channel_policy.monthly_push_quota へ同期する（コンソール直書きは禁止）。
 * 実装: supabase/migrations/20260720201858_org_push_quota_from_plan.sql（free=50 の値は
 * app_org_push_quota() の c_free_quota と本マップを orgPushQuotaParity.test.ts で一致固定）。
 *
 * NOTE(要決定・数値): 下記は仮の初期値。実運用の集計（有料org数・平均グループ数・push実績）を見て
 *   確定する。Free は「狭く始めて広げる」（増やすのは無風・減らすのは炎上）ため小さめに置く。
 *
 * ⚠ 重要(fable指摘・要フォローアップ): LINE無料枠(200通/月)は「LINEアカウント単位・共有bot全org相乗り」で
 *   あり org 単位ではない。よって monthlySharedPushQuota を「org別cap」だけで運用すると、1 Free org が
 *   共有アカウントの無料枠を食い潰し持ち出しが非有界になる。正しくは【グローバル予算(200×アカウント数＋
 *   許容持ち出し) ＋ org別cap(日次digest 1通/日から逆算した実効 ~35-60通/月)】の二層制にする。
 *   下の org別cap は日次digest設計に沿った安全側の値に下げ、グローバル予算の実装は別PR。
 */
export interface PlanLimits {
  /** 接続できる相手先グループ数の上限。null=無制限 */
  maxLineGroups: number | null
  /** 共通LINE(共有bot)の org別 月間送信クォータ（日次digest基準の安全側仮値）。null=無制限 */
  monthlySharedPushQuota: number | null
  /**
   * LINE以外の外部チャット（Discord等の共有Bot受信）で紐付けできるチャンネル/グループ数の上限。
   * external_chat_channels 機能とセットで、新規紐付け（claim承認）の確立境界のみを絞る。
   * maxLineGroups とは別カウント。free=0（Pro専有）。null=無制限。
   * NOTE(要決定・数値): 価格未確定方針と同様、安全側の仮値。実運用の集計を見て確定する。
   */
  maxExternalChatGroups: number | null
  /**
   * 作成できるプロジェクト(spaces.type='project')数の上限。null=無制限。
   *
   * 課金モデルの第2の物差し（2026-07-26 決定・案A）。秘書用途（士業/事務所）は「相手先グループ数」で
   * tier が上がるが、タスク管理単体で使う層（開発会社等）はグループを繋がないため、そちらは
   * 「同時に走るプロジェクト数」で規模に比例させる。**値段の階段は Free/Pro/Enterprise の1本のまま**、
   * 各プランに2枠を置き「足りない方」で tier が上がる（用途別プラン分割はしない＝案A）。
   *
   * 数え方と執行（正本は projectCapacity.ts / 本文はその要約）:
   *   - type='project' かつ archived_at IS NULL のみカウント（personal は課金対象外・片付ければ空く）
   *   - **新規作成のみ拒否**。既存プロジェクトは上限超過でも絶対に止めない/隠さない
   *   - タスク数では絶対に課金しない（使うほど高い＝プロダクトの価値を殺す）
   *
   * NOTE(要決定・数値): 仮値。狭く始めて広げる（増やすのは無風・減らすのは炎上）。
   */
  maxProjects: number | null
  /**
   * 内部メンバー（org_memberships の owner/member）の上限。null=無制限。
   *
   * **実際の執行はDB側**（plans.members_limit → rpc_check_org_limits → 招待の作成/受諾で拒否）。
   * 本マップはアプリ側の表示・判定用で、値の一致は planLimitsParity.test.ts が固定する。
   * 「人を増やす＝プランを上げる」の階段そのもの。最上位(pro)の枠を超えた分を
   * 「1人あたりの追加料金」で伸ばす席課金は別PR（金額未定）。
   */
  maxMembers: number | null
  /**
   * 相手先ユーザー（org_memberships の role='client'）の上限。null=無制限。
   *
   * 全プラン無制限で固定する。相手を招くほど費用が増える形はこの製品の価値
   * （相手と一緒に使う）を殺すため、ここは課金の物差しにしない。
   * 相手先側の量は「接続グループ数」(maxLineGroups) で既に有界。
   */
  maxClientUsers: number | null
  /**
   * 外部チャット(ChatGPT等)からのリモートMCP接続の数の上限。org 単位。null=無制限。
   *
   * リモートMCPは **Pro 専有にしない**（2026-09-17 決定）。APIキーと同じ「本人の権限を本人のAIが
   * 使う」経路であり、Pro の売り（自社名義・即時・個別DM・他ツールへの同期）とは別物。ここを
   * 閉じると ChatGPT からの試用が消える。CLAUDE.md の「外部連携は原則Pro専有」の例外として明記する。
   *
   * 数え方と執行（正本は mcpConnectionCapacity.ts）:
   *   - api_keys の issued_via='oauth' かつ is_active=true の行数（org 単位）
   *   - **同意が確定する瞬間の1箇所でだけ見る**。ツール呼び出しごと・合鍵の付け替え時には見ない
   *   - **新規の拒否のみ**。プランが下がっても既存の接続は切らない（チャネル連携と同じ作法）
   */
  maxMcpConnections: number | null
}

export const PLAN_LIMITS: Record<PlanId, PlanLimits> = {
  free: {
    maxLineGroups: 3,
    monthlySharedPushQuota: 50,
    maxExternalChatGroups: 0,
    maxProjects: 3,
    maxMembers: 5,
    maxClientUsers: null,
    maxMcpConnections: 2,
  },
  pro: {
    maxLineGroups: 50,
    monthlySharedPushQuota: null,
    maxExternalChatGroups: 50,
    maxProjects: 30,
    maxMembers: 30,
    maxClientUsers: null,
    maxMcpConnections: null,
  },
  enterprise: {
    maxLineGroups: null,
    monthlySharedPushQuota: null,
    maxExternalChatGroups: null,
    maxProjects: null,
    maxMembers: null,
    maxClientUsers: null,
    maxMcpConnections: null,
  },
}

export function planLimits(plan: PlanId): PlanLimits {
  return PLAN_LIMITS[plan]
}

export interface OrgBillingRow {
  plan_id: string | null
  status: string | null
  current_period_end: string | null // ISO or null
  cancel_at_period_end: boolean | null
}

const PAST_DUE_GRACE_PERIOD_MS = 14 * 24 * 60 * 60 * 1000

function isPlanId(value: string | null | undefined): value is PlanId {
  return typeof value === 'string' && PLAN_IDS.has(value)
}

/**
 * Pure function. Given an org_billing row (or null) and the current time,
 * returns the effective plan. Fail-closed: any unrecognized/ambiguous state
 * resolves to 'free'.
 */
export function resolvePlanFromBilling(row: OrgBillingRow | null, now: Date): PlanId {
  if (!row) return 'free'
  if (!isPlanId(row.plan_id)) return 'free'

  const plan = row.plan_id

  if (row.status === 'active' || row.status === 'trialing') {
    // cancel_at_period_end=true still keeps the plan active until the period actually ends.
    return plan
  }

  if (row.status === 'past_due') {
    if (!row.current_period_end) return 'free'
    const periodEndMs = new Date(row.current_period_end).getTime()
    if (Number.isNaN(periodEndMs)) return 'free'
    const graceDeadlineMs = periodEndMs + PAST_DUE_GRACE_PERIOD_MS
    return now.getTime() <= graceDeadlineMs ? plan : 'free'
  }

  // canceled / unpaid / incomplete_expired / unknown -> free
  return 'free'
}

export function planHasFeature(plan: PlanId, feature: Feature): boolean {
  return PLAN_FEATURES[plan].has(feature)
}

/**
 * Resolves an org's plan + feature access using a service-role client.
 * Always resolves (never throws) — DB errors fail-closed to 'free'.
 */
export async function resolveOrgEntitlements(
  admin: SupabaseClient,
  orgId: string,
  now: Date = new Date()
): Promise<{ planId: PlanId; has: (f: Feature) => boolean }> {
  let planId: PlanId = 'free'

  try {
    const { data, error } = await admin
      .from('org_billing')
      .select('plan_id,status,current_period_end,cancel_at_period_end')
      .eq('org_id', orgId)
      .maybeSingle()

    if (error) {
      planId = resolvePlanFromBilling(null, now)
    } else {
      planId = resolvePlanFromBilling((data as OrgBillingRow | null) ?? null, now)
    }
  } catch {
    // Never throw — fail-closed to free.
    planId = 'free'
  }

  return {
    planId,
    has: (f: Feature) => planHasFeature(planId, f),
  }
}

/**
 * org の実効数量上限（PlanLimits）を1点で解決する seam。
 *
 * 現状はプラン由来（resolveOrgEntitlements → planLimits）と同値＝**挙動不変**。
 * この関数を用意する目的は、将来「相手追加パック」等で org 単位に上限を上書きする際、
 * 上書きロジックをここ1箇所に閉じ込めるため（呼び出し側=容量判定は resolveOrgLimits だけを見る）。
 * 課金モデル裁定（2026-07-24・Fable）: 真の従量(metered)は作らず、必要になったら
 * このseamの中で org 別 override（Stripe quantity パック由来）を足す二段構え。
 *
 * DBエラー/行なしは resolveOrgEntitlements 経由で fail-closed（free の上限）に倒れる。
 */
export async function resolveOrgLimits(
  admin: SupabaseClient,
  orgId: string,
  now: Date = new Date()
): Promise<PlanLimits> {
  const { planId } = await resolveOrgEntitlements(admin, orgId, now)
  const base = planLimits(planId)

  // 枠追加（見積もり承認）の加算。override テーブルは作らず billing_quotes の
  // approved 行の合算をここで足す（quote 行が唯一の正本）。
  // free は加算しない＝解約後に枠だけ残らない。取得失敗は「加算しない」＝fail-closed。
  if (planId === 'free') return base

  try {
    const { data, error } = await admin
      .from('billing_quotes')
      .select('status,add_members,add_line_groups,add_external_chat_groups')
      .eq('org_id', orgId)
      .eq('status', 'approved')

    if (error || !data) return base
    return applyQuoteDeltasToLimits(base, sumApprovedQuoteDeltas(data as BillingQuoteRow[]), planId)
  } catch {
    return base
  }
}
