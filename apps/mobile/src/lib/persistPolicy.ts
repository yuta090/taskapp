/**
 * 端末に取り置く（AsyncStorage に書く）問い合わせの条件。画面にも通信にも依らない。
 *
 * 取り置きは 1 つの文字列として丸ごと書き出す。Wiki の本文は 1 ページで数十 KB になりうるので、
 * 開いたページが増えるほど起動のたびに読み書きする量が膨らむ。本文つきのページ（'wikiPage'）は
 * メモリにだけ置き、端末には書かない。題名だけの軽い問い合わせ（'wikiTitle'）は書いてよい。
 * 議事録の本文つき（'meetingMinutes'）も同じ理由でメモリだけ。本文を持たない会議の一覧（'meetings'）と Wiki の一覧（'wikiPages'・複数形）は書いてよい。
 * 押したらすぐ出す方針のため、押す前の先読み（usePrefetchWikiPage・usePrefetchMeetingMinutes）はメモリ上で効く。
 */
import { defaultShouldDehydrateQuery, type Query } from '@tanstack/react-query'
import type { PersistedClient } from '@tanstack/react-query-persist-client'

/** 端末に書かない問い合わせの先頭のキー */
const MEMORY_ONLY_KEYS = new Set(['wikiPage', 'meetingMinutes'])

export function shouldPersistQuery(query: Query): boolean {
  if (MEMORY_ONLY_KEYS.has(String(query.queryKey[0]))) return false
  return defaultShouldDehydrateQuery(query)
}

/**
 * 端末から戻した問い合わせすべてに「古い」印を付ける。表示は戻したデータで先に出し、
 * 画面が使ったときに 1 回だけ読み直す。
 *
 * 端末への書き込みは 1 秒ほど間引くので、書いた直後にアプリを閉じると、書く前の一覧が残っている
 * ことがある。戻すときは保存時刻もそのまま戻るため、印を付けないと staleTime の間読み直さず、
 * 消したタスクが出たまま・作ったタスクが無いままになる（Web の QueryProvider と同じ直し方）。
 */
export function markRestoredQueriesStale(
  persisted: PersistedClient | undefined
): PersistedClient | undefined {
  if (!persisted) return persisted
  return {
    ...persisted,
    clientState: {
      ...persisted.clientState,
      queries: persisted.clientState.queries.map((q) => ({
        ...q,
        state: { ...q.state, isInvalidated: true },
      })),
    },
  }
}
