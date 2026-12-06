import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { matchesRegisteredRedirectUri } from '@/lib/mcp/oauth/validation'
import { createAuthorizationCode, getClient } from '@/lib/mcp/oauth/store'
import {
  actionsForLevel,
  canConnectOrg,
  isConsentLevel,
  isUuid,
  MAX_CRM_CONSENT_SPACES,
  requestOrigin,
  resolveResourceKind,
  verifyCrmSpaces,
} from '@/lib/mcp/oauth/consent'
import { isMcpConnectionLimitReached, orgMcpConnectionCapacity } from '@/lib/billing/mcpConnectionCapacity'

/**
 * 同意画面の「許可する」を受ける口。
 *
 * ⚠ ここが本物の権限を出す瞬間。次を必ず守る:
 *   - ログイン済み本人であること（cookie の session を見る）
 *   - その組織の社内メンバーであること（相手先・協力会社は不可）
 *   - 戻り先が登録どおり完全一致であること
 *   - 接続の口（タスク / 営業データ）は hidden を信じず、resource・scope から同じ関数で出し直すこと
 *   - 営業データなら、選ばれた space を 1 件ずつ本人の権限・組織の一致で確かめ直し、1 件でも外れたら全体を断ること
 *   - 断るときは、戻り先へ飛ばさずこちらで止める（なりすましの戻り先へ何も渡さない）
 */
export const runtime = 'nodejs'

export async function POST(request: NextRequest) {
  const form = await request.formData().catch(() => null)
  if (!form) return NextResponse.json({ error: '本文を読めません' }, { status: 400 })

  const clientId = String(form.get('client_id') || '')
  const redirectUri = String(form.get('redirect_uri') || '')
  const state = String(form.get('state') || '')
  const codeChallenge = String(form.get('code_challenge') || '')
  const orgId = String(form.get('org_id') || '')
  const level = String(form.get('level') || 'read')
  const decision = String(form.get('decision') || '')
  const resource = String(form.get('resource') || '')
  const scope = String(form.get('scope') || '')
  const spaceIds = [...new Set(form.getAll('space_ids').map((v) => String(v).trim()).filter(Boolean))]

  const client = await getClient(clientId)
  if (!client) {
    return NextResponse.json({ error: '登録されていないつなぎ先です' }, { status: 400 })
  }
  // 戻り先が登録どおりでなければ、絶対にそこへ飛ばさない
  if (!matchesRegisteredRedirectUri(client.redirectUris, redirectUri)) {
    return NextResponse.json({ error: '戻り先が登録と一致しません' }, { status: 400 })
  }

  const target = new URL(redirectUri)
  if (state) target.searchParams.set('state', state)

  // 断った場合。戻り先は登録どおりだと確かめた後なので、ここへは返してよい
  if (decision !== 'approve') {
    target.searchParams.set('error', 'access_denied')
    target.searchParams.set('error_description', '接続を許可しませんでした')
    return NextResponse.redirect(target, 303)
  }

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'ログインが必要です' }, { status: 401 })
  }

  if (!isConsentLevel(level)) {
    return NextResponse.json({ error: '許可する範囲の指定が不正です' }, { status: 400 })
  }
  if (!codeChallenge) {
    return NextResponse.json({ error: 'PKCE の指定がありません' }, { status: 400 })
  }

  // 接続の口は、いま来ているリクエストのオリジンで出し直す（画面が出した種別は信じない）
  const resolved = resolveResourceKind({
    resource,
    scope,
    origin: requestOrigin(request.headers, request.nextUrl.origin),
  })
  if (!resolved.ok) {
    return NextResponse.json({ error: '接続先（resource）の指定が正しくありません' }, { status: 400 })
  }
  const resourceKind = resolved.kind
  if (!(await canConnectOrg(supabase, user.id, orgId))) {
    return NextResponse.json(
      { error: 'この組織では外部チャットにつなげません（社内メンバーのみ）' },
      { status: 403 },
    )
  }

  // 営業データ: 「見るだけ」か「見る＋書く」。space は 1 件以上で、1 件ずつ本人の今の権限と組織の一致を確かめる。
  // 「見る＋書く」は、選んだ space すべてで本人が今書ける（app_can_write_crm）ことを求める。実際に書けるかは呼ぶたびに DB が決める
  if (resourceKind === 'crm') {
    if (spaceIds.length === 0) {
      return NextResponse.json({ error: '営業データを見せるプロジェクトを 1 つ以上選んでください' }, { status: 400 })
    }
    if (spaceIds.length > MAX_CRM_CONSENT_SPACES || !spaceIds.every(isUuid)) {
      return NextResponse.json({ error: '選んだプロジェクトの指定が正しくありません' }, { status: 400 })
    }
    if (!(await verifyCrmSpaces(supabase, orgId, spaceIds, level))) {
      return NextResponse.json(
        {
          error: level === 'write'
            ? '選んだプロジェクトの営業データを書く権限がありません（1 つでも外れると接続できません。見るだけなら許可できます）'
            : '選んだプロジェクトの営業データを見る権限がありません（1 つでも外れると接続できません）',
        },
        { status: 403 },
      )
    }
  }

  // プランの枠はここ1箇所でだけ見る（新しい接続の拒否のみ）。以降のツール呼び出しや
  // 合鍵の付け替えでは見ない＝いったんつないだ接続は、プランが下がっても切らない
  const capacity = await orgMcpConnectionCapacity(orgId, user.id)
  if (isMcpConnectionLimitReached(capacity)) {
    return NextResponse.json(
      {
        error: `この組織でつなげる外部チャットは ${capacity.maxMcpConnections} 件までです。`
          + '使っていない接続を「設定 → 外部チャットとの接続」で解除するか、プランを上げてください',
      },
      { status: 403 },
    )
  }

  try {
    const code = await createAuthorizationCode({
      clientId,
      userId: user.id,
      orgId,
      redirectUri,
      codeChallenge,
      allowedActions: actionsForLevel(level),
      resourceKind,
      allowedSpaceIds: resourceKind === 'crm' ? spaceIds : null,
    })
    target.searchParams.set('code', code)
    return NextResponse.redirect(target, 303)
  } catch (error) {
    console.error('POST /api/oauth/consent error:', error)
    return NextResponse.json({ error: '接続を許可できませんでした' }, { status: 500 })
  }
}
