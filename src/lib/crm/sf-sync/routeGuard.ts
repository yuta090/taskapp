/**
 * 同期のルート（fields・sync-settings・dry-run）の共通の入口。
 * 裁定: .claude/handoffs/crm/pr21-sf-import-decision.md（Cookie だけ・MCP/CLI に出さない）
 *
 * 順番（接続のルートと同じ）: 設定 → Origin → Bearer を断る → 本人確認 → 二要素認証 → body → 権限 2 つ。
 * Bearer（アプリ・CLI）は受けない。ブラウザの Cookie だけを使う。
 * 権限の確認は本人のクライアントで行う（admin クライアントだと auth.uid() が空になる）。
 */
import { NextResponse } from 'next/server'
import type { SupabaseClient, User } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { mfaGuardResponse } from '@/lib/auth/apiMfaGuard'
import { checkSfPermission, isSameOrigin, readSfConfig, type SfConfig } from '@/lib/crm/sf/routeConfig'

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 応答は常に no-store（接続の状態・設定を共有キャッシュに残さない） */
export function sfJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
}

export type SfSyncAuth = {
  config: SfConfig
  supabase: SupabaseClient
  user: User
  spaceId: string
  orgId: string
  /** 読み取った body 全体（ルートごとの項目はルート側で検査する） */
  body: Record<string, unknown>
}

export async function authorizeSfSyncRequest(
  request: Request,
): Promise<{ ok: true; auth: SfSyncAuth } | { ok: false; response: NextResponse }> {
  const deny = (body: unknown, status: number) => ({ ok: false as const, response: sfJson(body, status) })

  const config = readSfConfig()
  if (!config) return deny({ error: 'not_configured' }, 503)
  if (!isSameOrigin(request, config.appOrigin)) return deny({ error: 'invalid_origin' }, 403)
  // Bearer は受けない（本人確認の前に断る。Cookie と併用されても同じ）
  if (request.headers.get('authorization')) return deny({ error: 'unauthorized' }, 401)

  const supabase = (await createClient()) as unknown as SupabaseClient
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return deny({ error: 'unauthorized' }, 401)
  const mfaBlock = await mfaGuardResponse(supabase, user)
  if (mfaBlock) return { ok: false, response: mfaBlock }

  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return deny({ error: 'invalid_body' }, 400)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return deny({ error: 'invalid_body' }, 400)
  const body = raw as Record<string, unknown>
  const spaceId = body.spaceId
  if (typeof spaceId !== 'string' || !UUID_RE.test(spaceId)) return deny({ error: 'invalid_body' }, 400)

  const perm = await checkSfPermission(supabase, spaceId)
  if (!perm.ok) {
    if (perm.reason === 'failed') return deny({ error: 'failed' }, 500)
    return deny({ error: perm.reason }, perm.reason === 'not_found' ? 404 : 403)
  }
  return { ok: true, auth: { config, supabase, user, spaceId, orgId: perm.orgId, body } }
}
