/**
 * URL のクエリを書き換える（履歴は積まない。画面内の戻るは history.back() に頼らない）。
 *
 * Next.js の履歴の状態を引き継ぐので、Next.js には伝わらない（useSearchParams は変わらない）。
 * 絞り込み・開いている行はこちらを使う。作成の応答のように遅れて書くものがあり、Next.js に伝えると
 * そのとき処理中の画面の移動（別タブへの遷移など）を Next.js が取り消すため
 */
export function replaceQuery(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  window.history.replaceState(window.history.state, '', withQuery(key, value))
}

/**
 * URL のクエリを書き換え、Next.js の useSearchParams にも伝える（履歴は積まない）。
 * 外から URL が変わったとき（タブの押し直しなど）に表示を戻す値（並べ替え）だけに使う。押したその場でしか書かない。
 * 今の URL 全体（replaceQuery で足した値も含む）を Next.js に渡す
 */
export function replaceQuerySynced(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  window.history.replaceState(null, '', withQuery(key, value))
}

function withQuery(key: string, value: string | null): string {
  const url = new URL(window.location.href)
  if (value == null || value === '') url.searchParams.delete(key)
  else url.searchParams.set(key, value)
  return `${url.pathname}${url.search}${url.hash}`
}
