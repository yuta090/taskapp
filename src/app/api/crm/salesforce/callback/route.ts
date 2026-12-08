import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { mfaRedirectResponse } from '@/lib/auth/apiMfaGuard'
import { pkceChallengeOf, pkceCookieName, verifySfState } from '@/lib/crm/sf/oauthState'
import type { SfResultCode } from '@/lib/crm/sf/resultCodes'
import { checkSfPermission, readSfConfig, sfDeps, sfSettingsPath } from '@/lib/crm/sf/routeConfig'
import { exchangeSfCode, saveSfConnection, supabaseSfConnRepo } from '@/lib/crm/sf/tokenStore'

/**
 * Salesforce 接続の戻り先。裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md
 * - どの分岐の応答でも verifier の cookie を消す（二度踏みは cookie と SF の認可コード 1 回きりで止める）。
 * - 戻り先は appOrigin＋サーバーが組んだパスだけ。クエリには結果コードの列挙の値だけを載せる。
 *   SF の error_description・code・state・トークンは URL にもログにも出さない。
 */
export const runtime = 'nodejs'

const PKCE_COOKIE_PREFIXES = ['__Host-crm_sf_pkce_', 'crm_sf_pkce_']

export async function GET(request: NextRequest) {
  const config = readSfConfig()

  /** 応答に、リクエストにある verifier の cookie の削除を足す */
  const finish = (response: NextResponse): NextResponse => {
    for (const { name } of request.cookies.getAll()) {
      if (!PKCE_COOKIE_PREFIXES.some((p) => name.startsWith(p))) continue
      response.cookies.set(name, '', {
        httpOnly: true,
        secure: name.startsWith('__Host-') || (config?.secureCookie ?? false),
        sameSite: 'lax',
        path: '/',
        maxAge: 0,
      })
    }
    response.headers.set('cache-control', 'no-store')
    return response
  }

  if (!config) {
    // 戻り先の origin を決められないので、この 1 件だけリクエストの origin を使う
    return finish(NextResponse.redirect(new URL('/?sf=not_configured', request.url)))
  }
  const { appOrigin } = config
  const to = (path: string, code: SfResultCode) => {
    const sep = path.includes('?') ? '&' : '?'
    return finish(NextResponse.redirect(`${appOrigin}${path}${sep}sf=${code}`))
  }
  const toTop = (code: SfResultCode) => to('/', code)
  let back: string | null = null

  try {
    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) return finish(NextResponse.redirect(`${appOrigin}/login`))

    const params = request.nextUrl.searchParams
    const state = verifySfState(params.get('state') ?? '', config.stateSecret)
    const settings = state ? sfSettingsPath(state.orgId, state.spaceId) : null

    // 二要素認証: 戻り先は設定画面（callback の URL は入れない）
    const mfaBlock = await mfaRedirectResponse(supabase as unknown as SupabaseClient, user, appOrigin, settings ?? '/')
    if (mfaBlock) return finish(mfaBlock)

    if (!state || !settings) return toTop('invalid_state')
    // 別の人が始めた手続き。ほかの人の space の場所は教えない
    if (state.userId !== user.id) return toTop('invalid_state')

    back = `${settings}?section=crm`
    if (params.get('error')) return to(back, 'cancelled')

    const verifier = request.cookies.get(pkceCookieName(state.cc, config.secureCookie))?.value
    if (!verifier || pkceChallengeOf(verifier) !== state.cc) return to(back, 'pkce_mismatch')

    // 開始から戻るまでの間に権限を外されていないか（本人のクライアントで）
    const perm = await checkSfPermission(supabase as unknown as SupabaseClient, state.spaceId)
    if (!perm.ok || perm.orgId !== state.orgId) return to(back, 'forbidden')

    const code = params.get('code')
    if (!code) return to(back, 'exchange_failed')

    const deps = sfDeps(config)
    const exchanged = await exchangeSfCode(
      { loginHost: state.loginHost, code, codeVerifier: verifier, redirectUri: config.redirectUri },
      deps,
    )
    if (!exchanged.ok) return to(back, exchanged.code)

    const admin = createAdminClient({ channel: 'app', actorUserId: user.id }) as SupabaseClient
    const saved = await saveSfConnection(
      supabaseSfConnRepo(admin),
      {
        spaceId: state.spaceId,
        orgId: state.orgId,
        userId: user.id,
        loginHost: state.loginHost,
        refreshToken: exchanged.refreshToken,
        instanceUrl: exchanged.instanceUrl,
        sfOrgId: exchanged.sfOrgId,
        sfUserId: exchanged.sfUserId,
      },
      deps,
    )
    return to(back, saved.ok ? 'connected' : saved.code)
  } catch {
    // 中身（トークン・エラー文）は出さず、結果コードだけを残す
    console.error('crm salesforce callback failed: save_failed')
    return back ? to(back, 'save_failed') : toTop('save_failed')
  }
}
