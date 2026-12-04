/**
 * 営業機能（CRM）の react-query のキー。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・ブラウザに依存しない。
 * 形が変わったら ACCOUNTS_KEY_VERSION を上げる（永続キャッシュ＝IndexedDB に古い形が残るため）。
 * 絞り込み（担当・検索語）はキーに入れない。手元の全件に useMemo で当てる（画面ごとに取り直さない）。
 */

/** 取引先の一覧の形が変わったら上げる */
export const ACCOUNTS_KEY_VERSION = 'v1'

/** 責任者の一覧の形が変わったら上げる */
export const CONTACTS_KEY_VERSION = 'v1'

/** 商談の一覧の形が変わったら上げる */
export const OPPORTUNITIES_KEY_VERSION = 'v1'

/** 商談のフェーズの一覧の形が変わったら上げる */
export const OPPORTUNITY_STAGES_KEY_VERSION = 'v1'

export const crmQueryKeys = {
  /** すべての営業機能のキャッシュ */
  all: ['crm'] as const,
  /** 自分のチェック（組織内のすべての space ぶん。LeftNav の入口と各画面の出し分けに使う） */
  accessMine: (orgId: string) => ['crm', 'access', 'mine', orgId] as const,
  /** space のチェックの一覧（付けられる人が設定の節で見る・担当の候補にも使う） */
  accessSpace: (spaceId: string) => ['crm', 'access', spaceId] as const,
  /** space の取引先（全件） */
  accounts: (spaceId: string) => ['crm', 'accounts', spaceId, ACCOUNTS_KEY_VERSION] as const,
  /** space の責任者（全件）。取引先の Inspector の「責任者」の節もここから絞る（取引先ごとに取り直さない） */
  contacts: (spaceId: string) => ['crm', 'contacts', spaceId, CONTACTS_KEY_VERSION] as const,
  /** space の商談（全件）。取引先の Inspector の「商談」の節もここから絞る（取引先ごとに取り直さない） */
  opportunities: (spaceId: string) => ['crm', 'opportunities', spaceId, OPPORTUNITIES_KEY_VERSION] as const,
  /** space の商談のフェーズ（全件・無効なものも含む。数は 10 前後なのでページ分けしない） */
  opportunityStages: (spaceId: string) => ['crm', 'opportunity-stages', spaceId, OPPORTUNITY_STAGES_KEY_VERSION] as const,
}
