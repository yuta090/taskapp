/**
 * 営業機能（CRM）の権限まわりの純粋関数。
 *
 * このファイルはスマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに
 * 依存するものを足さない（環境変数の読み取りは process.env だけ）。
 * 本体の権限は DB（crm_space_access と app_can_*_crm）が決める。ここは画面の出し分けだけ。
 * 仕様: docs/spec/CRM_SPEC.md 1-2
 */

/**
 * 営業機能を開ける組織の許可リスト（段階公開）。
 *
 * 列は足さず、環境変数で決める。値は組織IDをカンマで並べたもの。`*` を入れると全組織で開く。
 * クライアントの画面（LeftNav・設定）から読むので NEXT_PUBLIC_ にする（組織IDは秘密ではない）。
 *
 * 例: NEXT_PUBLIC_CRM_ORG_IDS=00000000-0000-0000-0000-000000000001,<自社のID>
 */
const RAW = process.env.NEXT_PUBLIC_CRM_ORG_IDS ?? ''

function parseOrgIds(raw: string): Set<string> {
  return new Set(
    raw
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value !== '')
  )
}

/**
 * この組織で営業機能を開けるか。
 * @param raw 既定では環境変数。テストからは直接渡す
 */
export function isCrmEnabledForOrg(orgId: string | null | undefined, raw: string = RAW): boolean {
  if (!orgId) return false
  const allowed = parseOrgIds(raw)
  if (allowed.size === 0) return false
  return allowed.has('*') || allowed.has(orgId.trim().toLowerCase())
}

/**
 * チェックを付けられる人。DB の app_can_manage_crm と同じ規則:
 * 組織の owner / admin、または社内（owner / admin / member）でその space の役割が admin の人。
 * 付けられることは読み書きの権限を含まない（自分にもチェックが要る）。
 */
export function canManageCrm(
  orgRole: string | null | undefined,
  spaceRole: string | null | undefined
): boolean {
  if (orgRole === 'owner' || orgRole === 'admin') return true
  if (orgRole === 'member') return spaceRole === 'admin'
  return false
}

/** チェックの表に入れられる組織の役割（トリガーと同じ。client は入れられない） */
export function isCrmCandidateOrgRole(orgRole: string | null | undefined): boolean {
  return orgRole === 'owner' || orgRole === 'admin' || orgRole === 'member'
}

export type CrmAccessLevel = 'none' | 'read' | 'write'

/** チェックの行（または無し）から、見る・編集の段階を出す */
export function levelOf(row: { can_write: boolean } | null | undefined): CrmAccessLevel {
  if (!row) return 'none'
  return row.can_write ? 'write' : 'read'
}

/** 「見る」を押したときの次の段階。外すと行ごと消える（編集も一緒に無くなる） */
export function nextLevelOnToggleRead(current: CrmAccessLevel): CrmAccessLevel {
  return current === 'none' ? 'read' : 'none'
}

/** 「編集」を押したときの次の段階。付けると見るも付き、外すと見るだけに戻る */
export function nextLevelOnToggleWrite(current: CrmAccessLevel): CrmAccessLevel {
  return current === 'write' ? 'read' : 'write'
}

/** 編集のチェックが無くなる変更か（自分の分だけ、外す前にひとこと確かめる） */
export function losesOwnWrite(current: CrmAccessLevel, next: CrmAccessLevel): boolean {
  return current === 'write' && next !== 'write'
}
