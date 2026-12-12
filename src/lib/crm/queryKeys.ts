/**
 * 営業機能（CRM）の react-query のキー。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・ブラウザに依存しない。
 * 形が変わったら ACCOUNTS_KEY_VERSION を上げる（永続キャッシュ＝IndexedDB に古い形が残るため）。
 * 絞り込み（担当・検索語）はキーに入れない。手元の全件に useMemo で当てる（画面ごとに取り直さない）。
 */
import type { SfObjectName } from '@/lib/crm/sf/schema'

/** 取引先の一覧の形が変わったら上げる */
export const ACCOUNTS_KEY_VERSION = 'v1'

/** 責任者の一覧の形が変わったら上げる */
export const CONTACTS_KEY_VERSION = 'v1'

/** 商談の一覧の形が変わったら上げる */
export const OPPORTUNITIES_KEY_VERSION = 'v1'

/** 商談の責任者の一覧の形が変わったら上げる */
export const OPPORTUNITY_CONTACT_ROLES_KEY_VERSION = 'v1'

/** 取引先とプロジェクトの結びつきの一覧（取引先ごと・組織ごと）の形が変わったら上げる */
export const ACCOUNT_PROJECTS_KEY_VERSION = 'v1'

/**
 * 商談のフェーズの一覧の形が変わったら上げる。
 * v2: 同じ順位の行を order by sort_order, api_name で読むようにした（v1 は api_name を見ずに入れた、DB と違う並びが残りうる）
 */
export const OPPORTUNITY_STAGES_KEY_VERSION = 'v2'

/** 活動（ToDo）の一覧の形が変わったら上げる */
export const ACTIVITIES_KEY_VERSION = 'v1'

/**
 * 未完了の ToDo の一覧の形が変わったら上げる。
 * v2: 配列から { rows, truncated } に変えた（保存済みの古い配列を新しい形として読まないため）
 */
export const OPEN_ACTIVITIES_KEY_VERSION = 'v2'

/** マイタスクに出す、自分の未完了の ToDo の形（MyCrmTodo）が変わったら上げる */
export const MY_OPEN_TODOS_KEY_VERSION = 'v1'

/** ToDo の状況の一覧の形が変わったら上げる（v2の理由は OPPORTUNITY_STAGES_KEY_VERSION と同じ） */
export const TASK_STATUSES_KEY_VERSION = 'v2'

/** リードの一覧の形が変わったら上げる */
export const LEADS_KEY_VERSION = 'v1'

/** リード状況の一覧の形が変わったら上げる（v2 の理由は OPPORTUNITY_STAGES_KEY_VERSION と同じ） */
export const LEAD_STATUSES_KEY_VERSION = 'v2'

/** カスタム項目の定義の一覧の形が変わったら上げる */
export const CUSTOM_FIELD_DEFS_KEY_VERSION = 'v1'

/** 横断の顧客一覧が読む space の名前・アーカイブ状態の形が変わったら上げる */
export const CROSS_SPACES_KEY_VERSION = 'v1'

/** 保存する見方の一覧の形が変わったら上げる */
export const SAVED_VIEWS_KEY_VERSION = 'v1'

/** 選択肢の設定画面だけが読み書きする一覧の形が変わったら上げる */
export const PICKLIST_SETTINGS_KEY_VERSION = 'v1'

/** 上限を超えた space のサーバー検索の結果の形が変わったら上げる */
export const SEARCH_KEY_VERSION = 'v1'

