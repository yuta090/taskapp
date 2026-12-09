'use client'

import { useCallback, useMemo } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { DEFAULT_STALE_TIME_MS } from '@/lib/query/constants'

/**
 * プロジェクト設定「営業」の Salesforce 接続の状態と、接続・切断の呼び出し。
 *
 * crm_sf_connections は authenticated に列ごとの select しか grant していない。
 * select('*') やトークンの列を読むと 42501 になるので、ここに並べた列だけを読む。
 * 接続・切断は API ルート（Cookie 認証・Origin の確認・二要素認証・権限 2 つ）を通す。
 */
export interface SfConnectionView {
  sf_org_id: string
  instance_url: string
  login_host: string
  status: 'active' | 'needs_reauth'
  last_error_code: string | null
  connected_at: string
}

const COLUMNS = 'sf_org_id, instance_url, login_host, status, last_error_code, connected_at'

export interface UseSfConnectionOptions {
  spaceId: string
  /** false の間は取りに行かない。既定 true */
  enabled?: boolean
}

export interface UseSfConnectionResult {
  connection: SfConnectionView | null
  /** 一度も取れていない（キャッシュも無い）間だけ true */
  isPending: boolean
  isError: boolean
  refetch: () => void
  /** 接続を始め、Salesforce の認可画面の URL を返す（画面はそこへ移る）。失敗は例外 */
  startConnect: (loginHost: string) => Promise<string>
  /** 切断する。revoked=false なら SF 側の取り消しを利用者に頼む。失敗は例外 */
  disconnect: () => Promise<{ revoked: boolean }>
}

async function postJson(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
  })
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, data }
}

function errorCodeOf(data: Record<string, unknown>): string {
  return typeof data.error === 'string' ? data.error : 'unknown'
}

export function useSfConnection({ spaceId, enabled = true }: UseSfConnectionOptions): UseSfConnectionResult {
  const supabase = useMemo(() => createClient() as unknown as SupabaseClient, [])
  const queryClient = useQueryClient()
  const key = crmQueryKeys.sfConnection(spaceId)

  const query = useQuery({
    queryKey: key,
    enabled,
    staleTime: DEFAULT_STALE_TIME_MS,
    queryFn: async (): Promise<SfConnectionView | null> => {
      const { data, error } = await supabase
        .from('crm_sf_connections')
        .select(COLUMNS)
        .eq('space_id', spaceId)
        .maybeSingle()
      if (error) throw error
      return (data as SfConnectionView | null) ?? null
    },
  })

  const startConnect = useCallback(
    async (loginHost: string): Promise<string> => {
      const { status, data } = await postJson('/api/crm/salesforce/connect', { spaceId, loginHost })
      if (status !== 200) throw new Error(errorCodeOf(data))
      const url = typeof data.url === 'string' ? data.url : ''
      // 返ってきた URL へ画面を移すので、https 以外は使わない
      if (!url.startsWith('https://')) throw new Error('invalid_response')
      return url
    },
    [spaceId],
  )

  const disconnect = useCallback(async (): Promise<{ revoked: boolean }> => {
    const { status, data } = await postJson('/api/crm/salesforce/disconnect', { spaceId })
    const queryKey = crmQueryKeys.sfConnection(spaceId)
    if (status === 200) {
      queryClient.setQueryData(queryKey, null)
      return { revoked: data.revoked === true }
    }
    if (status === 404 && data.error === 'not_connected') {
      // もう切断されていた。SF 側を取り消したかは分からないので、手で取り消す案内を出す側に倒す
      queryClient.setQueryData(queryKey, null)
      return { revoked: false }
    }
    // 409 は直前につなぎ直された。いまの状態を読み直して見せる
    if (status === 409) void queryClient.invalidateQueries({ queryKey })
    throw new Error(errorCodeOf(data))
  }, [spaceId, queryClient])

  return {
    connection: query.data ?? null,
    isPending: query.isPending && enabled,
    isError: query.isError,
    refetch: () => void query.refetch(),
    startConnect,
    disconnect,
  }
}
