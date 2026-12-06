'use client'

import { useCallback, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmCustomFieldListKeys } from '@/lib/crm/queryKeys'
import { applyCustomFieldChange, customFieldErrorMessage, type CustomFieldSobject } from '@/lib/crm/customFields'
import { localTimestamp } from '@/lib/crm/time'

export type CustomFieldSaveValue = string | number | boolean | null

export type CustomFieldSaveResult = { ok: true } | { ok: false; message: string }

export interface UseCrmCustomFieldValueOptions {
  spaceId: string
}

interface RowWithCustomFields {
  id: string
  custom_fields?: unknown
  updated_at?: string
}

/** custom_fields の持ち主の行（一覧のキャッシュの 1 行）から、1 つのキーの今の値を引く */
function currentValueOf(row: RowWithCustomFields | undefined, key: string): unknown {
  const fields = row?.custom_fields
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return undefined
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

/**
 * カスタム項目の値を 1 つ保存する（Inspector の「その他の項目」用）。
 * - 本人の権限で crm_merge_custom_fields を呼ぶ（RLS・型の検査は DB がする）。1 回に 1 キー
 * - 通信の前に、手元の一覧の行へ反映する。失敗したら、そのキーだけ元の値へ戻して理由を返す
 *   （通信中に直した別の項目は消さない）。行が無い・書けない（取引開始済みのリード）ときの null も失敗として扱う
 * - 書き終えたら一覧に「古い」印だけ付け、取り直しはしない
 */
export function useCrmCustomFieldValue({ spaceId }: UseCrmCustomFieldValueOptions) {
  const queryClient = useQueryClient()

  const supabaseRef = useRef<ReturnType<typeof createClient> | null>(null)
  if (supabaseRef.current == null) supabaseRef.current = createClient()
  const supabase = supabaseRef.current as unknown as SupabaseClient

  return useCallback(
    async (
      sobject: CustomFieldSobject,
      id: string,
      apiName: string,
      value: CustomFieldSaveValue
    ): Promise<CustomFieldSaveResult> => {
      const keys = crmCustomFieldListKeys(spaceId, sobject)

      // 書く前に、通信中の一覧の取得を止める（遅れて届いた古い一覧で、書いた結果を上書きさせない）
      await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })))

      let previous: unknown = undefined
      for (const queryKey of keys) {
        const row = queryClient.getQueryData<RowWithCustomFields[]>(queryKey)?.find((r) => r.id === id)
        if (row) {
          previous = currentValueOf(row, apiName)
          break
        }
      }

      const patchRows = (next: CustomFieldSaveValue | undefined, touched?: string) => {
        for (const queryKey of keys) {
          queryClient.setQueryData<RowWithCustomFields[]>(queryKey, (old) =>
            old?.map((r) =>
              r.id === id
                ? {
                    ...r,
                    custom_fields: applyCustomFieldChange(r.custom_fields, apiName, next),
                    ...(touched ? { updated_at: touched } : {}),
                  }
                : r
            )
          )
        }
      }

      patchRows(value, localTimestamp())

      const fail = (message: string): CustomFieldSaveResult => {
        patchRows(previous as CustomFieldSaveValue | undefined)
        return { ok: false, message }
      }

      try {
        const { data, error } = await supabase.rpc('crm_merge_custom_fields', {
          p_space: spaceId,
          p_object: sobject,
          p_id: id,
          p_set: value === null ? {} : { [apiName]: value },
          p_remove: value === null ? [apiName] : [],
        })
        if (error) return fail(customFieldErrorMessage(error, '保存できませんでした'))
        if (data === null || data === undefined) return fail('保存できませんでした（この行は変更できません）')

        const saved = data as RowWithCustomFields
        if (saved.updated_at) {
          for (const queryKey of keys) {
            queryClient.setQueryData<RowWithCustomFields[]>(queryKey, (old) =>
              old?.map((r) => (r.id === id ? { ...r, updated_at: saved.updated_at } : r))
            )
          }
        }
        for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey, refetchType: 'none' })
        return { ok: true }
      } catch (err) {
        return fail(customFieldErrorMessage(err, '保存できませんでした'))
      }
    },
    [queryClient, spaceId, supabase]
  )
}
