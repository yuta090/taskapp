import { hashSecret, looksLikeOAuthToken } from '@/lib/mcp/oauth/secrets'
// 型のみの import（実行時のコードは生成されない）。agentpm-core の実装本体は
// resolveApiKey() 内の動的 import で読む（ビルド時の環境変数チェックを避けるため）
import type { Channel } from 'agentpm-core/dist/auth/authorize.js'

/**
 * /api/mcp に来た Bearer が誰のものかを1本に解決する。
 *
 * 受け取る合鍵は2種類:
 *   1. OAuth の合鍵 — ChatGPT などが同意フローで受け取ったもの。1時間で切れる
 *   2. APIキー — 画面で発行したもの。Claude Code・Cursor など貼り付けられるツール向け
 *
 * ⚠ OAuth の合鍵が通るのは、この受け口（/api/mcp）だけ。CLI 用の /api/tools は生のAPIキー
 * しか見ないため、この口で出した合鍵で CLI の全67ツールを触ることはできない。
 *
 * ⚠ agentpm-core への入口をこの1ファイルに閉じておく。route から直接 dist を掘ると、
 * テストでそこをモックしたときにツール群まで巻き添えになる。
 */
export interface ResolvedKey {
  keyId: string
  userId: string | null
  orgId: string
  scope: 'space' | 'org' | 'user'
  spaceId?: string | null
  allowedSpaceIds: string[] | null
  allowedActions: string[]
  /** change_log トリガー向け送信元区分。この受け口を通った認証は常に 'mcp' */
  channel: Channel
  /**
   * 「営業データを扱う」の印と鍵の出どころ。OAuth の合鍵から解決したときだけ入る
   * （画面で発行した鍵・列を足す前の DB では undefined）。口と鍵の種類の組み合わせを断るために読む
   */
  crmEnabled?: boolean
  issuedVia?: string
}

export async function resolveApiKey(bearer: string): Promise<ResolvedKey> {
  // 動的 import。ビルド時に環境変数の確認が走るのを避ける（/api/tools と同じ理由）
  const { resolveAuthContext, resolveAuthContextFromOAuthToken } = await import('agentpm-core/dist/config.js')

  // 目印で先に振り分ける。DBを2回引かずに済む
  // （目印は権限ではない。本体は下の控えの照合・鍵の照合）
  // channel は常に 'mcp'（この受け口＝/api/mcp を通った認証であることを change_log に残す）
  if (looksLikeOAuthToken(bearer)) {
    return (await resolveAuthContextFromOAuthToken(hashSecret(bearer), 'mcp')) as ResolvedKey
  }

  return (await resolveAuthContext(bearer, 'mcp')) as ResolvedKey
}
