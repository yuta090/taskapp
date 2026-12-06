'use client'

import { useCallback, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from '@/lib/supabase/client'
import { crmCustomFieldListKeys } from '@/lib/crm/queryKeys'
import { applyCustomFieldChange, customFieldErrorMessage, type CustomFieldSobject } from '@/lib/crm/customFields'
import { localTimestamp } from '@/lib/crm/time'

export type CustomFieldSaveValue = string | number | boolean | null

/** stale: 同じ項目に、もっと新しい保存が出ている古い保存の失敗（値は戻していない。呼び出し側も画面に出さなくてよい） */
export type CustomFieldSaveResult = { ok: true } | { ok: false; message: string; stale?: boolean }

export interface UseCrmCustomFieldValueOptions {
  spaceId: string
}

interface RowWithCustomFields {
  id: string
  custom_fields?: unknown
  updated_at?: string
}

/**
 * custom_fields の持ち主の行（一覧のキャッシュの 1 行）から、1 つのキーの今の値を引く。
 * 画面（splitCustomFieldValues）と同じく、定義の名前のキーを先に読み、無ければ綴り違いのキーを読む
 */
function currentValueOf(row: RowWithCustomFields | undefined, key: string): unknown {
  const fields = row?.custom_fields
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return undefined
  if (Object.prototype.hasOwnProperty.call(fields, key)) return (fields as Record<string, unknown>)[key]
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(fields as Record<string, unknown>)) {
    if (k.toLowerCase() === lower) return v
  }
  return undefined
}

/** 同じ行・同じ項目の保存の記録（保存が 1 つも通信中でなくなったら捨てる） */
interface SaveState {
  /** 最後に出した保存の番号 */
  seq: number
  inflight: number
  /** 最後に成功した値（成功が無ければ、最初の保存を出す前の値）と、その保存の番号 */
  lastOk: unknown
  lastOkSeq: number
  /** 一番新しい保存が失敗して戻した（古い保存が遅れて成功したら、画面を合わせ直す） */
  rolledBack: boolean
  /** 最後に出した保存の通信が終わると解ける（次の保存は、これを待ってから送る） */
  tail: Promise<void>
}
const saveStates = new Map<string, SaveState>()

/**
 * カスタム項目の値を 1 つ保存する（Inspector の「その他の項目」用）。
 * - 本人の権限で crm_merge_custom_fields を呼ぶ（RLS・型の検査は DB がする）。1 回に 1 キー
 * - 通信の前に、手元の一覧の行へ反映する。失敗したら、そのキーだけ「最後に保存できた値」へ戻して理由を返す
 *   （通信中に直した別の項目は消さない）。行が無い・書けない（取引開始済みのリード）ときの null も失敗として扱う
 * - 同じ行・同じ項目の保存には、出した順に番号を付ける。戻すのは、その保存が一番新しいときだけ
 *   （A→B→C と続けて出し、C が先に成功してから B が失敗しても、値は C のまま）
 * - 同じ行・同じ項目の通信は、出した順に 1 つずつ送る（前の保存の通信が終わるまで、次は送らない。
 *   B→C と出したとき、C が B より先に DB へ着いて、あとから B で上書きされるのを防ぐ）。画面は待たずに先に反映する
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

      const readCurrent = (): unknown => {
        for (const queryKey of keys) {
          const row = queryClient.getQueryData<RowWithCustomFields[]>(queryKey)?.find((r) => r.id === id)
          if (row) return currentValueOf(row, apiName)
        }
        return undefined
      }

      // 番号は、await の前（呼ばれた順）に付ける
      const stateKey = `${spaceId}:${sobject}:${id}:${apiName.toLowerCase()}`
      let state = saveStates.get(stateKey)
      if (!state) {
        state = { seq: 0, inflight: 0, lastOk: readCurrent(), lastOkSeq: 0, rolledBack: false, tail: Promise.resolve() }
        saveStates.set(stateKey, state)
      }
      const mySeq = ++state.seq
      state.inflight += 1
      state.rolledBack = false
      const st = state

      // 前の保存の通信が終わるのを待つ印（自分の通信が終わったら解く）。これも await の前に付ける
      const previous = st.tail
      let release!: () => void
      st.tail = new Promise<void>((resolve) => {
        release = resolve
      })

      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        release()
        st.inflight -= 1
        if (st.inflight === 0 && saveStates.get(stateKey) === st) saveStates.delete(stateKey)
      }

      // 書く前に、通信中の一覧の取得を止める（遅れて届いた古い一覧で、書いた結果を上書きさせない）
      await Promise.all(keys.map((queryKey) => queryClient.cancelQueries({ queryKey })))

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
        const newest = mySeq === st.seq
        if (newest) {
          patchRows(st.lastOk as CustomFieldSaveValue | undefined)
          st.rolledBack = true
        } else if (st.inflight === 1 && st.rolledBack) {
          patchRows(st.lastOk as CustomFieldSaveValue | undefined)
        }
        finish()
        return newest ? { ok: false, message } : { ok: false, message, stale: true }
      }

      try {
        await previous
        const { data, error } = await supabase.rpc('crm_merge_custom_fields', {
          p_space: spaceId,
          p_object: sobject,
          p_id: id,
          p_set: value === null ? {} : { [apiName]: value },
          p_remove: value === null ? [apiName] : [],
        })
        if (error) return fail(customFieldErrorMessage(error, '保存できませんでした'))
        if (data === null || data === undefined) return fail('保存できませんでした（この行は変更できません）')

        if (mySeq > st.lastOkSeq) {
          st.lastOk = value
          st.lastOkSeq = mySeq
        }
        // 一番新しい保存が失敗して戻したあと、古い保存が成功したときは、画面を最後に成功した値に合わせる
        if (st.inflight === 1 && st.rolledBack) patchRows(st.lastOk as CustomFieldSaveValue | undefined)

        const saved = data as RowWithCustomFields
        if (saved.updated_at) {
          for (const queryKey of keys) {
            queryClient.setQueryData<RowWithCustomFields[]>(queryKey, (old) =>
              old?.map((r) => (r.id === id ? { ...r, updated_at: saved.updated_at } : r))
            )
          }
        }
        for (const queryKey of keys) void queryClient.invalidateQueries({ queryKey, refetchType: 'none' })
        finish()
        return { ok: true }
      } catch (err) {
        return fail(customFieldErrorMessage(err, '保存できませんでした'))
      }
    },
    [queryClient, spaceId, supabase]
  )
}
