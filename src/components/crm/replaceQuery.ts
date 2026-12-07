/**
 * URL のクエリを書き換える（履歴は積まない。画面内の戻るは history.back() に頼らない）。
 *
 * Next.js の履歴の状態を引き継ぐので、Next.js には伝わらない（useSearchParams は変わらない）。
 * CRM の一覧の URL はすべてこれで書く。Next.js に伝える書き方（状態 null）は、処理中の画面の移動
 * （別タブへの遷移など）を Next.js が取り消すので使わない。URL を読み直したい値は urlSearchStore で読む
 */
export function replaceQuery(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  window.history.replaceState(window.history.state, '', withQuery(key, value))
}

function withQuery(key: string, value: string | null): string {
  const url = new URL(window.location.href)
  if (value == null || value === '') url.searchParams.delete(key)
  else url.searchParams.set(key, value)
  return `${url.pathname}${url.search}${url.hash}`
}
