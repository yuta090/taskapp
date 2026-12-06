/**
 * crm_query の入力を、DB に投げる前の「問い合わせの計画」にする純関数。
 *
 * SOQL（SF の問い合わせ文）は解釈しない。決まった形（項目・条件・並び・件数・続きの印）だけを受け、
 * - 使えるのは crmSf.ts の項目（schema.ts にある SF の項目名）だけ
 * - 条件は AND でつなぐ。演算子は決まったものだけ。値は項目の型に合うものだけ
 * - 並べる・絞れるのは、表の列が 1 つに決まる項目だけ（WhatId / WhoId は表示だけ）
 * に絞る。space の絞り込みと CRM の権限は呼び出し側（tools/crm.ts）が必ず付ける。
 * 入力の誤りは ToolUserError(400) で、直し方が分かる日本語にする。
 */
import { type CrmObjectName } from './crmSf.js';
export declare const CRM_OPERATORS: readonly ["=", "!=", "<", "<=", ">", ">=", "LIKE"];
export type CrmOperator = (typeof CRM_OPERATORS)[number];
export declare const CRM_QUERY_DEFAULT_LIMIT = 50;
export declare const CRM_QUERY_MAX_LIMIT = 200;
export declare const CRM_QUERY_MAX_CONDITIONS = 10;
export declare const CRM_QUERY_MAX_FIELDS = 60;
export type CrmConditionValue = string | number | boolean | null;
export interface CrmCondition {
    field: string;
    operator: string;
    value: CrmConditionValue;
}
export interface CrmQueryInput {
    object: string;
    fields?: string[];
    conditions?: CrmCondition[];
    order?: string;
    limit?: number;
    cursor?: string;
}
export type CrmFilterOp = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'ilike' | 'is_null' | 'not_null';
export interface CrmFilter {
    column: string;
    op: CrmFilterOp;
    value?: string | number | boolean;
}
export interface CrmQueryPlan {
    object: CrmObjectName;
    table: string;
    /** 返す SF の項目名（Id を必ず含む）。定義のあるカスタム項目を頼まれたときは、その API 名も入る */
    fields: string[];
    /** fields のうち、カスタム項目（custom_fields から読む）のもの */
    customFields: string[];
    /** 表から読む列 */
    columns: string[];
    filters: CrmFilter[];
    order: {
        column: string;
        ascending: boolean;
    }[];
    limit: number;
    offset: number;
    /** 続きの印を作る・確かめるための、問い合わせの指紋（件数は含めない） */
    signature: string;
}
/** 続きの印: 開始位置と、問い合わせの指紋。別の問い合わせの印を使い回すと 400 */
export declare function encodeCursor(offset: number, signature: string): string;
export declare function decodeCursor(cursor: string, signature: string): number;
/**
 * 入力に出てくる、標準の項目に無い名前（fields・条件・並び順）。カスタム項目かもしれないので、
 * 定義を DB で確かめる必要があるかを呼び出し側が決めるのに使う（標準の項目だけなら定義は読まない）
 */
export declare function nonStandardFieldNames(input: CrmQueryInput): string[];
/**
 * crm_query の入力から、問い合わせの計画を作る。spaceId は続きの印の指紋にだけ使う（絞り込みは呼び出し側）。
 * customNames は、この space・この種類で定義されているカスタム項目の API 名（呼び出し側が DB から読む）。
 * fields には書けるが、条件・並び順には使えない（custom_fields は 1 つの JSON で、表の列ではないため）
 */
export declare function planCrmQuery(spaceId: string, input: CrmQueryInput, customNames?: readonly string[]): CrmQueryPlan;
//# sourceMappingURL=crmQuery.d.ts.map