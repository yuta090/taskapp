/**
 * ブラウザの URL のクエリを React から読むための小さな購読（useSyncExternalStore 用）。
 *
 * Next.js の useSearchParams は、Next.js に伝えずに書いた URL（replaceQuery）を知らない。
 * 逆に Next.js に伝える書き方（状態 null の replaceState）は、処理中の画面の移動を Next.js が取り消す。
 * そこで URL を正本にし、pushState・replaceState（Next.js 自身の書き直しも含む）と popstate を見張って読み直す
 */

const listeners = new Set<() => void>()
let patched = false

/** 自分で URL を書いたあと、その場で読み直させる（押した操作の中で呼ぶ。描画の途中では呼ばない） */
export function notifyUrlSearchChanged() {
  listeners.forEach((l) => l())
}

function notifySoon() {
  // Next.js は useInsertionEffect の中で URL を書き直す。その中で更新を予約できないので、少し遅らせて知らせる
  queueMicrotask(() => listeners.forEach((l) => l()))
}

function patchHistory() {
  if (patched || typeof window === 'undefined') return
  patched = true
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = window.history[method]
    window.history[method] = function (this: History, ...args: Parameters<History['replaceState']>) {
      const result = original.apply(this, args)
      notifySoon()
      return result
    }
  }
  window.addEventListener('popstate', notifySoon)
}

export function subscribeUrlSearch(listener: () => void): () => void {
  patchHistory()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function readUrlParam(key: string): string | null {
  if (typeof window === 'undefined') return null
  return new URLSearchParams(window.location.search).get(key)
}
