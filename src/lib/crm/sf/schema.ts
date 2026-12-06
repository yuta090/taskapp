/**
 * Salesforce（SF）の項目名と、TaskApp の CRM の表の列の対応（正本）。
 *
 * CSV の取り込み画面と fromSf.ts が読む。SF との同期（後の PR）も同じ表を使う。
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 *
 * - column は DB の取り込み（rpc_crm_import）が受ける行の鍵。参照は `*_ref`（uuid・sf_id・名前・メールのどれでも引ける）
 * - Task の WhatId / WhoId は、What.Type / Who.Type の列か、先頭の文字で何を指すかが変わるので、fromSf.ts が分けて送る
 *   （column は仮の `what_ref` / `who_ref`。`what_type` / `who_type` は送らない印だけの仮の名前）
 * - 日本語ラベルは、右の Inspector の表示名に合わせる
 * - 読み取り専用（DB が決める値・SF が決める値）は readOnly に持ち、取り込まない
 */

export const SF_OBJECT_NAMES = ['Account', 'Contact', 'Opportunity', 'Lead', 'Task'] as const
export type SfObjectName = (typeof SF_OBJECT_NAMES)[number]

export type SfFieldType = 'text' | 'number' | 'date' | 'datetime' | 'boolean' | 'ref'

export interface SfField {
  /** SF の項目名（CSV の見出し）。`Account.Name` のように関連をたどる名前もある */
  sf: string
  /** DB の取り込みに渡す行の鍵 */
  column: string
  label: string
  type: SfFieldType
}

export interface SfReadOnlyField {
  sf: string
  label: string
}

/** DB の p_match の値 */
export type ImportMatch = 'name' | 'email' | 'name_account' | 'subject_date'

export interface SfMatch {
  value: ImportMatch
  label: string
  /** この照合を使うのに、取り込み先に割り当てておく項目（SF 名） */
  requires: readonly string[]
}

export interface SfObjectSchema {
  sobject: SfObjectName
  /** 画面に出す名前（タブと同じ） */
  label: string
  table: string
  fields: readonly SfField[]
  readOnly: readonly SfReadOnlyField[]
  /** Id 列が無いときの既定の照合の方法 */
  match: SfMatch
}

const f = (sf: string, column: string, label: string, type: SfFieldType = 'text'): SfField => ({ sf, column, label, type })
const ro = (sf: string, label: string): SfReadOnlyField => ({ sf, label })

const ID = f('Id', 'id', 'Id')
const OWNER = f('OwnerId', 'owner_id', '担当')

/** どの種類にもある、DB・SF が決める値 */
const COMMON_READ_ONLY: readonly SfReadOnlyField[] = [
  ro('IsDeleted', '削除済み'),
  ro('CreatedDate', '作成日時'),
  ro('CreatedById', '作成者'),
  ro('LastModifiedDate', '更新日時'),
  ro('LastModifiedById', '更新者'),
  ro('SystemModstamp', 'システム更新日時'),
  ro('LastActivityDate', '最終活動日'),
]

const ACCOUNT: SfObjectSchema = {
  sobject: 'Account',
  label: '取引先',
  table: 'crm_accounts',
  fields: [
    ID,
    f('Name', 'name', '取引先名'),
    f('NameKana__c', 'name_kana', 'フリガナ'),
    f('Phone', 'phone', '電話'),
    OWNER,
    f('Type', 'type', '種別'),
    f('Industry', 'industry', '業種'),
    f('Rating', 'rating', '評価'),
    f('CorporateNumber__c', 'corporate_number', '法人番号'),
    f('Website', 'website', 'Web サイト'),
    f('AccountNumber', 'account_number', '取引先番号'),
    f('AccountSource', 'account_source', '取引先ソース'),
    f('AnnualRevenue', 'annual_revenue', '年間売上', 'number'),
    f('NumberOfEmployees', 'number_of_employees', '従業員数', 'number'),
    f('ParentId', 'parent_ref', '親取引先', 'ref'),
    f('Parent.Name', 'parent_ref', '親取引先名', 'ref'),
    f('BillingPostalCode', 'billing_postal_code', '郵便番号'),
    f('BillingState', 'billing_state', '都道府県'),
    f('BillingCity', 'billing_city', '市区町村'),
    f('BillingStreet', 'billing_street', '番地・建物'),
    f('BillingCountry', 'billing_country', '国'),
    f('Description', 'description', '説明'),
    f('ArchivedAt__c', 'archived_at', 'アーカイブ日時', 'datetime'),
  ],
  readOnly: [...COMMON_READ_ONLY],
  match: { value: 'name', label: '名前', requires: ['Name'] },
}