export const crmQueryKeys = {
  /** すべての営業機能のキャッシュ */
  all: ['crm'] as const,
  /** 自分のチェック（組織内のすべての space ぶん。LeftNav の入口と各画面の出し分けに使う） */
  accessMine: (orgId: string) => ['crm', 'access', 'mine', orgId] as const,
  /** space のチェックの一覧（付けられる人が設定の節で見る・担当の候補にも使う） */
  accessSpace: (spaceId: string) => ['crm', 'access', spaceId] as const,
  /**
   * 横断の顧客一覧・LeftNav の「顧客（横断）」が読む、チェックのある space の名前・組織・アーカイブ状態（1 本の select）。
   * 所属していない社内メンバーも、組織の space の行は読める（spaces の RLS）。spaceIds は重複なし・ソート済み
   */
  crossSpaces: (orgId: string, spaceIds: readonly string[]) =>
    ['crm', 'cross-spaces', orgId, CROSS_SPACES_KEY_VERSION, spaceIds.join(',')] as const,
  /** space の取引先（全件） */
  accounts: (spaceId: string) => ['crm', 'accounts', spaceId, ACCOUNTS_KEY_VERSION] as const,
  /** 横断の space の名前のキーの先頭（アーカイブ・復元のあと、すべて古くする） */
  crossSpacesAll: ['crm', 'cross-spaces'] as const,
  /** space の責任者（全件）。取引先の Inspector の「責任者」の節もここから絞る（取引先ごとに取り直さない） */
  contacts: (spaceId: string) => ['crm', 'contacts', spaceId, CONTACTS_KEY_VERSION] as const,
  /** space の商談（全件）。取引先の Inspector の「商談」の節もここから絞る（取引先ごとに取り直さない） */
  opportunities: (spaceId: string) => ['crm', 'opportunities', spaceId, OPPORTUNITIES_KEY_VERSION] as const,
  /** space の商談の責任者のキーの先頭（商談ごとのキーをまとめて無効にするとき。責任者を消したときなど） */
  opportunityContactRolesAll: (spaceId: string) => ['crm', 'opportunity-contact-roles', spaceId] as const,
  /** 1 つの商談の責任者（商談を開いたときだけ読む。商談ごとに別のキー） */
  opportunityContactRoles: (spaceId: string, opportunityId: string) =>
    ['crm', 'opportunity-contact-roles', spaceId, opportunityId, OPPORTUNITY_CONTACT_ROLES_KEY_VERSION] as const,
  /** space の取引先とプロジェクトの結びつきのキーの先頭（取引先ごとのキーをまとめて無効にするとき） */
  accountProjectsAll: (spaceId: string) => ['crm', 'account-projects', spaceId] as const,
  /** 1 つの取引先のプロジェクトの結びつき（取引先・商談を開いたときだけ読む。取引先ごとに別のキー） */
  accountProjects: (spaceId: string, accountId: string) =>
    ['crm', 'account-projects', spaceId, accountId, ACCOUNT_PROJECTS_KEY_VERSION] as const,
  /**
   * LeftNav が読む結びつきのキーの先頭（組織ごと。取引先の改名・削除のあと、プロジェクトごとのキーをまとめて古くする）。
   * 取引先ごとのキー（2 つ目が 'account-projects'）とは重ならない
   */
  accountProjectsByOrg: (orgId: string) => ['crm', 'account-projects-by-org', orgId] as const,
  /**
   * LeftNav が、展開中のプロジェクト 1 件の下に「取引先: 〇〇」を出すために読む結びつき（組織・プロジェクトごと）。
   * 読める行だけ返る（営業の画面を読めない人には RLS で 0 件）。IDB には載せない（QueryProvider）
   */
  accountProjectsByProject: (orgId: string, projectSpaceId: string) =>
    ['crm', 'account-projects-by-org', orgId, projectSpaceId, ACCOUNT_PROJECTS_KEY_VERSION] as const,
  /** space の商談のフェーズ（全件・無効なものも含む。数は 10 前後なのでページ分けしない） */
  opportunityStages: (spaceId: string) => ['crm', 'opportunity-stages', spaceId, OPPORTUNITY_STAGES_KEY_VERSION] as const,
  /** space の活動（ToDo・全件）。商談・取引先・責任者の Inspector の「活動」の節もここから絞る（画面ごとに取り直さない） */
  activities: (spaceId: string) => ['crm', 'activities', spaceId, ACTIVITIES_KEY_VERSION] as const,
  /**
   * space の未完了の ToDo だけ（Task・is_closed=false。抜け漏れの判定と ToDo タブの「未完了」用）。
   * 全件（作った新しい順 10,000 件）に入らない古い未完了の ToDo が落ちないよう、別に読む。
   * 形は { rows, truncated }（activities と違う）ので OPEN_ACTIVITIES_KEY_VERSION を使う
   */
  openActivities: (spaceId: string) => ['crm', 'activities-open', spaceId, OPEN_ACTIVITIES_KEY_VERSION] as const,
  /**
   * 自分が担当の未完了の ToDo（組織内のチェックのある space をまとめて。マイタスクの「営業の ToDo」の欄）。
   * 3 つ目が 'mine' なので、space ごとの activities（3 つ目が spaceId）とは重ならない。
   * 同じ端末で別の人が入ったときに前の人の行を出さないよう、本人の id も入れる。
   * 読む space（ソート済み）も末尾に入れる。チェックのある space が増えたら、増えた分も読み直すため
   */
  myOpenTodos: (orgId: string, userId: string, spaceIds: readonly string[]) =>
    ['crm', 'activities', 'mine', orgId, userId, MY_OPEN_TODOS_KEY_VERSION, spaceIds.join(',')] as const,
  /** myOpenTodos すべての先頭（ToDo を作る・完了・担当替えしたあとに、マイタスクの欄をまとめて古くする） */
  myOpenTodosAll: ['crm', 'activities', 'mine'] as const,
  /** space の ToDo の状況（全件。数は 5 前後なのでページ分けしない） */
  taskStatuses: (spaceId: string) => ['crm', 'task-statuses', spaceId, TASK_STATUSES_KEY_VERSION] as const,
  /** space のカスタム項目の定義（全種類・全件。数は種類ごとに 100 個まで） */
  customFieldDefs: (spaceId: string) => ['crm', 'custom-field-defs', spaceId, CUSTOM_FIELD_DEFS_KEY_VERSION] as const,
  /** space の Salesforce 接続（秘密でない列だけ。無ければ null）。形が変わったら末尾の版を上げる */
  sfConnection: (spaceId: string) => ['crm', 'sf-connection', spaceId, 'v1'] as const,
  /** space の Salesforce 同期の設定（無ければ null）。形が変わったら末尾の版を上げる */
  sfSyncSettings: (spaceId: string) => ['crm', 'sf-sync-settings', spaceId, 'v2'] as const,
  /** space の最後の予行の記録（無ければ null）。いまの接続の組織（sf_org_id）で絞るので、組織ごとに別の入れ物にする */
  sfSyncLastRun: (spaceId: string, sfOrgId: string) => ['crm', 'sf-sync-last-run', spaceId, sfOrgId, 'v1'] as const,
  /** space の最後の同期（書き込み）の記録（無ければ null）。予行と同じく組織ごとに別の入れ物にする */
  sfSyncLastApply: (spaceId: string, sfOrgId: string) => ['crm', 'sf-sync-last-apply', spaceId, sfOrgId, 'v1'] as const,
  /** Salesforce の項目一覧（API ルートの結果）。つなぎ直して組織（sf_org_id）が変わったら別の入れ物にする */
  sfFields: (spaceId: string, sfOrgId: string) => ['crm', 'sf-fields', spaceId, sfOrgId, 'v1'] as const,
  /** space のリード（すべて）のキーの先頭。未変換と取引開始済みの両方をまとめて無効にするときに使う */
  leadsAll: (spaceId: string) => ['crm', 'leads', spaceId] as const,
  /** space の未変換のリード（全件）。一覧の既定。Inspector もここから引く */
  leads: (spaceId: string) => ['crm', 'leads', spaceId, 'open', LEADS_KEY_VERSION] as const,
  /** space の取引開始済みのリード。「取引開始済みも」を付けたときだけ読む */
  convertedLeads: (spaceId: string) => ['crm', 'leads', spaceId, 'converted', LEADS_KEY_VERSION] as const,
  /**
   * 選択肢の設定画面だけが使う一覧（kind = stage / lead_status / task_status。全件・無効なものも含む）。
   * 並び・名前・既定などの楽観更新はここにだけ入れる。ほかの画面が読む opportunityStages / leadStatuses / taskStatuses は、
   * 保存が通ったあとに取り直すだけで、設定画面は書き換えない（保存が断られる前の値で、商談などを作らないため）
   */
  picklistSettings: (kind: string, spaceId: string) => ['crm', 'picklist-settings', kind, spaceId, PICKLIST_SETTINGS_KEY_VERSION] as const,
  /**
   * 自分の保存する見方（space の全種類。1 人・1 種類 30 件まで）。
   * 同じ端末で別の人が入ったときに前の人の見方を出さないよう、本人の id も入れる
   */
  savedViews: (spaceId: string, userId: string) => ['crm', 'saved-views', spaceId, userId, SAVED_VIEWS_KEY_VERSION] as const,
  /** space のリード状況（全件。数は 4 前後なのでページ分けしない） */
  leadStatuses: (spaceId: string) => ['crm', 'lead-statuses', spaceId, LEAD_STATUSES_KEY_VERSION] as const,
  /**
   * 上限を超えた space のサーバー検索の結果（kind = accounts / contacts / leads / opportunities）。
   * 先頭が 'search' なので、全件の一覧のキー（['crm', 'accounts', ...] など）とは重ならない。
   * scope = リードの「取引開始済みも」・商談の取引先の id など、結果を変える条件
   */
  search: (kind: string, spaceId: string, query: string, scope = '') =>
    ['crm', 'search', kind, spaceId, SEARCH_KEY_VERSION, scope, query] as const,
  /** 種類（accounts / contacts / leads / opportunities）・space のサーバー検索の結果すべて（検索語・条件を問わず）。API 名を変えたときなど、まとめて古くする */
  searchOf: (kind: string, spaceId: string) => ['crm', 'search', kind, spaceId] as const,
  /** 横断検索のキーの先頭（その space の横断検索すべて。名前を変えたあとの取り直し用） */
  globalSearchAll: (spaceId: string) => ['crm', 'search', spaceId] as const,
  /**
   * 横断検索（rpc_crm_search。取引先・責任者・リード・商談を 1 回で探す）の結果。query は前後の空白を除いた検索語。
   * 先頭の 'search' のあとが spaceId なので、上の search（kind が続く）とは重ならない
   */
  globalSearch: (spaceId: string, query: string) => ['crm', 'search', spaceId, query] as const,
}

