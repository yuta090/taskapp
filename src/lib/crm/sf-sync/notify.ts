/**
 * SF 接続のフック（tokenStore の onNeedsReauth / onConfigError）の中身。
 *
 * onNeedsReauth（再接続が必要になった）
 * - 宛先: 接続した本人 ＋ その space の CRM を「管理できて、編集のチェックがある」社内の人。
 *   （管理できる = 組織の owner / admin、または社内でその space の admin。app_can_manage_crm と同じ条件を
 *   service role の側で組み直している。相手先・vendor の space 役割の人は入れない）
 * - 受信トレイ（in_app）に 1 回だけ。dedupe_key に 接続 ID と「needs_reauth になった時刻」を入れ、upsert の ignoreDuplicates で重複を落とす
 *   （つなぎ直したあと、次に切れたときは時刻が変わるので、また 1 回届く）。
 * - 保存に失敗したら、次に tokenStore が呼んだときにもう一度入れる（保存できた鍵だけ、同じプロセスの中で覚えておく）。
 *   tokenStore は needs_reauth の行を読むたびにこのフックを呼ぶ。状態の更新と同じトランザクションにはしていない。
 * - 文面にエラーコード・トークン・メールを入れない。
 *
 * onConfigError（SF 側の設定の誤り。invalid_client など）
 * - 運営へ知らせる共通の口がまだ無い（個別の通知はある）ので、エラーログだけ。コードごとに 1 時間に 1 回まで（同じプロセスの中で）。
 * - DB には何も書かない。接続の status も変えない（変える・変えないは tokenStore 側。ここは知らせるだけ）。
 *
 * どちらも投げない（接続の更新の流れを巻き込まない）。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SfConnRow, SfDeps } from '@/lib/crm/sf/tokenStore'

/** 保存できた知らせの dedupe_key（このプロセスの中だけ）。入れ直しの DB アクセスを減らす。失敗したものは入れない */
const savedNeedsReauthKeys = new Set<string>()

const CONFIG_ERROR_INTERVAL_MS = 60 * 60 * 1000
const INTERNAL_ORG_ROLES = ['owner', 'admin', 'member']
const OUTSIDE_SPACE_ROLES = ['client', 'vendor']

export type SfNotifier = {
  onNeedsReauth: (row: SfConnRow, code: string) => Promise<void>
  onConfigError: (code: string) => Promise<void>
}

/** プロセスをまたいで共有する、コードごとの最後のログの時刻 */
const lastConfigErrorLog = new Map<string, number>()

/** テスト用: 1 時間の間引きの記録と、保存できた知らせの記録を空にする */
export function resetSfConfigErrorThrottle(): void {
  lastConfigErrorLog.clear()
  savedNeedsReauthKeys.clear()
}

/** 世代は「needs_reauth になった時刻」。読めない行は、トークンの世代番号で代える */
function needsReauthKey(row: SfConnRow): string {
  const at = row.needsReauthAt ? Date.parse(row.needsReauthAt) : NaN
  const gen = Number.isFinite(at) ? `t${at}` : `v${row.tokenVersion}`
  return `crm_sf_needs_reauth:${row.spaceId}:${row.connId}:${gen}`
}

/**
 * 宛先: 本人（接続した人・同期を許可した人）＋ その space の CRM を「管理できて、編集のチェックがある」社内の人。
 * 本人でも、社内の人でなくなっていれば入れない
 */
async function resolveRecipients(db: SupabaseClient, row: { spaceId: string; orgId: string; primaryUserId: string | null }): Promise<string[]> {
  const { data: access } = await db.from('crm_space_access').select('user_id').eq('space_id', row.spaceId).eq('can_write', true)
  const writers = ((access ?? []) as Array<{ user_id: string }>).map((a) => a.user_id)
  const candidates = [...new Set([...(row.primaryUserId ? [row.primaryUserId] : []), ...writers])]
  if (candidates.length === 0) return []

  const [orgRes, spaceRes] = await Promise.all([
    db.from('org_memberships').select('user_id, role').eq('org_id', row.orgId).in('user_id', candidates),
    db.from('space_memberships').select('user_id, role').eq('space_id', row.spaceId).in('user_id', candidates),
  ])
  const orgRole = new Map(((orgRes.data ?? []) as Array<{ user_id: string; role: string }>).map((m) => [m.user_id, m.role]))
  const spaceRole = new Map(((spaceRes.data ?? []) as Array<{ user_id: string; role: string }>).map((m) => [m.user_id, m.role]))
  const writerSet = new Set(writers)

  return candidates.filter((userId) => {
    const org = orgRole.get(userId)
    if (!org || !INTERNAL_ORG_ROLES.includes(org)) return false
    const space = spaceRole.get(userId) ?? 'editor'
    if (OUTSIDE_SPACE_ROLES.includes(space)) return false
    if (userId === row.primaryUserId) return true
    const canManage = org === 'owner' || org === 'admin' || space === 'admin'
    return canManage && writerSet.has(userId)
  })
}

