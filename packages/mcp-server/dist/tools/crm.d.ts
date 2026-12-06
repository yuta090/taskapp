import { z } from 'zod';
import { type CrmObjectName, type SfRecord } from '../lib/crmSf.js';
export declare const crmDescribeSchema: z.ZodObject<{
    spaceId: z.ZodString;
    object: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    spaceId: string;
    object?: string | undefined;
}, {
    spaceId: string;
    object?: string | undefined;
}>;
export declare function crmDescribe(input: z.infer<typeof crmDescribeSchema>): Promise<{
    objects: {
        name: "Account" | "Contact" | "Opportunity" | "Lead" | "Task";
        label: string;
        fields: {
            name: string;
            label: string;
            type: import("../lib/crmSf.js").CrmFieldType;
            readOnly: boolean;
            filterable: boolean;
        }[];
    }[];
    operators: ("=" | "<" | ">" | "!=" | "<=" | ">=" | "LIKE")[];
    query: {
        defaultLimit: number;
        maxLimit: number;
        maxConditions: number;
        note: string;
    };
}>;
export declare const crmQuerySchema: z.ZodObject<{
    spaceId: z.ZodString;
    object: z.ZodString;
    fields: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    conditions: z.ZodOptional<z.ZodArray<z.ZodObject<{
        field: z.ZodString;
        operator: z.ZodString;
        value: z.ZodUnion<[z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>;
    }, "strip", z.ZodTypeAny, {
        field: string;
        value: string | number | boolean | null;
        operator: string;
    }, {
        field: string;
        value: string | number | boolean | null;
        operator: string;
    }>, "many">>;
    order: z.ZodOptional<z.ZodString>;
    limit: z.ZodOptional<z.ZodNumber>;
    cursor: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    object: string;
    spaceId: string;
    limit?: number | undefined;
    fields?: string[] | undefined;
    conditions?: {
        field: string;
        value: string | number | boolean | null;
        operator: string;
    }[] | undefined;
    order?: string | undefined;
    cursor?: string | undefined;
}, {
    object: string;
    spaceId: string;
    limit?: number | undefined;
    fields?: string[] | undefined;
    conditions?: {
        field: string;
        value: string | number | boolean | null;
        operator: string;
    }[] | undefined;
    order?: string | undefined;
    cursor?: string | undefined;
}>;
export interface CrmQueryResult {
    object: CrmObjectName;
    /** 今回返した件数 */
    totalSize: number;
    /** 続きが無ければ true */
    done: boolean;
    /** 続きがあるときだけ。次の呼び出しの cursor に渡す */
    nextCursor?: string;
    records: SfRecord[];
}
export declare function crmQuery(input: z.infer<typeof crmQuerySchema>): Promise<CrmQueryResult>;
export declare const crmListSpacesSchema: z.ZodObject<{}, "strip", z.ZodTypeAny, {}, {}>;
/**
 * この鍵で営業データを読める space の id と名前。外の AI が spaceId を知る入口。
 * 候補は鍵の範囲（space の鍵ならその space・allowedSpaceIds があればその一覧・無ければ持ち主の CRM のチェック）。
 * 候補ごとに crm_authorize(read) を通し、通ったものだけを返す。鍵の範囲の外は DB に聞かない。
 */
export declare function crmListSpaces(_input: z.infer<typeof crmListSpacesSchema>): Promise<{
    spaces: {
        id: string;
        name: string;
    }[];
}>;
export declare const crmUpsertSchema: z.ZodObject<{
    spaceId: z.ZodString;
    object: z.ZodString;
    record: z.ZodRecord<z.ZodString, z.ZodUnion<[z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>;
}, "strip", z.ZodTypeAny, {
    object: string;
    spaceId: string;
    record: Record<string, string | number | boolean | null>;
}, {
    object: string;
    spaceId: string;
    record: Record<string, string | number | boolean | null>;
}>;
export interface CrmUpsertResult {
    success: true;
    operation: 'created' | 'updated';
    Id: string;
    record: SfRecord;
}
export declare function crmUpsert(input: z.infer<typeof crmUpsertSchema>): Promise<CrmUpsertResult>;
export declare const crmConvertLeadSchema: z.ZodObject<{
    spaceId: z.ZodString;
    leadId: z.ZodString;
    accountId: z.ZodOptional<z.ZodString>;
    accountName: z.ZodOptional<z.ZodString>;
    createOpportunity: z.ZodOptional<z.ZodBoolean>;
    opportunityName: z.ZodOptional<z.ZodString>;
    ownerId: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    spaceId: string;
    leadId: string;
    accountId?: string | undefined;
    accountName?: string | undefined;
    createOpportunity?: boolean | undefined;
    opportunityName?: string | undefined;
    ownerId?: string | undefined;
}, {
    spaceId: string;
    leadId: string;
    accountId?: string | undefined;
    accountName?: string | undefined;
    createOpportunity?: boolean | undefined;
    opportunityName?: string | undefined;
    ownerId?: string | undefined;
}>;
export interface CrmConvertLeadResult {
    success: true;
    leadId: string;
    accountId: string | null;
    contactId: string | null;
    opportunityId: string | null;
    accountCreated: boolean;
}
export declare function crmConvertLead(input: z.infer<typeof crmConvertLeadSchema>): Promise<CrmConvertLeadResult>;
export declare const crmDeleteSchema: z.ZodObject<{
    spaceId: z.ZodString;
    object: z.ZodString;
    id: z.ZodString;
    dryRun: z.ZodDefault<z.ZodBoolean>;
    confirmToken: z.ZodOptional<z.ZodString>;
}, "strip", z.ZodTypeAny, {
    object: string;
    spaceId: string;
    dryRun: boolean;
    id: string;
    confirmToken?: string | undefined;
}, {
    object: string;
    spaceId: string;
    id: string;
    dryRun?: boolean | undefined;
    confirmToken?: string | undefined;
}>;
export interface CrmDeleteResult {
    success: true;
    dryRun: boolean;
    object: string;
    id: string;
    label?: string;
    confirmToken?: string;
    expiresInSeconds?: number;
    deletedCount?: number;
    message: string;
}
export declare function crmDelete(input: z.infer<typeof crmDeleteSchema>): Promise<CrmDeleteResult>;
export declare const crmTools: ({
    name: string;
    description: string;
    inputSchema: z.ZodObject<{
        spaceId: z.ZodString;
        object: z.ZodOptional<z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        spaceId: string;
        object?: string | undefined;
    }, {
        spaceId: string;
        object?: string | undefined;
    }>;
    handler: typeof crmDescribe;
} | {
    name: string;
    description: string;
    inputSchema: z.ZodObject<{
        spaceId: z.ZodString;
        object: z.ZodString;
        fields: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        conditions: z.ZodOptional<z.ZodArray<z.ZodObject<{
            field: z.ZodString;
            operator: z.ZodString;
            value: z.ZodUnion<[z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>;
        }, "strip", z.ZodTypeAny, {
            field: string;
            value: string | number | boolean | null;
            operator: string;
        }, {
            field: string;
            value: string | number | boolean | null;
            operator: string;
        }>, "many">>;
        order: z.ZodOptional<z.ZodString>;
        limit: z.ZodOptional<z.ZodNumber>;
        cursor: z.ZodOptional<z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        object: string;
        spaceId: string;
        limit?: number | undefined;
        fields?: string[] | undefined;
        conditions?: {
            field: string;
            value: string | number | boolean | null;
            operator: string;
        }[] | undefined;
        order?: string | undefined;
        cursor?: string | undefined;
    }, {
        object: string;
        spaceId: string;
        limit?: number | undefined;
        fields?: string[] | undefined;
        conditions?: {
            field: string;
            value: string | number | boolean | null;
            operator: string;
        }[] | undefined;
        order?: string | undefined;
        cursor?: string | undefined;
    }>;
    handler: typeof crmQuery;
} | {
    name: string;
    description: string;
    inputSchema: z.ZodObject<{}, "strip", z.ZodTypeAny, {}, {}>;
    handler: typeof crmListSpaces;
} | {
    name: string;
    description: string;
    inputSchema: z.ZodObject<{
        spaceId: z.ZodString;
        object: z.ZodString;
        record: z.ZodRecord<z.ZodString, z.ZodUnion<[z.ZodString, z.ZodNumber, z.ZodBoolean, z.ZodNull]>>;
    }, "strip", z.ZodTypeAny, {
        object: string;
        spaceId: string;
        record: Record<string, string | number | boolean | null>;
    }, {
        object: string;
        spaceId: string;
        record: Record<string, string | number | boolean | null>;
    }>;
    handler: typeof crmUpsert;
} | {
    name: string;
    description: string;
    inputSchema: z.ZodObject<{
        spaceId: z.ZodString;
        leadId: z.ZodString;
        accountId: z.ZodOptional<z.ZodString>;
        accountName: z.ZodOptional<z.ZodString>;
        createOpportunity: z.ZodOptional<z.ZodBoolean>;
        opportunityName: z.ZodOptional<z.ZodString>;
        ownerId: z.ZodOptional<z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        spaceId: string;
        leadId: string;
        accountId?: string | undefined;
        accountName?: string | undefined;
        createOpportunity?: boolean | undefined;
        opportunityName?: string | undefined;
        ownerId?: string | undefined;
    }, {
        spaceId: string;
        leadId: string;
        accountId?: string | undefined;
        accountName?: string | undefined;
        createOpportunity?: boolean | undefined;
        opportunityName?: string | undefined;
        ownerId?: string | undefined;
    }>;
    handler: typeof crmConvertLead;
} | {
    name: string;
    description: string;
    inputSchema: z.ZodObject<{
        spaceId: z.ZodString;
        object: z.ZodString;
        id: z.ZodString;
        dryRun: z.ZodDefault<z.ZodBoolean>;
        confirmToken: z.ZodOptional<z.ZodString>;
    }, "strip", z.ZodTypeAny, {
        object: string;
        spaceId: string;
        dryRun: boolean;
        id: string;
        confirmToken?: string | undefined;
    }, {
        object: string;
        spaceId: string;
        id: string;
        dryRun?: boolean | undefined;
        confirmToken?: string | undefined;
    }>;
    handler: typeof crmDelete;
})[];
//# sourceMappingURL=crm.d.ts.map