'use client'

import { useCallback, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmImportInvalidateKeys, crmQueryKeys } from '@/lib/crm/queryKeys'
import { describeImportFailure, parseImportResult, type ImportResult } from '@/lib/crm/sf/importResult'
import type { ImportMatch, SfObjectName } from '@/lib/crm/sf/schema'

export interface RunImportInput {
  sobject: SfObjectName
  /** fromSf.ts で作った行（1 回 2,000 行まで） */
  rows: readonly Record<string, unknown>[]
  /** 照合の方法。null は id / sf_id だけで照合する */
  match: ImportMatch | null
  /** false は予行（件数と失敗を数えて、全部巻き戻す） */
  commit: boolean
}

/**
 * CSV の取り込み（rpc_crm_import）の呼び出し。予行も確定も同じ RPC で、p_commit だけが違う。
 * 確定して取り込めたら、その種類の一覧を古くする（見ている一覧は取り直される）。
 * 失敗の行が 1 つでもあれば DB は何も書かず committed=false で返すので、一覧は古くしない。
 * 確定が通信エラー・RPC の例外で終わったときは、保存されたか分からないので、成功時と同じく古くする（予行は古くしない）。
 */
export function useCrmImport(spaceId: string) {
  const queryClient = useQueryClient()
  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  const run = useCallback(
    async ({ sobject, rows, match, commit }: RunImportInput): Promise<ImportResult> => {
      const invalidateList = () => {
        for (const queryKey of crmImportInvalidateKeys(spaceId, sobject)) {
          // マイタスクの欄は、通信中の取得を止めてから古くする（確定の前に始まった取得が遅れて届くと「古い」印が消えるため。
          // 一覧の画面は取り込みの画面とは別なので、ここで止めても困らない）
          if (queryKey === crmQueryKeys.myOpenTodosAll) {
            void queryClient.cancelQueries({ queryKey }).then(() => queryClient.invalidateQueries({ queryKey }))
          } else {
            void queryClient.invalidateQueries({ queryKey })
          }
        }
      }
      let response
      try {
        response = await supabase.rpc('rpc_crm_import', {
          p_space: spaceId,
          p_sobject: sobject,
          p_rows: rows,
          p_match: match,
          p_commit: commit,
        })
      } catch (err) {
        // 確定の通信が途中で切れたら、保存されたか分からない。案内どおり一覧を開いたとき、保存済みの行が見えるようにする
        if (commit) invalidateList()
        throw err
      }
      const { data, error } = response
      if (error) {
        if (commit) invalidateList()
        throw new Error(describeImportFailure(error))
      }
      const result = parseImportResult(data)
      if (result.committed) invalidateList()
      return result
    },
    [queryClient, spaceId, supabase]
  )

  return { run }
}