export function createSfNotifier(db: SupabaseClient, opts: { now?: () => number } = {}): SfNotifier {
  const now = opts.now ?? (() => Date.now())
  return {
    async onNeedsReauth(row) {
      try {
        const dedupeKey = needsReauthKey(row)
        if (savedNeedsReauthKeys.has(dedupeKey)) return
        const recipients = await resolveRecipients(db, { spaceId: row.spaceId, orgId: row.orgId, primaryUserId: row.connectedBy })
        if (recipients.length === 0) return
        const rows = recipients.map((toUserId) => ({
          org_id: row.orgId,
          space_id: row.spaceId,
          to_user_id: toUserId,
          channel: 'in_app',
          type: 'crm_sf_needs_reauth',
          dedupe_key: dedupeKey,
          payload: {
            title: 'Salesforce との接続が切れました',
            message: 'もう一度つなぎ直すまで、Salesforce からの取り込みは止まります。設定の「営業」から再接続してください。',
            link: `/${row.orgId}/project/${row.spaceId}/settings`,
          },
        }))
        const { error } = await db.from('notifications').upsert(rows, { onConflict: 'to_user_id,channel,dedupe_key', ignoreDuplicates: true })
        if (error) console.error('crm sf: needs_reauth notification failed', row.spaceId)
        else savedNeedsReauthKeys.add(dedupeKey)
      } catch {
        console.error('crm sf: needs_reauth notification threw', row.spaceId)
      }
    },
    async onConfigError(code) {
      try {
        const t = now()
        const last = lastConfigErrorLog.get(code)
        if (last !== undefined && t - last < CONFIG_ERROR_INTERVAL_MS) return
        lastConfigErrorLog.set(code, t)
        console.error(`crm sf: config error ${code}`)
      } catch {
        // ログに失敗しても何もしない
      }
    },
  }
}

/** 同期が止まったときの通知の文面（顧客の値・理由コード・エラーの中身は入れない） */
const SYNC_STOP_MESSAGES: Readonly<Record<string, string>> = {
  safety_valve:
    '一度に書き換わる行が多すぎたため、安全のため Salesforce からの取り込みを止めました。予行をやり直し、内容を確かめてからもう一度確定してください。',
  approval_revoked:
    '同期を許可した人が、この space で書き込める社内の人でなくなったため、Salesforce からの取り込みを止めました。予行をやり直し、書き込める人がもう一度確定してください。',
  too_many_unmappable:
    '手元の行と結べない行が多すぎたため、Salesforce からの取り込みを止めました。予行の結果を確かめてから、もう一度確定してください。',
  custom_def_changed:
    '取り込み先のカスタム項目が作り直されたため、Salesforce からの取り込みを止めました。予行をやり直してから、もう一度確定してください。',
  fingerprint_mismatch:
    '確定したあとで同期の設定（項目の対応など）が変わったため、Salesforce からの取り込みを止めました。予行をやり直してから、もう一度確定してください。',
}

export type SyncStopNotifier = {
  notifyStopped: (notice: { runId: string; spaceId: string; orgId: string; reason: string; approvedBy: string | null }) => Promise<void>
}

/** 同期が止まったことを受信トレイに入れる（run ごとに 1 回）。どの失敗も投げない */
export function createSyncStopNotifier(db: SupabaseClient): SyncStopNotifier {
  return {
    async notifyStopped(notice) {
      try {
        const message = SYNC_STOP_MESSAGES[notice.reason]
        if (!message) return
        const recipients = await resolveRecipients(db, { spaceId: notice.spaceId, orgId: notice.orgId, primaryUserId: notice.approvedBy })
        if (recipients.length === 0) return
        const dedupeKey = `crm_sf_sync_stopped:${notice.runId}`
        const rows = recipients.map((toUserId) => ({
          org_id: notice.orgId,
          space_id: notice.spaceId,
          to_user_id: toUserId,
          channel: 'in_app',
          type: 'crm_sf_sync_stopped',
          dedupe_key: dedupeKey,
          payload: {
            title: 'Salesforce の取り込みを止めました',
            message,
            link: `/${notice.orgId}/project/${notice.spaceId}/settings`,
          },
        }))
        const { error } = await db.from('notifications').upsert(rows, { onConflict: 'to_user_id,channel,dedupe_key', ignoreDuplicates: true })
        if (error) console.error('crm sf: sync stop notification failed', notice.spaceId)
      } catch {
        console.error('crm sf: sync stop notification threw', notice.spaceId)
      }
    },
  }
}

/** SfDeps に 2 つのフックを足す（もとの値はそのまま） */
export function withSfNotifications(deps: SfDeps, db: SupabaseClient): SfDeps {
  const n = createSfNotifier(db)
  return { ...deps, onNeedsReauth: (row, code) => n.onNeedsReauth(row, code), onConfigError: (code) => n.onConfigError(code) }
}
