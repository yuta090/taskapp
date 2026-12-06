/**
 * 営業データ（CRM）の書き込みの回数の上限。鍵ごとに 1 分に 60 回まで。
 * crm_upsert・crm_convert_lead・crm_delete（確定のとき）の合計で数える。数えるのは DB（crm_consume_write_quota）なので、
 * サーバーが複数あっても数が合う。上限を超えたら、待つ秒数つきの日本語で断る。
 */
import type { AuthContext } from './authorize.js';
export declare const CRM_WRITE_LIMIT_PER_MINUTE = 60;
/** 書き込みの枠を 1 回分使う。使い切っていたら ToolUserError(429) */
export declare function consumeCrmWriteQuota(ctx: Pick<AuthContext, 'keyId'>): Promise<void>;
//# sourceMappingURL=crmWriteQuota.d.ts.map