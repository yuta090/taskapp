import { NextRequest, NextResponse } from 'next/server'

/**
 * 「営業データ用の受け口(/api/mcp/crm)は、どこで許可をもらえばいいか」の案内。
 * /api/mcp/crm の 401 の WWW-Authenticate が、ここを指す。未ログインでも読めなければならない
 * （publicPaths に /.well-known を入れてある）。
 *
 * ⚠ agentpm.crm は、許可を出す側の案内（oauth-authorization-server）の scopes_supported には載せない。
 * 営業データ用かどうかは resource（このURL）が主で、scope は補助。
 */
export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
  const origin = request.nextUrl.origin
  return NextResponse.json(
    {
      resource: `${origin}/api/mcp/crm`,
      authorization_servers: [origin],
      bearer_methods_supported: ['header'],
      scopes_supported: ['agentpm.crm'],
      resource_documentation: `${origin}/docs/manual/internal/mcp-guide`,
    },
    { headers: { 'Cache-Control': 'public, max-age=3600' } },
  )
}
