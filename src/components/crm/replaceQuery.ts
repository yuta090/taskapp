/** URL のクエリを書き換える（履歴は積まない。画面内の戻るは history.back() に頼らない） */
export function replaceQuery(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (value == null || value === '') url.searchParams.delete(key)
  else url.searchParams.set(key, value)
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
}
