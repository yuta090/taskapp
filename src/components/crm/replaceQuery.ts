/** URL のクエリを書き換える（履歴は積まない。画面内の戻るは history.back() に頼らない） */
export function replaceQuery(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (value == null || value === '') url.searchParams.delete(key)
  else url.searchParams.set(key, value)
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
}

/**
 * URL のクエリを書き換え、Next.js の useSearchParams にも伝える（履歴は積まない）。
 * replaceQuery は Next.js の内部の履歴の状態を引き継ぐので useSearchParams が変わらない。
 * 表示の正本を URL に置く値（並べ替えなど）はこちらを使う
 */
export function replaceQuerySynced(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (value == null || value === '') url.searchParams.delete(key)
  else url.searchParams.set(key, value)
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}
