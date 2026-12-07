'use client'

import { useMemo, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { isCrmEnabledForOrg } from '@/lib/crm/access'
import { fetchMyOpenCrmTodos, type MyCrmTodo } from '@/lib/crm/myTodos'
import { useCrmAccessMine } from '@/lib/hooks/useCrmAccess'
import { useWaitWithLimit } from '@/lib/hooks/useWaitWithLimit'
import { PAGE_LOADED_AT } from '@/lib/org/ActiveOrgProvider'
import { DEFAULT_STALE_TIME_MS } from '@/lib/query/constants'

const EMPTY_TODOS: MyCrmTodo[] = []
const EMPTY_IDS: string[] = []

/** 初回に欄の読み込みを待つ時間の上限。過ぎたら一覧を先に出す（欄はあとから入る） */
const MAX_WAIT_MS = 3000

/**
 * マイタスクの「営業の ToDo」の欄に出す、自分が担当の未完了の ToDo（組織内のチェックのある space の分）。
 *
 * - 許可リストに無い組織・チェックが 1 つも無い人は通信しない
 * - 永続キャッシュで先に描き、開くたびに裏で取り直す（営業の画面で完了にした ToDo を残さないため。
 *   件数は自分の担当の未完了だけなので軽い）
 */
export function useMyCrmTodos(orgId: string | null, userId: string | null) {
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const enabledForOrg = isCrmEnabledForOrg(orgId)
  const { rows: mine, isPending: accessPending, isPaused: accessPaused } = useCrmAccessMine(orgId, { enabled: enabledForOrg, refreshOnOpen: true })
  const spaceIds = useMemo(() => (mine.length === 0 ? EMPTY_IDS : mine.map((r) => r.space_id).sort()), [mine])

  const enabled = enabledForOrg && !!orgId && !!userId && spaceIds.length > 0
  const { data, isPending: todosPending, fetchStatus: todosFetchStatus } = useQuery<MyCrmTodo[]>({
    queryKey: crmQueryKeys.myOpenTodos(orgId ?? '', userId ?? '', spaceIds),
    queryFn: ({ signal }) => fetchMyOpenCrmTodos(supabase, { orgId: orgId!, userId: userId!, spaceIds, signal }),
    enabled,
    // マイタスクの一覧（myTasks）と同じ取り直し方。開くたびに裏で取り直し、読み込み直後は IndexedDB から戻した古い行を信じない
    refetchOnMount: 'always',
    // 別のタブで完了・担当替えしても、そのタブの無効化はこちらに届かない。戻ってきたら必ず取り直す（自分の担当・未完了だけなので軽い）
    refetchOnWindowFocus: 'always',
    staleTime: (query) => (query.state.dataUpdatedAt < PAGE_LOADED_AT ? 0 : DEFAULT_STALE_TIME_MS),
  })

  const rawPending =
    enabledForOrg &&
    !!orgId &&
    !!userId &&
    ((accessPending && !accessPaused) || (spaceIds.length > 0 && todosPending && todosFetchStatus !== 'paused'))
  const pending = useWaitWithLimit(rawPending, MAX_WAIT_MS)

  return {
    todos: enabled ? (data ?? EMPTY_TODOS) : EMPTY_TODOS,
    /** 自分のチェックのある space（チェックを外した直後に残ったキャッシュの行を落とすのに使う） */
    spaceIds: enabled ? spaceIds : EMPTY_IDS,
    /**
     * 初回（キャッシュが無いとき）に、欄が出るかどうかがまだ分からない。マイタスクはこの間だけ一覧も待たせる
     * （タスクを先に描くと、あとから欄が上に入って一覧が下へずれ、押そうとした行がずれるため）。
     * 許可リストに無い組織・ユーザー未確定のときは false（待たせない）。読み込みに失敗したら false（欄を出さずに一覧を出す）。
     * オフラインなどで取得が止まっている（paused）間と、MAX_WAIT_MS を過ぎたあとも false（キャッシュのあるタスクまで読み込み表示にしない）
     */
    pending,
  }
}
