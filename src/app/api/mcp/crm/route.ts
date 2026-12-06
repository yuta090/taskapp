import { NextRequest, NextResponse } from 'next/server'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { isCrmRemoteToolAllowedFor } from '@/lib/mcp/remoteTools'
import { resolveApiKey, type ResolvedKey } from '@/lib/mcp/resolveApiKey'
import { logToolUsage, type ToolAuthInfo } from '@/lib/cli-usage/logToolUsage'

/**
 * 営業データ（取引先・商談・リード・責任者）用のリモートMCPの受け口。外の AI が OAuth でつなぐ。
 *
 * /api/mcp（タスク用）とは別の口・別の接続・別の鍵（Fable 裁定 PR10）。
 *   - この口に通るのは、営業データ用に同意した OAuth の鍵だけ（印が真で、出どころが oauth）。
 *     タスク用の OAuth の鍵・画面で発行した鍵は 401
 *   - 出す道具は CRM_REMOTE_TOOLS だけ（読む 3 つ＋1 件ずつ書く 2 つ。消す crm_delete は出さない）。REMOTE_TOOLS とは混ぜない
 *   - 鍵の範囲（同意で選んだ space）・本人の今のチェックは、道具が DB（mcp_authorize → crm_authorize）で確かめる。
 *     ここの 401 は口と鍵の種類の組み合わせを断るだけで、権限の本体ではない
 *
 * ⚠ /api/mcp と同じく runtime は nodejs・ステートレス（セッションを持たない）。
 */
export const runtime = 'nodejs'

const SERVER_INFO = { name: 'agentpm-crm', version: '1.0.0' }

/** 認証を求めるときの返し方。営業データ用の resource_metadata と scope を教え、つなぎ先が営業データ用の許可を求め直せるようにする */
function unauthorized(request: NextRequest, message: string) {
  const resourceMetadata = new URL('/.well-known/oauth-protected-resource/api/mcp/crm', request.nextUrl.origin).toString()
  return NextResponse.json(
    { jsonrpc: '2.0', error: { code: -32001, message } },
    {
      status: 401,
      headers: {
        'WWW-Authenticate': `Bearer realm="agentpm", resource_metadata="${resourceMetadata}", scope="agentpm.crm"`,
      },
    },
  )
}

function logUsage(
  toolName: string,
  status: 'success' | 'error',
  responseMs: number,
  info: ToolAuthInfo | null,
  error?: unknown,
) {
  logToolUsage({ toolName, status, responseMs, info, source: 'mcp', error })
}

interface Core {
  toolListPayload: (isAllowed?: (name: string) => boolean) => unknown[]
  dispatchToolWithContext: (
    ctx: ResolvedKey,
    tool: string,
    params: Record<string, unknown>,
    onAuthenticated?: (info: { keyId: string; orgId: string; userId: string | null; spaceId: string | null }) => void,
  ) => Promise<unknown>
}

/** ツールの実装を 1 回だけ読み込む（理由は /api/mcp の loadCore と同じ。動的 import・読み込みの競合を避ける） */
let corePromise: Promise<Core> | null = null
function loadCore(): Promise<Core> {
  if (!corePromise) {
    corePromise = (async () => {
      const [tools, dispatch] = await Promise.all([
        import('agentpm-core/dist/tools/index.js'),
        import('agentpm-core/dist/dispatch.js'),
      ])
      return { toolListPayload: tools.toolListPayload, dispatchToolWithContext: dispatch.dispatchToolWithContext } as Core
    })()
  }
  return corePromise
}

async function buildServer(ctx: ResolvedKey): Promise<Server> {
  const { toolListPayload, dispatchToolWithContext } = await loadCore()

  // 読む道具は read、書く道具（crm_upsert・crm_convert_lead）は write を持つ接続にだけ出し・実行する。
  // 書けるかどうかの本体は、道具が呼ぶたびに DB（crm_authorize の can_write）で決める
  const canUse = (name: string) => isCrmRemoteToolAllowedFor(name, ctx.allowedActions)

  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } })

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolListPayload(canUse),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    const startedAt = Date.now()

    // 許可リストの外は、実装があっても実行しない（tools/list に出していない道具の名指しも止める）
    if (!canUse(name)) {
      return {
        content: [{ type: 'text', text: `このツールは営業データ用の接続からは使えません: ${name}` }],
        isError: true,
      }
    }

    let authInfo: Parameters<typeof logUsage>[3] = null
    try {
      const result = await dispatchToolWithContext(ctx, name, (args || {}) as Record<string, unknown>, (info) => {
        authInfo = info
      })
      logUsage(name, 'success', Date.now() - startedAt, authInfo)
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logUsage(name, 'error', Date.now() - startedAt, authInfo, error)
      return { content: [{ type: 'text', text: message }], isError: true }
    }
  })

  return server
}

export async function POST(request: NextRequest) {
  const authHeader = request.headers.get('Authorization')
  if (!authHeader?.startsWith('Bearer ')) {
    return unauthorized(request, '接続の鍵がありません')
  }
  const apiKey = authHeader.slice(7).trim()
  if (apiKey.length < 10) {
    return unauthorized(request, '接続の鍵の形式が正しくありません')
  }

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ jsonrpc: '2.0', error: { code: -32700, message: 'JSON として読めません' } }, { status: 400 })
  }

  let ctx: ResolvedKey
  try {
    ctx = await resolveApiKey(apiKey)
  } catch (error) {
    const message = error instanceof Error ? error.message : '接続の鍵を確認できません'
    return unauthorized(request, message)
  }

  // この口に通すのは、営業データ用に同意した OAuth の鍵だけ。印が偽（タスク用の OAuth の鍵）・出どころが違う
  // （画面で発行した鍵）・印の列が読めなかった（古い DB）は、すべて断る（迷ったら閉じる）
  if (ctx.issuedVia !== 'oauth') {
    return unauthorized(
      request,
      'この口は外部チャットの OAuth 接続専用です。API キーでは使えません。外部チャットの接続の画面で、営業データ用の接続を許可してください',
    )
  }
  if (ctx.crmEnabled !== true) {
    return unauthorized(request, 'この接続は営業データ用ではありません。営業データ用の接続（/api/mcp/crm）を、あらためて許可してください')
  }

  const server = await buildServer(ctx)
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })

  await server.connect(transport)
  // ⚠ ここで transport/server を close しないこと（理由は /api/mcp と同じ。応答の本体を読み出す前に畳むと空で返る）
  return await transport.handleRequest(request, { parsedBody: body })
}

/** GET・DELETE は受け付けない（ステートレスで、保持する繋ぎが無い） */
export async function GET() {
  return NextResponse.json(
    { jsonrpc: '2.0', error: { code: -32000, message: 'この受け口は POST だけを受け付けます' } },
    { status: 405, headers: { Allow: 'POST' } },
  )
}

export async function DELETE() {
  return NextResponse.json(
    { jsonrpc: '2.0', error: { code: -32000, message: 'この受け口は POST だけを受け付けます' } },
    { status: 405, headers: { Allow: 'POST' } },
  )
}
