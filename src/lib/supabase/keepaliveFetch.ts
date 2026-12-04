/**
 * 画面の書き込み（作成・更新・削除）を、送った直後の再読み込みやタブを閉じる操作で失わないための fetch。
 *
 * 画面は楽観的に先に行を出すので、利用者は保存できたと思って再読み込みする。ふつうの fetch は
 * ページを離れた時点で取り消され、DB に届かないまま行が消える。keepalive を付けた fetch は
 * ページを離れても送り切る。
 *
 * keepalive には、ページ全体で送信中の本文の合計が 64KiB までという上限があり、超えると
 * ブラウザは送信自体を断る（TypeError）。断られた書き込みを送り直すと二重になりうるので、
 * 自分で合計を数え、枠に収まる分だけ付ける。収まらない分はふつうの fetch で送る（今までどおり）。
 *
 * 付けるのは REST（/rest/v1/）への GET 以外で、本文が文字列のものだけ。認証やストレージ
 * （ファイルの本文）には付けない。
 */

/** 送信中の本文の合計の上限（ブラウザの 64KiB より少し小さくして、ほかの keepalive の分を残す） */
export const KEEPALIVE_BUDGET_BYTES = 60_000

const encoder = new TextEncoder()

function keepaliveBytes(input: RequestInfo | URL, init: RequestInit | undefined): number | null {
  if (input instanceof Request) return null
  const method = (init?.method ?? 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return null
  const url = input instanceof URL ? input.href : input
  if (!url.includes('/rest/v1/')) return null
  const body = init?.body
  if (body == null) return 0
  if (typeof body !== 'string') return null
  return encoder.encode(body).length
}

export function createKeepaliveFetch(baseFetch: typeof fetch = fetch): typeof fetch {
  let inFlightBytes = 0

  return async (input, init) => {
    const bytes = keepaliveBytes(input, init)
    if (bytes === null || inFlightBytes + bytes > KEEPALIVE_BUDGET_BYTES) {
      return baseFetch(input, init)
    }
    inFlightBytes += bytes
    try {
      return await baseFetch(input, { ...init, keepalive: true })
    } finally {
      inFlightBytes -= bytes
    }
  }
}
