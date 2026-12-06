import { z } from 'zod';
import { getSupabaseClient } from '../supabase/client.js';
import { getAuthContext } from '../config.js';
import { logUsage } from '../auth/authorize.js';
import { checkAuth } from '../auth/helpers.js';
import { assertCrmAccess } from '../auth/crmAccess.js';
import { ToolUserError } from '../errors.js';
import { hideDbError } from '../lib/dbErrors.js';
import { actionNotAllowedReason } from '../lib/authReasonLabels.js';
import { CRM_OBJECTS, CRM_OBJECT_NAMES, isCrmObjectName, toSfRecord, } from '../lib/crmSf.js';
import { CRM_OPERATORS, CRM_QUERY_DEFAULT_LIMIT, CRM_QUERY_MAX_CONDITIONS, CRM_QUERY_MAX_LIMIT, encodeCursor, planCrmQuery, } from '../lib/crmQuery.js';
/**
 * 営業データ（CRM）を SF（Salesforce）の形で読む道具。読むだけ（書く道具は PR11）。
 *
 * 認可は 2 段。checkAuth（鍵 × space × 役割）のあとに、必ず assertCrmAccess（DB の crm_authorize。
 * 鍵の「営業データを扱う」の印・持ち主・今も社内か・その space の CRM のチェック）を通す。
 * 表は service role で読むので RLS が効かない。行は必ず space_id で絞る。
 * SOQL は解釈しない。入力は決まった形（項目・条件・並び・件数・続きの印）だけで、レコードや ID の配列は受けない。
 * 項目名は schema.ts にある SF の名前だけ（packages/mcp-server/src/lib/crmSf.ts に写してある）。
 */
const objectDescription = `種類（${CRM_OBJECT_NAMES.join(' / ')}）。Task は ToDo`;
// ---------------------------------------------------------------------------
// crm_describe
// ---------------------------------------------------------------------------
export const crmDescribeSchema = z.object({
    spaceId: z.string().describe('プロジェクトID（必須）'),
    object: z.string().optional().describe(`種類を 1 つに絞る（${CRM_OBJECT_NAMES.join(' / ')}）。省略すると全部`),
});
export async function crmDescribe(input) {
    const { ctx } = await checkAuth(input.spaceId, 'read', 'crm_describe', 'crm');
    await assertCrmAccess(ctx, input.spaceId, 'read');
    let names = CRM_OBJECT_NAMES;
    if (input.object !== undefined) {
        if (!isCrmObjectName(input.object)) {
            throw new ToolUserError(`object は ${CRM_OBJECT_NAMES.join(' / ')} のどれかにしてください`, 400);
        }
        names = [input.object];
    }
    return {
        objects: names.map((name) => ({
            name,
            label: CRM_OBJECTS[name].label,
            fields: CRM_OBJECTS[name].fields.map((f) => ({
                name: f.sf,
                label: f.label,
                type: f.type,
                readOnly: f.readOnly,
                // 条件・並び順に使えるのは、表の列が 1 つに決まる項目だけ
                filterable: f.columns.length === 1,
            })),
        })),
        operators: [...CRM_OPERATORS],
        query: {
            defaultLimit: CRM_QUERY_DEFAULT_LIMIT,
            maxLimit: CRM_QUERY_MAX_LIMIT,
            maxConditions: CRM_QUERY_MAX_CONDITIONS,
            note: 'SOQL は使えません。fields・conditions・order・limit・cursor で指定します。条件は AND でつなぎます',
        },
    };
}
// ---------------------------------------------------------------------------
// crm_query
// ---------------------------------------------------------------------------
const conditionSchema = z.object({
    field: z.string(),
    operator: z.string(),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
});
export const crmQuerySchema = z.object({
    spaceId: z.string().describe('プロジェクトID（必須）'),
    object: z.string().describe(objectDescription),
    fields: z
        .array(z.string())
        .optional()
        .describe('返す項目（SF の項目名）。省略すると全項目。Id は必ず返す。使える項目は crm_describe で確かめる'),
    conditions: z
        .array(conditionSchema)
        .optional()
        .describe(`絞り込み条件（AND）。各条件は { field: SFの項目名, operator: ${CRM_OPERATORS.join(' ')}, value: 値 }。` +
        'LIKE は文字の項目だけ（% が使える・大文字小文字は区別しない）。value に null を渡すと = は空・!= は空でない。日付は 2026-10-05・日時は 2026-10-05T09:00:00Z'),
    order: z.string().optional().describe('並び順。「項目名」または「項目名 desc」。省略すると更新が新しい順'),
    limit: z.number().optional().describe(`件数（1〜${CRM_QUERY_MAX_LIMIT}、省略すると ${CRM_QUERY_DEFAULT_LIMIT}）`),
    cursor: z.string().optional().describe('続きの印。前の結果の nextCursor をそのまま渡す（同じ検索のときだけ使える）'),
});
export async function crmQuery(input) {
    const { ctx } = await checkAuth(input.spaceId, 'read', 'crm_query', 'crm');
    await assertCrmAccess(ctx, input.spaceId, 'read');
    const plan = planCrmQuery(input.spaceId, input);
    const supabase = getSupabaseClient();
    // 行は必ず space_id で絞る（service role は RLS を通らない）
    let query = supabase.from(plan.table).select(plan.columns.join(',')).eq('space_id', input.spaceId);
    // 活動の表は ToDo（Task）と行事（Event）が同居している
    if (plan.object === 'Task')
        query = query.eq('sobject', 'Task');
    for (const f of plan.filters) {
        switch (f.op) {
            case 'eq':
                query = query.eq(f.column, f.value);
                break;
            case 'neq':
                query = query.neq(f.column, f.value);
                break;
            case 'lt':
                query = query.lt(f.column, f.value);
                break;
            case 'lte':
                query = query.lte(f.column, f.value);
                break;
            case 'gt':
                query = query.gt(f.column, f.value);
                break;
            case 'gte':
                query = query.gte(f.column, f.value);
                break;
            case 'ilike':
                query = query.ilike(f.column, f.value);
                break;
            case 'is_null':
                query = query.is(f.column, null);
                break;
            case 'not_null':
                query = query.not(f.column, 'is', null);
                break;
        }
    }
    for (const o of plan.order)
        query = query.order(o.column, { ascending: o.ascending });
    // 1 件多く読んで、続きがあるかを知る
    const { data, error } = await query.range(plan.offset, plan.offset + plan.limit);
    if (error)
        throw hideDbError(error, 'crm_query', '営業データの取得に失敗しました');
    const rows = (data ?? []);
    const hasMore = rows.length > plan.limit;
    const wanted = new Set(plan.fields);
    const records = rows.slice(0, plan.limit).map((row) => {
        const record = toSfRecord(plan.object, row);
        // 同じ列から複数の項目が決まる（更新日時と SystemModstamp など）ので、頼まれた項目だけに絞る
        for (const key of Object.keys(record)) {
            if (key !== 'attributes' && !wanted.has(key))
                delete record[key];
        }
        return record;
    });
    return {
        object: plan.object,
        totalSize: records.length,
        done: !hasMore,
        ...(hasMore ? { nextCursor: encodeCursor(plan.offset + plan.limit, plan.signature) } : {}),
        records,
    };
}
// ---------------------------------------------------------------------------
// crm_list_spaces
// ---------------------------------------------------------------------------
export const crmListSpacesSchema = z.object({});
/** 範囲の指定が無い鍵（CLI の鍵など）で、持ち主の CRM のチェックから候補を拾う上限 */
const CRM_LIST_SPACES_CANDIDATE_LIMIT = 100;
/**
 * この鍵で営業データを読める space の id と名前。外の AI が spaceId を知る入口。
 * 候補は鍵の範囲（space の鍵ならその space・allowedSpaceIds があればその一覧・無ければ持ち主の CRM のチェック）。
 * 候補ごとに crm_authorize(read) を通し、通ったものだけを返す。鍵の範囲の外は DB に聞かない。
 */
