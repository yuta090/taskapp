/**
 * CRM（営業データ）の第2層の認可。
 *
 * 第1層（authorize → DB の mcp_authorize）は「鍵 × space × 役割」までしか見ない。CRM の道具は service role で
 * 表を読むので RLS が効かない。そこで CRM の道具は、第1層（checkAuth）のあとに **必ずこの関数** を通す。
 * DB の crm_authorize が、鍵の「営業データを扱う」の印・鍵の持ち主・今も社内か・その space の CRM のチェックを確かめる。
 *
 * 断った理由は、呼んだ人に見せてよい決まった日本語にする（DB の中身は出さない）。
 */
import type { AuthContext } from './authorize.js';
export type CrmAction = 'read' | 'write';
/** crm_authorize が返す reason（短い英語の符号）を、呼んだ人に見せる日本語にする */
export declare function crmDenyMessage(reason: string, action: CrmAction): string;
/**
 * 鍵の持ち主が、その space の CRM を action（read / write）できるかを DB で確かめる。できなければ ToolUserError(403)。
 * ctx.userId が空の鍵（持ち主のいない古い鍵）は、DB を呼ぶ前に「鍵を作り直してください」で断る。
 */
export declare function assertCrmAccess(ctx: AuthContext, spaceId: string, action: CrmAction): Promise<void>;
//# sourceMappingURL=crmAccess.d.ts.map