const CONTACT: SfObjectSchema = {
  sobject: 'Contact',
  label: '責任者',
  table: 'crm_contacts',
  fields: [
    ID,
    f('LastName', 'last_name', '姓'),
    f('FirstName', 'first_name', '名'),
    f('LastNameKana__c', 'last_name_kana', '姓（フリガナ）'),
    f('FirstNameKana__c', 'first_name_kana', '名（フリガナ）'),
    f('AccountId', 'account_ref', '取引先', 'ref'),
    f('Account.Name', 'account_ref', '取引先名', 'ref'),
    f('Title', 'title', '役職'),
    f('Department', 'department', '部署'),
    f('Email', 'email', 'メール'),
    f('Phone', 'phone', '電話'),
    f('MobilePhone', 'mobile_phone', '携帯'),
    OWNER,
    f('LeadSource', 'lead_source', 'リードソース'),
    f('Description', 'description', '説明'),
  ],
  readOnly: [ro('Name', '氏名'), ...COMMON_READ_ONLY],
  match: { value: 'email', label: 'メール', requires: ['Email'] },
}

const OPPORTUNITY: SfObjectSchema = {
  sobject: 'Opportunity',
  label: '商談',
  table: 'crm_opportunities',
  fields: [
    ID,
    f('Name', 'name', '商談名'),
    f('AccountId', 'account_ref', '取引先', 'ref'),
    f('Account.Name', 'account_ref', '取引先名', 'ref'),
    f('StageName', 'stage_name', 'フェーズ'),
    f('Amount', 'amount', '金額', 'number'),
    f('CloseDate', 'close_date', '完了予定日', 'date'),
    f('Probability', 'probability', '確度（%）', 'number'),
    f('ForecastCategoryName', 'forecast_category', '売上予測分類'),
    OWNER,
    f('Type', 'type', '種別'),
    f('LeadSource', 'lead_source', 'リードソース'),
    f('NextStep', 'next_step', '次のステップ'),
    f('Description', 'description', '説明'),
  ],
  readOnly: [ro('IsClosed', '完了'), ro('IsWon', '受注'), ...COMMON_READ_ONLY],
  match: { value: 'name_account', label: '名前＋取引先', requires: ['Name'] },
}

const LEAD: SfObjectSchema = {
  sobject: 'Lead',
  label: 'リード',
  table: 'crm_leads',
  fields: [
    ID,
    f('LastName', 'last_name', '姓'),
    f('FirstName', 'first_name', '名'),
    f('LastNameKana__c', 'last_name_kana', '姓（フリガナ）'),
    f('FirstNameKana__c', 'first_name_kana', '名（フリガナ）'),
    f('Company', 'company', '会社名'),
    f('CompanyKana__c', 'company_kana', '会社名（フリガナ）'),
    f('Title', 'title', '役職'),
    f('Email', 'email', 'メール'),
    f('Phone', 'phone', '電話'),
    f('MobilePhone', 'mobile_phone', '携帯'),
    f('Website', 'website', 'Web サイト'),
    f('Status', 'status', '状況'),
    OWNER,
    f('LeadSource', 'lead_source', 'リードソース'),
    f('Industry', 'industry', '業種'),
    f('Rating', 'rating', '評価'),
    f('AnnualRevenue', 'annual_revenue', '年間売上', 'number'),
    f('NumberOfEmployees', 'number_of_employees', '従業員数', 'number'),
    f('PostalCode', 'postal_code', '郵便番号'),
    f('State', 'state', '都道府県'),
    f('City', 'city', '市区町村'),
    f('Street', 'street', '番地・建物'),
    f('Country', 'country', '国'),
    f('Description', 'description', '説明'),
  ],
  readOnly: [
    ro('Name', '氏名'),
    ro('IsConverted', '取引開始済み'),
    ro('ConvertedDate', '取引開始日'),
    ro('ConvertedAccountId', '取引開始した取引先'),
    ro('ConvertedContactId', '取引開始した責任者'),
    ro('ConvertedOpportunityId', '取引開始した商談'),
    ...COMMON_READ_ONLY,
  ],
  match: { value: 'email', label: 'メール', requires: ['Email'] },
}

const TASK: SfObjectSchema = {
  sobject: 'Task',
  label: 'ToDo',
  table: 'crm_activities',
  fields: [
    ID,
    f('Subject', 'subject', '件名'),
    f('ActivityDate', 'activity_date', '期日', 'date'),
    f('Status', 'status', '状況'),
    f('Priority', 'priority', '優先度'),
    OWNER,
    f('WhatId', 'what_ref', '関連先（Id）', 'ref'),
    f('Account.Name', 'what_account_ref', '関連先の取引先名', 'ref'),
    f('Opportunity.Name', 'what_opportunity_ref', '関連先の商談名', 'ref'),
    f('What.Type', 'what_type', '関連先の種類（Account / Opportunity）'),
    f('WhoId', 'who_ref', '責任者・リード（Id）', 'ref'),
    f('Who.Type', 'who_type', '相手の種類（Contact / Lead）'),
    f('Who.Email', 'who_contact_ref', '責任者・リードのメール', 'ref'),
    f('Contact.Email', 'who_contact_ref', '責任者のメール（Contact）', 'ref'),
    f('Description', 'description', '説明'),
    f('TaskSubtype', 'task_subtype', '種類'),
    f('CallType', 'call_type', '通話の種類'),
    f('IsReminderSet', 'is_reminder_set', 'リマインダー', 'boolean'),
    f('ReminderDateTime', 'reminder_at', 'リマインダー日時', 'datetime'),
  ],
  readOnly: [
    ro('IsClosed', '完了'),
    ro('CompletedDateTime', '完了日時'),
    ro('AccountId', '取引先（関連先から決まります）'),
    ...COMMON_READ_ONLY,
  ],
  match: { value: 'subject_date', label: '件名＋期日＋関連先', requires: ['Subject'] },
}

