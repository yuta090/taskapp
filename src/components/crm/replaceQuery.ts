/**
 * CRM の一覧の URL のクエリ（並べ方・絞り込み・開いている行）を書き換える（履歴は積まない。
 * 画面内の戻るは history.back() に頼らない）。
 *
 * 履歴の状態は null で書き、Next.js に新しい URL を取り込ませる。Next.js の状態を引き継ぐ書き方と混ぜると、
 * Next.js が覚えている URL が古いまま残り、次に描き直したときに後から足した値（開いている行など）が URL から消える
 */
export function replaceQuery(key: string, value: string | null) {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (value == null || value === '') url.searchParams.delete(key)
  else url.searchParams.set(key, value)
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
}
