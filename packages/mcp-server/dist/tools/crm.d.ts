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
})[];
//# sourceMappingURL=crm.d.ts.map