export const SF_SCHEMAS: Readonly<Record<SfObjectName, SfObjectSchema>> = {
  Account: ACCOUNT,
  Contact: CONTACT,
  Opportunity: OPPORTUNITY,
  Lead: LEAD,
  Task: TASK,
}

/**
 * 商談の責任者（SF の OpportunityContactRole）の対応。
 *
 * CSV の取り込み（SF_OBJECT_NAMES・rpc_crm_import）には含めない。取り込みは後の PR。
 * そのため SfObjectName には足さず、別の定数で持つ。column は表の列名そのもの
 * （OpportunityId / ContactId は同じ space の uuid）。
 */
export interface SfRelatedObjectSchema {
  sobject: 'OpportunityContactRole'
  label: string
  table: string
  fields: readonly SfField[]
  readOnly: readonly SfReadOnlyField[]
}

export const OPPORTUNITY_CONTACT_ROLE_SCHEMA: SfRelatedObjectSchema = {
  sobject: 'OpportunityContactRole',
  label: '商談の責任者',
  table: 'crm_opportunity_contact_roles',
  fields: [
    ID,
    f('OpportunityId', 'opportunity_id', '商談', 'ref'),
    f('ContactId', 'contact_id', '責任者', 'ref'),
    f('Role', 'role', '役割'),
    f('IsPrimary', 'is_primary', '主', 'boolean'),
  ],
  readOnly: COMMON_READ_ONLY.filter((x) => x.sf !== 'LastActivityDate'),
}

/** CSV の書き出しで sf_id を出す列の見出し。カスタム項目の `SfId__c` と重ならないよう、末尾に __c を付けない専用名 */
export const TASKAPP_SF_ID_HEADER = 'TaskAppSfId'

export function isSfObjectName(value: unknown): value is SfObjectName {
  return typeof value === 'string' && (SF_OBJECT_NAMES as readonly string[]).includes(value)
}

const norm = (s: string) => s.trim().toLowerCase()

/** SF の項目名（大文字小文字・前後の空白は無視）から項目を引く */
export function findFieldBySfName(sobject: SfObjectName, name: string): SfField | undefined {
  const key = norm(name)
  return SF_SCHEMAS[sobject].fields.find((x) => norm(x.sf) === key)
}

/** 以前の日本語ラベル（ラベルを変えても、前の見出しの CSV が自動で割り当たるように残す。ラベルを変えたらここへ足す） */
const LEGACY_LABELS: Partial<Record<SfObjectName, Record<string, string>>> = {
  Task: { 責任者のメール: 'Who.Email' },
}

/** 日本語ラベル（前後の空白は無視。以前のラベルも）から項目を引く */
export function findFieldByLabel(sobject: SfObjectName, label: string): SfField | undefined {
  const key = label.trim()
  const fields = SF_SCHEMAS[sobject].fields
  const found = fields.find((x) => x.label === key)
  if (found) return found
  const legacy = LEGACY_LABELS[sobject]?.[key]
  return legacy ? fields.find((x) => x.sf === legacy) : undefined
}

/** 読み取り専用の項目を SF 名・日本語ラベルから引く（取り込まない一覧） */
export function findReadOnlyByName(sobject: SfObjectName, nameOrLabel: string): SfReadOnlyField | undefined {
  const key = norm(nameOrLabel)
  return SF_SCHEMAS[sobject].readOnly.find((x) => norm(x.sf) === key || norm(x.label) === key)
}

/**
 * 行動（SF の Event）の対応。表は ToDo と同じ crm_activities（sobject = 'Event'）。
 *
 * CSV の取り込み（SF_OBJECT_NAMES・rpc_crm_import）には含めない。取り込みは後の PR。
 * そのため SfObjectName には足さず、別の定数で持つ。column は表の列名そのもの。
 */
export interface SfEventSchema {
  sobject: 'Event'
  label: string
  table: string
  fields: readonly SfField[]
  readOnly: readonly SfReadOnlyField[]
}

export const EVENT_SCHEMA: SfEventSchema = {
  sobject: 'Event',
  label: '行動',
  table: 'crm_activities',
  fields: [
    ID,
    f('Subject', 'subject', '件名'),
    f('StartDateTime', 'start_at', '開始', 'datetime'),
    f('EndDateTime', 'end_at', '終了', 'datetime'),
    f('IsAllDayEvent', 'is_all_day', '終日', 'boolean'),
    f('Location', 'location', '場所'),
    OWNER,
    f('WhatId', 'what_ref', '関連先（Id）', 'ref'),
    f('WhoId', 'who_ref', '責任者・リード（Id）', 'ref'),
    f('Description', 'description', '説明'),
  ],
  readOnly: [ro('AccountId', '取引先（関連先から決まります）'), ...COMMON_READ_ONLY.filter((x) => x.sf !== 'LastActivityDate')],
}
