/**
 * runSync に渡す部品を、本番の実装（service role・SF REST・受信トレイの通知）で組む。
 * 今すぐ同期（sync-now）と定期の同期（cron）が同じ組み方を使う。
 * admin クライアントは lib の中で import しない（serviceRoleEntrances.test.ts の決まり）。呼び出し側のルートが渡す。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { sfDeps, type SfConfig } from '@/lib/crm/sf/routeConfig'
import { getSfAccessToken, supabaseSfConnRepo } from '@/lib/crm/sf/tokenStore'
import { createSyncStopNotifier, withSfNotifications } from './notify'
import { supabaseSyncRepo, type SyncDeps } from './sync'

/**
 * @param db 実行の記録・設定を読み書きする admin クライアント
 * @param makeApplyClient 書き込み（crm_sf_apply）用の admin クライアントを作る。許可した人の名前・経路 connector で作る（DB が実行者を照合する）
 */
export function createSyncDeps(config: SfConfig, db: SupabaseClient, makeApplyClient: (actorUserId: string) => SupabaseClient): SyncDeps {
  const connRepo = supabaseSfConnRepo(db)
  const tokenDeps = withSfNotifications(sfDeps(config), db)
  const notifier = createSyncStopNotifier(db)
  return {
    repo: supabaseSyncRepo(db, makeApplyClient),
    getToken: (spaceId) => getSfAccessToken(connRepo, spaceId, tokenDeps),
    rest: { fetch },
    notifyStopped: (notice) => notifier.notifyStopped(notice),
  }
}
