/**
 * データの取り置き（react-query）。前回読んだ一覧を端末に保存し、次に開いたときは
 * まずそれを出してから裏で新しくする（起動直後に空の画面・くるくるを出さない）。
 *
 * 端末に取り置く先（AsyncStorage）は暗号化されないので、トークンなど秘密はキーにも値にも入れない。
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createAsyncStoragePersister } from '@tanstack/query-async-storage-persister'
import { focusManager, QueryClient } from '@tanstack/react-query'
import { AppState } from 'react-native'
import { markRestoredQueriesStale, shouldPersistQuery } from '~/lib/persistPolicy'

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 1000 * 60 * 60 * 24,
      retry: 1,
    },
  },
})

// React Native には「画面に戻った」をブラウザのように知らせる仕組みが無いので、アプリが前面に
// 戻ったことを react-query に伝える（戻ったら古くなった一覧・未読数を読み直す）
focusManager.setEventListener((handleFocus) => {
  const subscription = AppState.addEventListener('change', (state) => handleFocus(state === 'active'))
  return () => subscription.remove()
})

const storagePersister = createAsyncStoragePersister({
  storage: AsyncStorage,
  key: 'agentpm-query-cache',
})

/** 戻した一覧は先に出しつつ、必ず 1 回読み直す（理由は markRestoredQueriesStale） */
export const persister = {
  ...storagePersister,
  restoreClient: async () => markRestoredQueriesStale(await storagePersister.restoreClient()),
}

/** 端末に書くものの条件（本文つきの Wiki ページは書かない。理由は persistPolicy.ts） */
export const dehydrateOptions = { shouldDehydrateQuery: shouldPersistQuery }

/** ログアウトしたら、前の人のデータを端末から消す */
export async function clearCachedData(): Promise<void> {
  queryClient.clear()
  await persister.removeClient()
}
