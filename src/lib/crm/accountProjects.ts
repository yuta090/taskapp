/**
 * 取引先とプロジェクト（同じ組織の別の space）の結びつき（crm_account_projects）の、画面まわりの純粋関数。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 結べる相手・名前の引き方・失敗の文だけをここに置く（読み書きは useCrmAccountProjects）。
 * 仕様: docs/spec/CRM_SPEC.md（取引先とプロジェクトの結びつき）
 */

/** 結んだプロジェクトが、自分の space の一覧に無い（見られない）ときの名前 */
export const UNKNOWN_PROJECT_NAME = '（見られないプロジェクト）'

/** この関数が読む space 1 件の形（useUserSpaces の UserSpace の一部） */
export interface ProjectSpaceLike {
  id: string
  name: string
  orgId: string
  role: 'admin' | 'editor' | 'viewer' | 'client' | 'vendor'
  archivedAt: string | null
}

/** 結んだプロジェクトの名前。手元の space の一覧に無ければ決まった名前を返す */
export function projectNameOf(spaces: ReadonlyArray<Pick<ProjectSpaceLike, 'id' | 'name'>>, projectSpaceId: string): string {
  return spaces.find((s) => s.id === projectSpaceId)?.name ?? UNKNOWN_PROJECT_NAME
}

/** 結べる space の自分の役割（DB の守り: 結ぶ先は社内として読める space だけ。client・vendor は結べない） */
const LINKABLE_ROLES: ReadonlySet<ProjectSpaceLike['role']> = new Set(['admin', 'editor', 'viewer'])

/**
 * 結べるプロジェクト: 同じ組織で、自分が社内メンバー（admin・editor・viewer。client・vendor は除く）の、アーカイブしていない space。
 * 営業の space 自身と、すでに結んだものは除く。名前順。
 * DB の守り（結ぶ先は社内として読める space だけ）に合わせた絞り込みで、本体の判定は DB。
 */
export function linkableProjects<T extends ProjectSpaceLike>(
  spaces: readonly T[],
  { orgId, salesSpaceId, linkedSpaceIds }: { orgId: string; salesSpaceId: string; linkedSpaceIds: readonly string[] }
): T[] {
  const linked = new Set(linkedSpaceIds)
  return spaces
    .filter((s) => s.orgId === orgId && s.id !== salesSpaceId && LINKABLE_ROLES.has(s.role) && s.archivedAt === null && !linked.has(s.id))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
}

/** 営業の space の取引先の一覧で、その取引先の Inspector を開く URL（一覧が ?account= を読む） */
export function accountPagePath(orgId: string, salesSpaceId: string, accountId: string): string {
  return `/${orgId}/project/${salesSpaceId}/crm/accounts?account=${accountId}`
}

/** プロジェクトを作る API（POST /api/spaces/create-with-preset）が断ったときの文 */
export function createProjectFailureMessage(status: number, code: string | null | undefined): string {
  if (status === 402 && code === 'project_limit_reached') {
    return '作成できるプロジェクト数の上限に達しています。使わないプロジェクトをアーカイブするか、プランのアップグレードで増やせます'
  }
  if (status === 403) return 'この組織でプロジェクトを作る権限がありません'
  return 'プロジェクトを作れませんでした'
}

/** プロジェクトは作れたが、取引先に結べなかったときの文（作ったプロジェクトは消さない） */
export function linkFailureMessage(projectName: string): string {
  return `プロジェクト「${projectName}」は作りました。結べませんでした。取引先のプロジェクトの節から結び直してください`
}

/**
 * 結び直しが DB に断られたときの文。
 * 23503 は結ぶ先のプロジェクトが無い（取りやめれば、新しく作れる）。
 * 42501 は納品プロジェクトのメンバー資格・営業 space の編集権限・二要素認証のどれでも起きるので、原因を決めず権限の確認を案内する
 */
export function linkRejectedMessage(projectName: string, code?: string): string {
  if (code === '42501') {
    return '権限が足りず結べませんでした。納品プロジェクトのメンバーか、営業 space の編集権限、二要素認証を確認してください。'
  }
  return `プロジェクト「${projectName}」は結べません。削除されたか、メンバーでなくなった可能性があります。「このプロジェクトを結ばずに閉じる」を押すと、新しく作れます`
}

/** プロジェクトを作る API から応答が無かったときの文（作れたかどうか分からない。作られていれば space の候補に出る） */
export const CREATE_PROJECT_UNKNOWN_MESSAGE =
  'プロジェクトが作られた可能性があります。候補にあれば選んで結んでください。無ければ、もう一度作ってください'
