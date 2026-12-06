import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * 外部チャットとの接続を、その人に許してよいか。
 *
 * ⚠ 相手先（client）・協力会社（vendor）は接続できない。API キーと同じ扱いで、
 * 社内メンバー専用にする（DB 側でも mcp_authorize が同じ判断をするが、
 * 同意画面でも先に弾いて理由を見せる）。
 */

/** 外部チャットにつないでよい組織の役割 */
const ALLOWED_ORG_ROLES = new Set(['owner', 'admin', 'member'])

export interface ConnectableOrg {
  orgId: string
  orgName: string
  role: string
}

/** その人が外部チャットにつなげる組織の一覧。1つも無ければ空 */
export async function listConnectableOrgs(
  supabase: SupabaseClient,
  userId: string,
): Promise<ConnectableOrg[]> {
  const { data, error } = await supabase
    .from('org_memberships')
    .select('org_id, role, organizations(name)')
    .eq('user_id', userId)

  if (error || !data) return []

  return (data as unknown as { org_id: string; role: string; organizations: { name: string } | null }[])
    .filter((row) => ALLOWED_ORG_ROLES.has(row.role))
    .map((row) => ({
      orgId: row.org_id,
      orgName: row.organizations?.name || '（名称未設定）',
      role: row.role,
    }))
}

/** その組織につないでよいか（同意の直前にもう一度確かめる） */
export async function canConnectOrg(
  supabase: SupabaseClient,
  userId: string,
  orgId: string,
): Promise<boolean> {
  const { data } = await supabase
    .from('org_memberships')
    .select('role')
    .eq('user_id', userId)
    .eq('org_id', orgId)
    .maybeSingle()

  return !!data && ALLOWED_ORG_ROLES.has(data.role)
}

/** 同意画面で選べる操作の範囲 */
export type ConsentLevel = 'read' | 'write'

export function actionsForLevel(level: ConsentLevel): string[] {
  // 消す・一括は OAuth では出さない（画面で発行する鍵でのみ使える）
  return level === 'write' ? ['read', 'write'] : ['read']
}

export function isConsentLevel(value: unknown): value is ConsentLevel {
  return value === 'read' || value === 'write'
}

// =============================================================================
// 接続の口（タスク / 営業データ）
// =============================================================================

/**
 * 接続の口の種類。OAuth の接続 1 本は口 1 つにだけ通す（Fable 裁定 PR10）。
 *   tasks … /api/mcp（タスク・会議・Wiki など）
 *   crm   … /api/mcp/crm（営業データ。取引先・商談・リード・責任者）
 */
export type ResourceKind = 'tasks' | 'crm'

/** 営業データの scope 名。oauth-authorization-server の scopes_supported には載せない（resource が主、scope は補助） */
export const CRM_SCOPE = 'agentpm.crm'

const CRM_PATH = '/api/mcp/crm'
const TASKS_PATH = '/api/mcp'

export type ResolvedResourceKind = { ok: true; kind: ResourceKind } | { ok: false; error: 'invalid_target' }

/**
 * 接続の口を決める。**種別の判定はここ 1 か所だけ**（同意画面・同意の受け口・引換券の交換が同じ関数を使う）。
 *
 *   - resource が `<origin>/api/mcp/crm` なら crm、`<origin>/api/mcp` なら tasks（scope に agentpm.crm があっても tasks）
 *   - resource が無く、scope に agentpm.crm があれば crm
 *   - resource も scope も無ければ tasks
 *   - 知らない resource（別のオリジン・別のパス・クエリや断片つき）は invalid_target
 *
 * origin は、いま来ているリクエストのオリジン。hidden の値や過去の値は信じず、受けるたびにこの関数で出し直す。
 */
