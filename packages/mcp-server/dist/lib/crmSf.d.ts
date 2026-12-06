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
export declare const CRM_OBJECT_NAMES: readonly ["Account", "Contact", "Opportunity", "Lead", "Task"];
export type CrmObjectName = (typeof CRM_OBJECT_NAMES)[number];
export type CrmFieldType = 'text' | 'number' | 'date' | 'datetime' | 'boolean' | 'ref';
export interface CrmFieldSpec {
    /** SF の項目名 */
    sf: string;
    label: string;
    type: CrmFieldType;
    /** 値を読む表の列。ふつうは 1 つ。Task の WhatId / WhoId だけ 2 つ（先に入っているほう） */
    columns: readonly string[];
    /** DB が決める値・SF が決める値（書き込めない） */
    readOnly: boolean;
}
export interface CrmObjectSpec {
    label: string;
    table: string;
    fields: readonly CrmFieldSpec[];
}
export declare const CRM_OBJECTS: Readonly<Record<CrmObjectName, CrmObjectSpec>>;
export declare function isCrmObjectName(value: unknown): value is CrmObjectName;
/** SF の項目名から項目を引く（大文字小文字は区別する） */
export declare function findCrmField(object: CrmObjectName, sf: string): CrmFieldSpec | undefined;
export interface SfRecord {
    attributes: {
        type: CrmObjectName;
    };
    [field: string]: unknown;
}
/** 表の 1 つの値を、SF の項目の型に合わせる */
export declare function toSfValue(type: CrmFieldType, value: unknown): unknown;
/**
 * 表の 1 行を SF の形のレコードにする。row は PostgREST が返す行（列名は DB の列名）。
 * 行に無い列は出さない。sf_id は SfId__c・custom_fields は最上位に足す（標準の項目名と重なるものは足さない）。
 */
export declare function toSfRecord(object: CrmObjectName, row: Readonly<Record<string, unknown>>): SfRecord;
//# sourceMappingURL=crmSf.d.ts.map