export async function crmListSpaces(_input) {
    const ctx = getAuthContext();
    if (!ctx.allowedActions.includes('read')) {
        throw new ToolUserError(actionNotAllowedReason('read'), 403);
    }
    if (!ctx.userId) {
        throw new ToolUserError('この鍵には持ち主が設定されていないため、営業データを扱えません。鍵を作り直してください', 403);
    }
    const supabase = getSupabaseClient();
    let candidates;
    if (ctx.scope === 'space') {
        candidates = ctx.spaceId ? [ctx.spaceId] : [];
    }
    else if (ctx.allowedSpaceIds) {
        candidates = ctx.allowedSpaceIds;
    }
    else {
        const { data, error } = await supabase
            .from('crm_space_access')
            .select('space_id')
            .eq('user_id', ctx.userId)
            .eq('org_id', ctx.orgId)
            .limit(CRM_LIST_SPACES_CANDIDATE_LIMIT);
        if (error)
            throw hideDbError(error, 'crm_list_spaces', 'プロジェクトの一覧の取得に失敗しました');
        candidates = (data ?? []).map((r) => r.space_id);
    }
    candidates = [...new Set(candidates)];
    // 断られた（403）ものは外し、確認そのものの失敗は空にせずエラーで返す
    const checked = await Promise.all(candidates.map(async (spaceId) => {
        try {
            await assertCrmAccess(ctx, spaceId, 'read');
            return spaceId;
        }
        catch (e) {
            if (e instanceof ToolUserError && e.status === 403)
                return null;
            throw e;
        }
    }));
    const readable = checked.filter((id) => id !== null);
    let spaces = [];
    if (readable.length > 0) {
        const { data, error } = await supabase
            .from('spaces')
            .select('id, name')
            .in('id', readable)
            .eq('org_id', ctx.orgId);
        if (error)
            throw hideDbError(error, 'crm_list_spaces', 'プロジェクトの一覧の取得に失敗しました');
        spaces = (data ?? []).map((s) => ({
            id: s.id,
            name: s.name || '（名称未設定）',
        }));
    }
    void logUsage({ ctx, spaceId: '', action: 'read', toolName: 'crm_list_spaces', success: true });
    return { spaces };
}
// Tool definitions for MCP
export const crmTools = [
    {
        name: 'crm_describe',
        description: '営業データ（CRM）の種類と項目の一覧。crm_query で使える項目名・型・演算子を確かめる（SF 形式・読むだけ）',
        inputSchema: crmDescribeSchema,
        handler: crmDescribe,
    },
    {
        name: 'crm_query',
        description: '営業データ（取引先 Account・責任者 Contact・商談 Opportunity・リード Lead・ToDo Task）を SF 形式で読む。SOQL は使えず、fields・conditions・order・limit・cursor で指定する（読むだけ）',
        inputSchema: crmQuerySchema,
        handler: crmQuery,
    }, {
        name: 'crm_list_spaces',
        description: '営業データ（CRM）を読めるプロジェクトの id と名前の一覧。crm_describe・crm_query に渡す spaceId を知るために最初に呼ぶ（読むだけ）',
        inputSchema: crmListSpacesSchema,
        handler: crmListSpaces,
    },
];
//# sourceMappingURL=crm.js.map