/**
 * CSV を取り込んだあとに古くする一覧のキー。種類ごとの一覧（リードは未変換と取引開始済みの両方、
 * ToDo は全件と未完了だけ）。取り込みは行を足すだけで、ほかの一覧の形は変えない。
 */
export function crmImportInvalidateKeys(spaceId: string, sobject: SfObjectName): ReadonlyArray<readonly unknown[]> {
  switch (sobject) {
    case 'Account':
      return [crmQueryKeys.accounts(spaceId)]
    case 'Contact':
      return [crmQueryKeys.contacts(spaceId)]
    case 'Opportunity':
      return [crmQueryKeys.opportunities(spaceId)]
    case 'Lead':
      return [crmQueryKeys.leadsAll(spaceId)]
    case 'Task':
      // マイタスクの「営業の ToDo」の欄も（取り込んだ ToDo の担当が自分なら欄に出る）
      return [crmQueryKeys.activities(spaceId), crmQueryKeys.openActivities(spaceId), crmQueryKeys.myOpenTodosAll]
  }
}

/**
 * カスタム項目の値を書いたとき、手元の行を書き換える一覧のキー（種類ごと）。
 * 取引開始済みのリードは書けない（DB が弾く）ので、リードは未変換の一覧だけ。
 */
export function crmCustomFieldListKeys(spaceId: string, sobject: SfObjectName): ReadonlyArray<readonly unknown[]> {
  switch (sobject) {
    case 'Account':
      return [crmQueryKeys.accounts(spaceId)]
    case 'Contact':
      return [crmQueryKeys.contacts(spaceId)]
    case 'Opportunity':
      return [crmQueryKeys.opportunities(spaceId)]
    case 'Lead':
      return [crmQueryKeys.leads(spaceId)]
    case 'Task':
      return [crmQueryKeys.activities(spaceId), crmQueryKeys.openActivities(spaceId)]
  }
}
