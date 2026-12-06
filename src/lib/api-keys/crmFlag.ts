import { createClient, type UntypedSupabaseClient } from '@/lib/supabase/client'

/**
 * APIキーの「営業データを扱う」スイッチ（api_keys.crm_enabled）。
 * 列へ直接は書けない（authenticated に UPDATE 権限が無い）ので、必ず rpc_api_key_set_crm_enabled を通す。
 * RPC が、鍵の持ち主であること・二要素認証・CRM を読める権限（オンにするとき）を確かめる。
 */

/** RPC の失敗を、画面に出す日本語にする（DB の文言はそのまま出さない） */
export function describeCrmFlagError(error: { code?: string; message?: string } | null | undefined): string {
  if (error?.code === '42501') {
    if (error.message?.includes('mfa')) return '二要素認証の確認が必要です。ログインし直してからやり直してください'
    return '営業データを扱う設定にできません。この鍵の持ち主で、営業データの権限があるプロジェクトの鍵だけオンにできます'
  }
  return '営業データの設定を変更できませんでした'
}

export async function setApiKeyCrmEnabled(keyId: string, enabled: boolean): Promise<void> {
  // ブラウザ用クライアントは使うときに作る（読み込み時に作らない）
  const supabase = createClient() as UntypedSupabaseClient
  const { error } = await supabase.rpc('rpc_api_key_set_crm_enabled', { p_key: keyId, p_enabled: enabled })
  if (error) throw new Error(describeCrmFlagError(error))
}
