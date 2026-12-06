/**
 * crm_upsert の入力 1 件（SF の項目名のレコード）を、「どの列に何を書くか」の計画にする純関数。DB は触らない。
 *
 * - 使える項目は crmSf.ts（schema.ts の SF の項目名）だけ。読み取り専用の項目・知らない項目は 400。
 *   例外は `__c` で終わる独自の項目で、標準に無いものは custom_fields に入れる
 * - 値の型は厳しく見る（文字は文字だけ・数は数か数の文字・日付は YYYY-MM-DD・日時は ISO 8601）。
 *   時差の無い日時は日本時間（+09:00）として読む（Web の取り込み fromSf.ts と同じ決めごと）
 * - null は「空にする」。更新では列を空にし、作るときは呼び出し側が捨てる
 * - 参照（OwnerId・AccountId・ParentId・WhatId・WhoId）は、同じ space の行かどうかを DB で確かめる必要があるので、
 *   ここでは「要求」として返す。確かめるのは tools/crm.ts
 * - 入力の誤りは ToolUserError(400)。直し方が分かる日本語にする
 *
 * Web 側の変換（src/lib/crm/sf/fromSf.ts）とは、列の対応が同じであることをテストで見ている
 * （src/__tests__/lib/crm/sf/crmWriteParity.test.ts）。
 */
import { type CrmObjectName } from './crmSf.js';
export type CrmScalar = string | number | boolean | null;
/** 1 回に渡せる項目の数・1 つの文字の長さの上限 */
export declare const CRM_WRITE_MAX_KEYS = 100;
export declare const CRM_WRITE_MAX_STRING = 32000;
export type CrmRefTarget = 'owner' | 'account' | 'what' | 'who';
export interface CrmRefRequest {
    /** SF の項目名 */
    sf: string;
    target: CrmRefTarget;
    /** 書き込む列。what / who は 2 つの列のどちらかに入るので null（呼び出し側が行き先で決める） */
    column: string | null;
    /** uuid か SF の Id。null は参照を外す */
    value: string | null;
}
export interface CrmWritePlan {
    object: CrmObjectName;
    /** uuid の Id（小文字）。あれば更新（無ければ 404） */
    id?: string;
    /** uuid でない Id（15 / 18 文字の SF の Id）。同じ space の sf_id で探し、無ければ作る */
    sfIdKey?: string;
    /** 直接書く列。値は型を直してある */
    columns: Record<string, CrmScalar>;
    refs: CrmRefRequest[];
    /** 独自の項目（__c）。null はその項目を消す印 */
    customFields: Record<string, CrmScalar>;
}
/**
 * レコード 1 件を計画にする。object は Account / Contact / Opportunity / Lead / Task。
 * record は SF の項目名 → スカラー（文字・数・真偽・null）。
 */
export declare function planCrmWrite(object: string, record: Readonly<Record<string, CrmScalar>>): CrmWritePlan;
//# sourceMappingURL=crmWrite.d.ts.map