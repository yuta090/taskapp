import type { SupabaseClient } from '@supabase/supabase-js'
import type { PicklistKind } from '@/lib/crm/picklistSettings'

export const PICKLIST_TABLES: Record<PicklistKind, string> = {
  stage: 'crm_opportunity_stages',
  lead_status: 'crm_lead_statuses',
  task_status: 'crm_task_statuses',
}

/**
 * space の選択肢（フェーズ・リード状況・ToDo の状況）を、DB の並び（order by sort_order, api_name）のまま読む。
 * 設定画面（専用のキャッシュ）と、商談・リード・ToDo の画面（共有のキャッシュ）で、取得の並びがずれないよう、取得はここ 1 か所にそろえる。
 * 並べ替えの RPC は、この並びを「前の並び」と比べる。同じ順位の行の順が違うと、誰も触っていなくても 40001 になる
 */
export async function fetchPicklistRows<T>(supabase: SupabaseClient, kind: PicklistKind, spaceId: string): Promise<T[]> {
  const { data, error } = await supabase
    .from(PICKLIST_TABLES[kind])
    .select('*')
    .eq('space_id', spaceId)
    .order('sort_order', { ascending: true })
    .order('api_name', { ascending: true })
  if (error) throw error
  return (data ?? []) as T[]
}
