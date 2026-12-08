/**
 * Salesforce 接続の結果コード・画面の文言・ログイン先の選び方（純粋関数）。
 *
 * callback はエラーの中身（SF の error_description など）を URL に載せず、ここの列挙の値だけを
 * `?sf=` に載せて設定画面へ戻す。画面は列挙に無い値を無視する。
 * 画面（ブラウザ）からも読むので、サーバー専用のものを import しない。
 */
import { parseLoginHost } from './loginHost'

export const SF_RESULT_CODES = [
  'connected',
  'cancelled',
  'invalid_state',
  'forbidden',
  'pkce_mismatch',
  'exchange_failed',
  'invalid_response',
  'org_mismatch',
  'duplicate_org',
  'changed',
  'save_failed',
  'failed',
  'not_configured',
] as const

export type SfResultCode = (typeof SF_RESULT_CODES)[number]

const CODE_SET: ReadonlySet<string> = new Set(SF_RESULT_CODES)

export function parseSfResult(value: string | null | undefined): SfResultCode | null {
  return typeof value === 'string' && CODE_SET.has(value) ? (value as SfResultCode) : null
}

export type SfResultTone = 'success' | 'info' | 'error'

const MESSAGES: Record<SfResultCode, { tone: SfResultTone; text: string }> = {
  connected: { tone: 'success', text: 'Salesforce につなぎました。' },
  cancelled: { tone: 'info', text: 'Salesforce の画面で承認されなかったため、つないでいません。' },
  invalid_state: {
    tone: 'error',
    text: '接続の手続きの期限が切れたか、別の人が始めた手続きでした。もう一度「Salesforce につなぐ」を押してください。',
  },
  forbidden: {
    tone: 'error',
    text: '接続する権限がありません。チェックを付けられる役割と、自分の「編集」のチェックの両方が要ります。',
  },
  pkce_mismatch: {
    tone: 'error',
    text: '接続を始めたブラウザと違うブラウザで戻ってきたため、つないでいません。同じブラウザでやり直してください。',
  },
  exchange_failed: {
    tone: 'error',
    text: 'Salesforce からトークンを受け取れませんでした。時間をおいてやり直してください。',
  },
  invalid_response: {
    tone: 'error',
    text: 'Salesforce の応答が想定と違ったため、つないでいません。ログイン先が正しいか確かめてください。',
  },
  org_mismatch: {
    tone: 'error',
    text: '前につないでいた Salesforce の組織と違います。別の組織につなぐときは、先に切断してください。',
  },
  duplicate_org: {
    tone: 'error',
    text: 'この Salesforce の組織は、ほかのプロジェクトにつながっています。1 つの組織は 1 つのプロジェクトにだけつなげます。',
  },
  changed: { tone: 'error', text: 'ほかの操作と重なりました。もう一度つないでください。' },
  save_failed: { tone: 'error', text: '接続を保存できませんでした。もう一度やり直してください。' },
  failed: { tone: 'error', text: '接続の確認ができませんでした。時間をおいてやり直してください。' },
  not_configured: {
    tone: 'error',
    text: 'Salesforce 接続の準備がまだ済んでいません。運営にお問い合わせください。',
  },
}

export function sfResultMessage(code: SfResultCode): { tone: SfResultTone; text: string } {
  return MESSAGES[code]
}

export type SfLoginPresetId = 'production' | 'sandbox' | 'my_domain'

export const SF_LOGIN_PRESETS: readonly { id: SfLoginPresetId; label: string; host: string | null }[] = [
  { id: 'production', label: '本番（login.salesforce.com）', host: 'login.salesforce.com' },
  { id: 'sandbox', label: 'Sandbox（test.salesforce.com）', host: 'test.salesforce.com' },
  { id: 'my_domain', label: '私のドメイン（〜.my.salesforce.com）', host: null },
]

/**
 * 選んだログイン先と入力から、送るホスト名を決める。外れたら null。
 * 私のドメインは `https://` と末尾の `/` だけ取り除き、残りは loginHost.ts の検査に任せる。
 */
export function resolveLoginHostInput(preset: SfLoginPresetId, input: string): string | null {
  const fixed = SF_LOGIN_PRESETS.find((p) => p.id === preset)?.host
  if (fixed) return fixed
  if (preset !== 'my_domain') return null
  const trimmed = input.trim().replace(/^https:\/\//i, '').replace(/\/$/, '')
  return parseLoginHost(trimmed)
}
