/**
 * 営業データ（CRM）を 1 件消す 2 段階（下見 → 確定）。本体は DB の crm_dry_run_delete / crm_confirm_delete。
 *
 * タスクの mcp_dry_run_delete / mcp_confirm_delete とは別の関数・別のトークンの種類（action='crm_delete'）。
 * 取り違えて、タスクの確認トークンで営業データが消えたり、その逆が起きたりしない。
 * 権限（書ける人か・取引先 / 商談 / リードは「付けられる人」か）は DB が下見と確定の両方で確かめる。
 * 断りの理由は、呼んだ人に見せてよい決まった日本語（ToolUserError）にする。
 */
import type { AuthContext } from './authorize.js';
import type { CrmObjectName } from '../lib/crmSf.js';
export interface CrmDryRunDeleteResult {
    object: string;
    id: string;
    /** 画面に出す名前（取引先名・件名など）。消す前に「これで合っているか」を見せるため */
    label: string;
    confirmToken: string;
    expiresInSeconds: number;
}
export interface CrmConfirmDeleteResult {
    deletedCount: number;
    object: string;
    id: string;
}
/** 消す前の下見。何も消さず、確認トークン（5 分有効・1 回だけ使える）を返す */
export declare function dryRunCrmDelete(params: {
    ctx: Pick<AuthContext, 'keyId' | 'userId'>;
    spaceId: string;
    object: CrmObjectName;
    id: string;
}): Promise<CrmDryRunDeleteResult>;
/** 下見のトークンで、実際に 1 件消す。紐づく行があって消せないとき、トークンは使われずに残る */
export declare function confirmCrmDelete(params: {
    ctx: Pick<AuthContext, 'keyId' | 'userId'>;
    confirmToken: string;
    /** 消すつもりの space と種類。下見したものと違えば、消さずに断る（範囲の外の space で確定させない） */
    spaceId: string;
    object: CrmObjectName;
    /** 消すつもりの行の id。下見した行と違えば、消さずに断る（トークンの取り違えの防止） */
    id: string;
}): Promise<CrmConfirmDeleteResult>;
//# sourceMappingURL=crmDelete.d.ts.map