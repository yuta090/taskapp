import { createBrowserClient } from '@supabase/ssr'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { createKeepaliveFetch } from './keepaliveFetch'

// 送信中の合計はページで 1 つだけ数える（呼ぶたびに作ると枠が別々になる）。
// fetch は呼ぶときに引く（テストが差し替えた fetch を使うため）
const keepaliveFetch = createKeepaliveFetch((input, init) => fetch(input, init))

export function createClient() {
  return createBrowserClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    // 書き込みを、送った直後の再読み込みで失わない（理由は keepaliveFetch.ts）
    { global: { fetch: keepaliveFetch } }
  )
}

/**
 * Cast a typed SupabaseClient to an untyped one for accessing tables
 * not yet in the Database type definition (e.g., profiles, export_templates).
 * Use `(supabase as UntypedSupabaseClient)` instead of `(supabase as SupabaseClient)`.
 */
export type UntypedSupabaseClient = SupabaseClient
