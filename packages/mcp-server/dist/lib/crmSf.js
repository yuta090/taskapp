/**
 * CRM（SF 形式）の項目の対応と、表の 1 行を SF の形のレコードにする変換。MCP の crm_describe / crm_query が使う。
 *
 * **正本は `src/lib/crm/sf/schema.ts` と `src/lib/crm/sf/toSf.ts`**（Web 側）。このパッケージは単体でビルドするので
 * Web 側のファイルを読み込めず、項目の表と変換をここに写している（specLink.ts・appLinks.ts と同じ事情）。
 * **どちらかだけ変えると、画面と CLI で項目名や値の形が食い違う**ので、変えるときは両方そろえること
 * （項目の表と変換結果が揃っているかは `src/__tests__/lib/crm/sf/toSfParity.test.ts` が見る）。
 *
 * - 日付（date）は `YYYY-MM-DD`、日時（datetime）は ISO 8601 の UTC。日付に toISOString は使わない
 * - 参照（`*_ref`）は表の実際の列（`*_id`）で持つ。WhatId / WhoId だけ 2 つの列のうち入っているほうを採る
 * - 関連をたどる名前（Parent.Name など）は持たない
 */
export const CRM_OBJECT_NAMES = ['Account', 'Contact', 'Opportunity', 'Lead', 'Task'];
export const CRM_OBJECTS = {
    Account: {
        label: '取引先',
        table: 'crm_accounts',
        fields: [
            { sf: 'Id', label: 'Id', type: 'ref', columns: ['id'], readOnly: false },
            { sf: 'Name', label: '取引先名', type: 'text', columns: ['name'], readOnly: false },
            { sf: 'NameKana__c', label: 'フリガナ', type: 'text', columns: ['name_kana'], readOnly: false },
            { sf: 'Phone', label: '電話', type: 'text', columns: ['phone'], readOnly: false },
            { sf: 'OwnerId', label: '担当', type: 'ref', columns: ['owner_id'], readOnly: false },
            { sf: 'Type', label: '種別', type: 'text', columns: ['type'], readOnly: false },
            { sf: 'Industry', label: '業種', type: 'text', columns: ['industry'], readOnly: false },
            { sf: 'Rating', label: '評価', type: 'text', columns: ['rating'], readOnly: false },
            { sf: 'CorporateNumber__c', label: '法人番号', type: 'text', columns: ['corporate_number'], readOnly: false },
            { sf: 'Website', label: 'Web サイト', type: 'text', columns: ['website'], readOnly: false },
            { sf: 'AccountNumber', label: '取引先番号', type: 'text', columns: ['account_number'], readOnly: false },
            { sf: 'AccountSource', label: '取引先ソース', type: 'text', columns: ['account_source'], readOnly: false },
            { sf: 'AnnualRevenue', label: '年間売上', type: 'number', columns: ['annual_revenue'], readOnly: false },
            { sf: 'NumberOfEmployees', label: '従業員数', type: 'number', columns: ['number_of_employees'], readOnly: false },
            { sf: 'ParentId', label: '親取引先', type: 'ref', columns: ['parent_id'], readOnly: false },
            { sf: 'BillingPostalCode', label: '郵便番号', type: 'text', columns: ['billing_postal_code'], readOnly: false },
            { sf: 'BillingState', label: '都道府県', type: 'text', columns: ['billing_state'], readOnly: false },
            { sf: 'BillingCity', label: '市区町村', type: 'text', columns: ['billing_city'], readOnly: false },
            { sf: 'BillingStreet', label: '番地・建物', type: 'text', columns: ['billing_street'], readOnly: false },
            { sf: 'BillingCountry', label: '国', type: 'text', columns: ['billing_country'], readOnly: false },
            { sf: 'Description', label: '説明', type: 'text', columns: ['description'], readOnly: false },
            { sf: 'ArchivedAt__c', label: 'アーカイブ日時', type: 'datetime', columns: ['archived_at'], readOnly: false },
            { sf: 'CreatedDate', label: '作成日時', type: 'datetime', columns: ['created_at'], readOnly: true },
            { sf: 'CreatedById', label: '作成者', type: 'ref', columns: ['created_by'], readOnly: true },
            { sf: 'LastModifiedDate', label: '更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
            { sf: 'LastModifiedById', label: '更新者', type: 'ref', columns: ['updated_by'], readOnly: true },
            { sf: 'SystemModstamp', label: 'システム更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
        ],
    },
    Contact: {
        label: '責任者',
        table: 'crm_contacts',
        fields: [
            { sf: 'Id', label: 'Id', type: 'ref', columns: ['id'], readOnly: false },
            { sf: 'LastName', label: '姓', type: 'text', columns: ['last_name'], readOnly: false },
            { sf: 'FirstName', label: '名', type: 'text', columns: ['first_name'], readOnly: false },
            { sf: 'LastNameKana__c', label: '姓（フリガナ）', type: 'text', columns: ['last_name_kana'], readOnly: false },
            { sf: 'FirstNameKana__c', label: '名（フリガナ）', type: 'text', columns: ['first_name_kana'], readOnly: false },
            { sf: 'AccountId', label: '取引先', type: 'ref', columns: ['account_id'], readOnly: false },
            { sf: 'Title', label: '役職', type: 'text', columns: ['title'], readOnly: false },
            { sf: 'Department', label: '部署', type: 'text', columns: ['department'], readOnly: false },
            { sf: 'Email', label: 'メール', type: 'text', columns: ['email'], readOnly: false },
            { sf: 'Phone', label: '電話', type: 'text', columns: ['phone'], readOnly: false },
            { sf: 'MobilePhone', label: '携帯', type: 'text', columns: ['mobile_phone'], readOnly: false },
            { sf: 'OwnerId', label: '担当', type: 'ref', columns: ['owner_id'], readOnly: false },
            { sf: 'LeadSource', label: 'リードソース', type: 'text', columns: ['lead_source'], readOnly: false },
            { sf: 'Description', label: '説明', type: 'text', columns: ['description'], readOnly: false },
            { sf: 'Name', label: '氏名', type: 'text', columns: ['name'], readOnly: true },
            { sf: 'CreatedDate', label: '作成日時', type: 'datetime', columns: ['created_at'], readOnly: true },
            { sf: 'CreatedById', label: '作成者', type: 'ref', columns: ['created_by'], readOnly: true },
            { sf: 'LastModifiedDate', label: '更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
            { sf: 'LastModifiedById', label: '更新者', type: 'ref', columns: ['updated_by'], readOnly: true },
            { sf: 'SystemModstamp', label: 'システム更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
        ],
    },
    Opportunity: {
        label: '商談',
        table: 'crm_opportunities',
        fields: [
            { sf: 'Id', label: 'Id', type: 'ref', columns: ['id'], readOnly: false },
            { sf: 'Name', label: '商談名', type: 'text', columns: ['name'], readOnly: false },
            { sf: 'AccountId', label: '取引先', type: 'ref', columns: ['account_id'], readOnly: false },
            { sf: 'StageName', label: 'フェーズ', type: 'text', columns: ['stage_name'], readOnly: false },
            { sf: 'Amount', label: '金額', type: 'number', columns: ['amount'], readOnly: false },
            { sf: 'CloseDate', label: '完了予定日', type: 'date', columns: ['close_date'], readOnly: false },
            { sf: 'Probability', label: '確度（%）', type: 'number', columns: ['probability'], readOnly: false },
            { sf: 'ForecastCategoryName', label: '売上予測分類', type: 'text', columns: ['forecast_category'], readOnly: false },
            { sf: 'OwnerId', label: '担当', type: 'ref', columns: ['owner_id'], readOnly: false },
            { sf: 'Type', label: '種別', type: 'text', columns: ['type'], readOnly: false },
            { sf: 'LeadSource', label: 'リードソース', type: 'text', columns: ['lead_source'], readOnly: false },
            { sf: 'NextStep', label: '次のステップ', type: 'text', columns: ['next_step'], readOnly: false },
            { sf: 'Description', label: '説明', type: 'text', columns: ['description'], readOnly: false },
            { sf: 'IsClosed', label: '完了', type: 'boolean', columns: ['is_closed'], readOnly: true },
            { sf: 'IsWon', label: '受注', type: 'boolean', columns: ['is_won'], readOnly: true },
            { sf: 'CreatedDate', label: '作成日時', type: 'datetime', columns: ['created_at'], readOnly: true },
            { sf: 'CreatedById', label: '作成者', type: 'ref', columns: ['created_by'], readOnly: true },
            { sf: 'LastModifiedDate', label: '更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
            { sf: 'LastModifiedById', label: '更新者', type: 'ref', columns: ['updated_by'], readOnly: true },
            { sf: 'SystemModstamp', label: 'システム更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
        ],
    },
    Lead: {
        label: 'リード',
        table: 'crm_leads',
        fields: [
            { sf: 'Id', label: 'Id', type: 'ref', columns: ['id'], readOnly: false },
            { sf: 'LastName', label: '姓', type: 'text', columns: ['last_name'], readOnly: false },
            { sf: 'FirstName', label: '名', type: 'text', columns: ['first_name'], readOnly: false },
            { sf: 'LastNameKana__c', label: '姓（フリガナ）', type: 'text', columns: ['last_name_kana'], readOnly: false },
            { sf: 'FirstNameKana__c', label: '名（フリガナ）', type: 'text', columns: ['first_name_kana'], readOnly: false },
            { sf: 'Company', label: '会社名', type: 'text', columns: ['company'], readOnly: false },
            { sf: 'CompanyKana__c', label: '会社名（フリガナ）', type: 'text', columns: ['company_kana'], readOnly: false },
            { sf: 'Title', label: '役職', type: 'text', columns: ['title'], readOnly: false },
            { sf: 'Email', label: 'メール', type: 'text', columns: ['email'], readOnly: false },
            { sf: 'Phone', label: '電話', type: 'text', columns: ['phone'], readOnly: false },
            { sf: 'MobilePhone', label: '携帯', type: 'text', columns: ['mobile_phone'], readOnly: false },
            { sf: 'Website', label: 'Web サイト', type: 'text', columns: ['website'], readOnly: false },
            { sf: 'Status', label: '状況', type: 'text', columns: ['status'], readOnly: false },
            { sf: 'OwnerId', label: '担当', type: 'ref', columns: ['owner_id'], readOnly: false },
            { sf: 'LeadSource', label: 'リードソース', type: 'text', columns: ['lead_source'], readOnly: false },
            { sf: 'Industry', label: '業種', type: 'text', columns: ['industry'], readOnly: false },
            { sf: 'Rating', label: '評価', type: 'text', columns: ['rating'], readOnly: false },
            { sf: 'AnnualRevenue', label: '年間売上', type: 'number', columns: ['annual_revenue'], readOnly: false },
            { sf: 'NumberOfEmployees', label: '従業員数', type: 'number', columns: ['number_of_employees'], readOnly: false },
            { sf: 'PostalCode', label: '郵便番号', type: 'text', columns: ['postal_code'], readOnly: false },
            { sf: 'State', label: '都道府県', type: 'text', columns: ['state'], readOnly: false },
            { sf: 'City', label: '市区町村', type: 'text', columns: ['city'], readOnly: false },
            { sf: 'Street', label: '番地・建物', type: 'text', columns: ['street'], readOnly: false },
            { sf: 'Country', label: '国', type: 'text', columns: ['country'], readOnly: false },
            { sf: 'Description', label: '説明', type: 'text', columns: ['description'], readOnly: false },
            { sf: 'Name', label: '氏名', type: 'text', columns: ['name'], readOnly: true },
            { sf: 'IsConverted', label: '取引開始済み', type: 'boolean', columns: ['is_converted'], readOnly: true },
            { sf: 'ConvertedDate', label: '取引開始日', type: 'date', columns: ['converted_date'], readOnly: true },
            { sf: 'ConvertedAccountId', label: '取引開始した取引先', type: 'ref', columns: ['converted_account_id'], readOnly: true },
            { sf: 'ConvertedContactId', label: '取引開始した責任者', type: 'ref', columns: ['converted_contact_id'], readOnly: true },
            { sf: 'ConvertedOpportunityId', label: '取引開始した商談', type: 'ref', columns: ['converted_opportunity_id'], readOnly: true },
            { sf: 'CreatedDate', label: '作成日時', type: 'datetime', columns: ['created_at'], readOnly: true },
            { sf: 'CreatedById', label: '作成者', type: 'ref', columns: ['created_by'], readOnly: true },
            { sf: 'LastModifiedDate', label: '更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
            { sf: 'LastModifiedById', label: '更新者', type: 'ref', columns: ['updated_by'], readOnly: true },
            { sf: 'SystemModstamp', label: 'システム更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
        ],
    },
    Task: {
        label: 'ToDo',
        table: 'crm_activities',
        fields: [
            { sf: 'Id', label: 'Id', type: 'ref', columns: ['id'], readOnly: false },
            { sf: 'Subject', label: '件名', type: 'text', columns: ['subject'], readOnly: false },
            { sf: 'ActivityDate', label: '期日', type: 'date', columns: ['activity_date'], readOnly: false },
            { sf: 'Status', label: '状況', type: 'text', columns: ['status'], readOnly: false },
            { sf: 'Priority', label: '優先度', type: 'text', columns: ['priority'], readOnly: false },
            { sf: 'OwnerId', label: '担当', type: 'ref', columns: ['owner_id'], readOnly: false },
            { sf: 'WhatId', label: '関連先（Id）', type: 'ref', columns: ['what_opportunity_id', 'what_account_id'], readOnly: false },
            { sf: 'WhoId', label: '責任者・リード（Id）', type: 'ref', columns: ['who_contact_id', 'who_lead_id'], readOnly: false },
            { sf: 'Description', label: '説明', type: 'text', columns: ['description'], readOnly: false },
            { sf: 'TaskSubtype', label: '種類', type: 'text', columns: ['task_subtype'], readOnly: false },
            { sf: 'CallType', label: '通話の種類', type: 'text', columns: ['call_type'], readOnly: false },
            { sf: 'IsReminderSet', label: 'リマインダー', type: 'boolean', columns: ['is_reminder_set'], readOnly: false },
            { sf: 'ReminderDateTime', label: 'リマインダー日時', type: 'datetime', columns: ['reminder_at'], readOnly: false },
            { sf: 'IsClosed', label: '完了', type: 'boolean', columns: ['is_closed'], readOnly: true },
            { sf: 'CompletedDateTime', label: '完了日時', type: 'datetime', columns: ['completed_at'], readOnly: true },
            { sf: 'AccountId', label: '取引先（関連先から決まります）', type: 'ref', columns: ['account_id'], readOnly: true },
            { sf: 'CreatedDate', label: '作成日時', type: 'datetime', columns: ['created_at'], readOnly: true },
            { sf: 'CreatedById', label: '作成者', type: 'ref', columns: ['created_by'], readOnly: true },
            { sf: 'LastModifiedDate', label: '更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
            { sf: 'LastModifiedById', label: '更新者', type: 'ref', columns: ['updated_by'], readOnly: true },
            { sf: 'SystemModstamp', label: 'システム更新日時', type: 'datetime', columns: ['updated_at'], readOnly: true },
        ],
    },
};
export function isCrmObjectName(value) {
    return typeof value === 'string' && CRM_OBJECT_NAMES.includes(value);
}
/** SF の項目名から項目を引く（大文字小文字は区別する） */
export function findCrmField(object, sf) {
    return CRM_OBJECTS[object].fields.find((f) => f.sf === sf);
}
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})/;
const pad2 = (n) => String(n).padStart(2, '0');
function toDateString(value) {
    if (value === null || value === undefined)
        return null;
    if (typeof value === 'string') {
        const m = YMD_RE.exec(value);
        return m ? `${m[1]}-${m[2]}-${m[3]}` : value;
    }
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
    }
    return value;
}
function toDatetimeString(value) {
    if (value === null || value === undefined)
        return null;
    if (typeof value === 'string' || value instanceof Date) {
        const d = new Date(value);
        // 日時は UTC の ISO 8601 にそろえる（日付ではないので toISOString を使ってよい）
        return Number.isNaN(d.getTime()) ? value : d.toISOString();
    }
    return value;
}
function toNumber(value) {
    if (value === null || value === undefined)
        return null;
    if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value);
        return Number.isFinite(n) ? n : value;
    }
    return value;
}
/** 表の 1 つの値を、SF の項目の型に合わせる */
export function toSfValue(type, value) {
    switch (type) {
        case 'date':
            return toDateString(value);
        case 'datetime':
            return toDatetimeString(value);
        case 'number':
            return toNumber(value);
        default:
            return value === undefined ? null : value;
    }
}
const hasValue = (v) => v !== null && v !== undefined;
/**
 * 表の 1 行を SF の形のレコードにする。row は PostgREST が返す行（列名は DB の列名）。
 * 行に無い列は出さない。sf_id は SfId__c・custom_fields は最上位に足す（標準の項目名と重なるものは足さない）。
 */
export function toSfRecord(object, row) {
    const record = { attributes: { type: object } };
    const taken = new Set(['attributes']);
    for (const spec of CRM_OBJECTS[object].fields) {
        taken.add(spec.sf.toLowerCase());
        const present = spec.columns.filter((c) => c in row);
        if (present.length === 0)
            continue;
        const found = present.find((c) => hasValue(row[c]));
        record[spec.sf] = toSfValue(spec.type, found ? row[found] : null);
    }
    if (typeof row.sf_id === 'string' && row.sf_id !== '')
        record.SfId__c = row.sf_id;
    const custom = row.custom_fields;
    if (custom && typeof custom === 'object' && !Array.isArray(custom)) {
        for (const [key, value] of Object.entries(custom)) {
            if (taken.has(key.toLowerCase()) || key in record)
                continue;
            record[key] = value;
        }
    }
    return record;
}
//# sourceMappingURL=crmSf.js.map