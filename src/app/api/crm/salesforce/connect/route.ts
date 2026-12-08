import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { mfaGuardResponse } from '@/lib/auth/apiMfaGuard'
import { loginBaseUrl, parseLoginHost } from '@/lib/crm/sf/loginHost'
import { createPkcePair, pkceCookieName, signSfState } from '@/lib/crm/sf/oauthState'
import { checkSfPermission, isSameOrigin, readSfConfig } from '@/lib/crm/sf/routeConfig'

/**
 * Salesforce 接続の開始。裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md
 * - POST・Cookie 認証だけ（Bearer は受けない）。他サイトのリンク 1 つで接続させられないよう Origin を確かめる。
 * - 応答は 200 JSON の認可 URL（画面が遷移する）。302 にしない。
 * - code_verifier は短命の httpOnly cookie、code_challenge は署名つき state に入れる。
 */
export const runtime = 'nodejs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PKCE_COOKIE_MAX_AGE = 600

export async function POST(request: NextRequest) {
  const config = readSfConfig()
  if (!config) return NextResponse.json({ error: 'not_configured' }, { status: 503 })
  if (!isSameOrigin(request, config.appOrigin)) {
    return NextResponse.json({ error: 'invalid_origin' }, { status: 403 })
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  const mfaBlock = await mfaGuardResponse(supabase as unknown as SupabaseClient, user)
  if (mfaBlock) return mfaBlock

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'invalid_body' }, { status: 400 })
  }
  const raw = (body && typeof body === 'object' ? body : {}) as { spaceId?: unknown; loginHost?: unknown }
  if (typeof raw.spaceId !== 'string' || !UUID_RE.test(raw.spaceId)) {
    return NextResponse.json({ error: 'invalid_body' }, { status: 400 })
  }
  const loginHost = typeof raw.loginHost === 'string' ? parseLoginHost(raw.loginHost) : null
  if (!loginHost) return NextResponse.json({ error: 'invalid_login_host' }, { status: 400 })
  const spaceId = raw.spaceId

  // 本人のクライアントで確かめる（admin クライアントだと auth.uid() が空になる）
  const perm = await checkSfPermission(supabase as unknown as SupabaseClient, spaceId)
  if (!perm.ok) {
    if (perm.reason === 'failed') return NextResponse.json({ error: 'failed' }, { status: 500 })
    return NextResponse.json({ error: perm.reason }, { status: perm.reason === 'not_found' ? 404 : 403 })
  }

  const { verifier, challenge } = createPkcePair()
  const state = signSfState(
    { k: 'crm_sf', v: 1, spaceId, orgId: perm.orgId, userId: user.id, loginHost, cc: challenge, ts: Date.now() },
    config.stateSecret,
  )
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: 'api refresh_token',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'login consent',
  })
  const url = `${loginBaseUrl(loginHost)}/services/oauth2/authorize?${params.toString()}`

  const response = NextResponse.json({ url })
  response.headers.set('cache-control', 'no-store')
  response.cookies.set(pkceCookieName(challenge, config.secureCookie), verifier, {
    httpOnly: true,
    secure: config.secureCookie,
    sameSite: 'lax',
    path: '/',
    maxAge: PKCE_COOKIE_MAX_AGE,
  })
  return response
}