export function resolveResourceKind(params: {
  resource?: string | null
  scope?: string | null
  origin: string
}): ResolvedResourceKind {
  const resource = (params.resource ?? '').trim()

  if (resource) {
    let url: URL
    try {
      url = new URL(resource)
    } catch {
      return { ok: false, error: 'invalid_target' }
    }
    if (url.origin !== params.origin || url.search || url.hash) {
      return { ok: false, error: 'invalid_target' }
    }
    const path = url.pathname.replace(/\/+$/, '')
    if (path === CRM_PATH) return { ok: true, kind: 'crm' }
    if (path === TASKS_PATH) return { ok: true, kind: 'tasks' }
    return { ok: false, error: 'invalid_target' }
  }

  const scopes = (params.scope ?? '').split(/\s+/).filter(Boolean)
  return { ok: true, kind: scopes.includes(CRM_SCOPE) ? 'crm' : 'tasks' }
}

/** 引換券を替えるときに返す scope。営業データは `agentpm.crm agentpm.read` の形（PR10 は read 固定） */
export function scopeForGrant(kind: ResourceKind, allowedActions: readonly string[]): string {
  if (kind === 'crm') return `${CRM_SCOPE} agentpm.read`
  return allowedActions.map((a) => `agentpm.${a}`).join(' ')
}

// =============================================================================
// 営業データの space の選択（同意画面と同意の受け口）
// =============================================================================

export interface CrmSpaceOption {
  orgId: string
  spaceId: string
  spaceName: string
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string): boolean {
  return UUID_RE.test(value)
}

/** 1 回の同意で選べる space の上限。それ以上は画面でも受け口でも断る（鍵の allowed_space_ids を肥大させない） */
export const MAX_CRM_CONSENT_SPACES = 50

/**
 * その space の営業データを、本人が今読める（または書ける）か。
 * DB の app_can_read_crm / app_can_write_crm（本人のセッションで呼ぶ。チェックの行 ＋ 社内 ＋ 組織の一致）をそのまま使う。
 */
export async function canAccessCrmSpace(
  supabase: SupabaseClient,
  orgId: string,
  spaceId: string,
  level: ConsentLevel,
): Promise<boolean> {
  const { data, error } = await supabase.rpc(level === 'write' ? 'app_can_write_crm' : 'app_can_read_crm', {
    p_space: spaceId,
    p_org: orgId,
  })
  return !error && data === true
}

/**
 * 選ばれた space を **1 件ずつ**確かめ直す。1 件でも外れたら false（全体を断る）。
 * 画面から来た値（hidden・チェックボックス）は信じない。
 */
export async function verifyCrmSpaces(
  supabase: SupabaseClient,
  orgId: string,
  spaceIds: readonly string[],
  level: ConsentLevel,
): Promise<boolean> {
  if (spaceIds.length === 0 || spaceIds.length > MAX_CRM_CONSENT_SPACES) return false
  if (!spaceIds.every(isUuid)) return false
  const results = await Promise.all(spaceIds.map((id) => canAccessCrmSpace(supabase, orgId, id, level)))
  return results.every(Boolean)
}

/**
 * 同意画面に並べる space。本人が読める（チェックがあり、社内の）space だけを、組織ごとに返す。
 * 並べるのは便宜で、同意の受け口が 1 件ずつ確かめ直すのが本体。
 */
export async function listCrmSpaceOptions(
  supabase: SupabaseClient,
  userId: string,
  orgIds: readonly string[],
): Promise<CrmSpaceOption[]> {
  if (orgIds.length === 0) return []

  const { data: accessRows } = await supabase
    .from('crm_space_access')
    .select('space_id, org_id')
    .eq('user_id', userId)
    .in('org_id', orgIds as string[])

  const candidates = ((accessRows ?? []) as { space_id: string; org_id: string }[]).slice(0, MAX_CRM_CONSENT_SPACES * 4)
  if (candidates.length === 0) return []

  const [{ data: spaceRows }, readable] = await Promise.all([
    supabase.from('spaces').select('id, name').in('id', candidates.map((c) => c.space_id)),
    Promise.all(candidates.map((c) => canAccessCrmSpace(supabase, c.org_id, c.space_id, 'read'))),
  ])

  const names = new Map(((spaceRows ?? []) as { id: string; name: string | null }[]).map((s) => [s.id, s.name]))
  return candidates
    .filter((_, i) => readable[i])
    .map((c) => ({ orgId: c.org_id, spaceId: c.space_id, spaceName: names.get(c.space_id) || '（名称未設定）' }))
}
