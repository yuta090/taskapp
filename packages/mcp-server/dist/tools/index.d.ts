import { Server } from '@modelcontextprotocol/sdk/server/index.js';
export declare const allTools: ({
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        title: import("zod").ZodString;
        description: import("zod").ZodOptional<import("zod").ZodString>;
        type: import("zod").ZodDefault<import("zod").ZodEnum<["task", "spec"]>>;
        ball: import("zod").ZodDefault<import("zod").ZodEnum<["client", "internal"]>>;
        origin: import("zod").ZodDefault<import("zod").ZodEnum<["client", "internal"]>>;
        clientScope: import("zod").ZodDefault<import("zod").ZodEnum<["deliverable", "internal"]>>;
        status: import("zod").ZodOptional<import("zod").ZodEnum<["backlog", "todo", "in_progress", "in_review", "done", "considering"]>>;
        clientOwnerIds: import("zod").ZodDefault<import("zod").ZodArray<import("zod").ZodString, "many">>;
        internalOwnerIds: import("zod").ZodDefault<import("zod").ZodArray<import("zod").ZodString, "many">>;
        dueDate: import("zod").ZodOptional<import("zod").ZodString>;
        assigneeId: import("zod").ZodOptional<import("zod").ZodString>;
        milestoneId: import("zod").ZodOptional<import("zod").ZodString>;
        specPath: import("zod").ZodOptional<import("zod").ZodString>;
        wikiPageId: import("zod").ZodOptional<import("zod").ZodString>;
        decisionState: import("zod").ZodOptional<import("zod").ZodEnum<["considering", "decided", "implemented"]>>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        title: string;
        ball: "client" | "internal";
        type: "task" | "spec";
        origin: "client" | "internal";
        clientScope: "internal" | "deliverable";
        clientOwnerIds: string[];
        internalOwnerIds: string[];
        status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "considering" | undefined;
        description?: string | undefined;
        dueDate?: string | undefined;
        assigneeId?: string | undefined;
        milestoneId?: string | undefined;
        specPath?: string | undefined;
        wikiPageId?: string | undefined;
        decisionState?: "considering" | "decided" | "implemented" | undefined;
    }, {
        spaceId: string;
        title: string;
        status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "considering" | undefined;
        ball?: "client" | "internal" | undefined;
        type?: "task" | "spec" | undefined;
        description?: string | undefined;
        origin?: "client" | "internal" | undefined;
        clientScope?: "internal" | "deliverable" | undefined;
        clientOwnerIds?: string[] | undefined;
        internalOwnerIds?: string[] | undefined;
        dueDate?: string | undefined;
        assigneeId?: string | undefined;
        milestoneId?: string | undefined;
        specPath?: string | undefined;
        wikiPageId?: string | undefined;
        decisionState?: "considering" | "decided" | "implemented" | undefined;
    }>;
    handler: typeof import("./tasks.js").taskCreate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        title: import("zod").ZodOptional<import("zod").ZodString>;
        description: import("zod").ZodOptional<import("zod").ZodString>;
        status: import("zod").ZodOptional<import("zod").ZodEnum<["backlog", "todo", "in_progress", "in_review", "done", "considering"]>>;
        dueDate: import("zod").ZodOptional<import("zod").ZodString>;
        assigneeId: import("zod").ZodOptional<import("zod").ZodString>;
        priority: import("zod").ZodOptional<import("zod").ZodNumber>;
        clientScope: import("zod").ZodOptional<import("zod").ZodEnum<["deliverable", "internal"]>>;
        startDate: import("zod").ZodNullable<import("zod").ZodOptional<import("zod").ZodString>>;
        parentTaskId: import("zod").ZodNullable<import("zod").ZodOptional<import("zod").ZodString>>;
        actualHours: import("zod").ZodNullable<import("zod").ZodOptional<import("zod").ZodNumber>>;
        milestoneId: import("zod").ZodNullable<import("zod").ZodOptional<import("zod").ZodString>>;
        wikiPageId: import("zod").ZodNullable<import("zod").ZodOptional<import("zod").ZodString>>;
        assigneeEmail: import("zod").ZodOptional<import("zod").ZodString>;
        assigneeInviteId: import("zod").ZodNullable<import("zod").ZodOptional<import("zod").ZodString>>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        taskId: string;
        title?: string | undefined;
        status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "considering" | undefined;
        description?: string | undefined;
        clientScope?: "internal" | "deliverable" | undefined;
        dueDate?: string | undefined;
        assigneeId?: string | undefined;
        milestoneId?: string | null | undefined;
        wikiPageId?: string | null | undefined;
        priority?: number | undefined;
        startDate?: string | null | undefined;
        parentTaskId?: string | null | undefined;
        actualHours?: number | null | undefined;
        assigneeEmail?: string | undefined;
        assigneeInviteId?: string | null | undefined;
    }, {
        spaceId: string;
        taskId: string;
        title?: string | undefined;
        status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "considering" | undefined;
        description?: string | undefined;
        clientScope?: "internal" | "deliverable" | undefined;
        dueDate?: string | undefined;
        assigneeId?: string | undefined;
        milestoneId?: string | null | undefined;
        wikiPageId?: string | null | undefined;
        priority?: number | undefined;
        startDate?: string | null | undefined;
        parentTaskId?: string | null | undefined;
        actualHours?: number | null | undefined;
        assigneeEmail?: string | undefined;
        assigneeInviteId?: string | null | undefined;
    }>;
    handler: typeof import("./tasks.js").taskUpdate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        ball: import("zod").ZodOptional<import("zod").ZodEnum<["client", "internal"]>>;
        status: import("zod").ZodOptional<import("zod").ZodEnum<["backlog", "todo", "in_progress", "in_review", "done", "considering"]>>;
        type: import("zod").ZodOptional<import("zod").ZodEnum<["task", "spec"]>>;
        clientScope: import("zod").ZodOptional<import("zod").ZodEnum<["deliverable", "internal"]>>;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
        offset: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
        offset: number;
        status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "considering" | undefined;
        ball?: "client" | "internal" | undefined;
        type?: "task" | "spec" | undefined;
        clientScope?: "internal" | "deliverable" | undefined;
    }, {
        spaceId: string;
        status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "considering" | undefined;
        ball?: "client" | "internal" | undefined;
        type?: "task" | "spec" | undefined;
        clientScope?: "internal" | "deliverable" | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
    }>;
    handler: typeof import("./tasks.js").taskList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        taskId: string;
    }, {
        spaceId: string;
        taskId: string;
    }>;
    handler: typeof import("./tasks.js").taskGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        dryRun: import("zod").ZodDefault<import("zod").ZodBoolean>;
        confirmToken: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        dryRun: boolean;
        taskId: string;
        confirmToken?: string | undefined;
    }, {
        spaceId: string;
        taskId: string;
        dryRun?: boolean | undefined;
        confirmToken?: string | undefined;
    }>;
    handler: typeof import("./tasks.js").taskDelete;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        ball: import("zod").ZodOptional<import("zod").ZodEnum<["client", "internal"]>>;
        status: import("zod").ZodOptional<import("zod").ZodEnum<["backlog", "todo", "in_progress", "in_review", "done", "considering"]>>;
        clientScope: import("zod").ZodOptional<import("zod").ZodEnum<["deliverable", "internal"]>>;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
        offset: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        limit: number;
        offset: number;
        status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "considering" | undefined;
        ball?: "client" | "internal" | undefined;
        clientScope?: "internal" | "deliverable" | undefined;
    }, {
        status?: "backlog" | "todo" | "in_progress" | "in_review" | "done" | "considering" | undefined;
        ball?: "client" | "internal" | undefined;
        clientScope?: "internal" | "deliverable" | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
    }>;
    handler: typeof import("./tasks.js").taskListMy;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        staleDays: import("zod").ZodDefault<import("zod").ZodNumber>;
        ball: import("zod").ZodOptional<import("zod").ZodEnum<["client", "internal"]>>;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
        staleDays: number;
        ball?: "client" | "internal" | undefined;
    }, {
        spaceId: string;
        ball?: "client" | "internal" | undefined;
        limit?: number | undefined;
        staleDays?: number | undefined;
    }>;
    handler: typeof import("./tasks.js").taskStale;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        body: import("zod").ZodString;
        visibility: import("zod").ZodDefault<import("zod").ZodEnum<["client", "internal"]>>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        taskId: string;
        body: string;
        visibility: "client" | "internal";
    }, {
        spaceId: string;
        taskId: string;
        body: string;
        visibility?: "client" | "internal" | undefined;
    }>;
    handler: typeof import("./taskComments.js").taskCommentAdd;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        taskId: string;
        limit: number;
    }, {
        spaceId: string;
        taskId: string;
        limit?: number | undefined;
    }>;
    handler: typeof import("./taskComments.js").taskCommentList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        csv: import("zod").ZodString;
        dryRun: import("zod").ZodDefault<import("zod").ZodBoolean>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        dryRun: boolean;
        csv: string;
    }, {
        spaceId: string;
        csv: string;
        dryRun?: boolean | undefined;
    }>;
    handler: typeof import("./taskImport.js").taskImport;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        ball: import("zod").ZodEnum<["client", "internal"]>;
        clientOwnerIds: import("zod").ZodDefault<import("zod").ZodArray<import("zod").ZodString, "many">>;
        internalOwnerIds: import("zod").ZodDefault<import("zod").ZodArray<import("zod").ZodString, "many">>;
        reason: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        ball: "client" | "internal";
        clientOwnerIds: string[];
        internalOwnerIds: string[];
        taskId: string;
        reason?: string | undefined;
    }, {
        spaceId: string;
        ball: "client" | "internal";
        taskId: string;
        reason?: string | undefined;
        clientOwnerIds?: string[] | undefined;
        internalOwnerIds?: string[] | undefined;
    }>;
    handler: typeof import("./ball.js").ballPass;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        ball: import("zod").ZodEnum<["client", "internal"]>;
        includeOwners: import("zod").ZodDefault<import("zod").ZodBoolean>;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        ball: "client" | "internal";
        limit: number;
        includeOwners: boolean;
    }, {
        spaceId: string;
        ball: "client" | "internal";
        limit?: number | undefined;
        includeOwners?: boolean | undefined;
    }>;
    handler: typeof import("./ball.js").ballQuery;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
    }, {
        spaceId: string;
    }>;
    handler: typeof import("./ball.js").dashboardGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        title: import("zod").ZodString;
        heldAt: import("zod").ZodOptional<import("zod").ZodString>;
        notes: import("zod").ZodOptional<import("zod").ZodString>;
        participantIds: import("zod").ZodDefault<import("zod").ZodArray<import("zod").ZodString, "many">>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        title: string;
        participantIds: string[];
        heldAt?: string | undefined;
        notes?: string | undefined;
    }, {
        spaceId: string;
        title: string;
        heldAt?: string | undefined;
        notes?: string | undefined;
        participantIds?: string[] | undefined;
    }>;
    handler: typeof import("./meetings.js").meetingCreate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
        title: import("zod").ZodOptional<import("zod").ZodString>;
        heldAt: import("zod").ZodOptional<import("zod").ZodString>;
        expectedUpdatedAt: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
        title?: string | undefined;
        heldAt?: string | undefined;
        expectedUpdatedAt?: string | undefined;
    }, {
        spaceId: string;
        meetingId: string;
        title?: string | undefined;
        heldAt?: string | undefined;
        expectedUpdatedAt?: string | undefined;
    }>;
    handler: typeof import("./meetings.js").meetingUpdate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
    }, {
        spaceId: string;
        meetingId: string;
    }>;
    handler: typeof import("./meetings.js").meetingStart;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        status: import("zod").ZodOptional<import("zod").ZodEnum<["planned", "in_progress", "ended"]>>;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
        status?: "in_progress" | "planned" | "ended" | undefined;
    }, {
        spaceId: string;
        status?: "in_progress" | "planned" | "ended" | undefined;
        limit?: number | undefined;
    }>;
    handler: typeof import("./meetings.js").meetingList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
    }, {
        spaceId: string;
        meetingId: string;
    }>;
    handler: typeof import("./meetings.js").meetingGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        reviewerIds: import("zod").ZodArray<import("zod").ZodString, "many">;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        taskId: string;
        reviewerIds: string[];
    }, {
        spaceId: string;
        taskId: string;
        reviewerIds: string[];
    }>;
    handler: typeof import("./reviews.js").reviewOpen;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        reason: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        reason: string;
        taskId: string;
    }, {
        spaceId: string;
        reason: string;
        taskId: string;
    }>;
    handler: typeof import("./reviews.js").reviewBlock;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        taskId: string;
    }, {
        spaceId: string;
        taskId: string;
    }>;
    handler: typeof import("./reviews.js").reviewCancel;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        status: import("zod").ZodOptional<import("zod").ZodEnum<["open", "approved", "changes_requested", "cancelled"]>>;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
        status?: "open" | "approved" | "changes_requested" | "cancelled" | undefined;
    }, {
        spaceId: string;
        status?: "open" | "approved" | "changes_requested" | "cancelled" | undefined;
        limit?: number | undefined;
    }>;
    handler: typeof import("./reviews.js").reviewList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        taskId: string;
    }, {
        spaceId: string;
        taskId: string;
    }>;
    handler: typeof import("./reviews.js").reviewGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        taskId: import("zod").ZodString;
        state: import("zod").ZodEnum<["considering", "decided", "implemented"]>;
        note: import("zod").ZodOptional<import("zod").ZodString>;
        meetingId: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        taskId: string;
        state: "considering" | "decided" | "implemented";
        meetingId?: string | undefined;
        note?: string | undefined;
    }, {
        spaceId: string;
        taskId: string;
        state: "considering" | "decided" | "implemented";
        meetingId?: string | undefined;
        note?: string | undefined;
    }>;
    handler: typeof import("./decisions.js").specDecide;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
    }, {
        spaceId: string;
        meetingId: string;
    }>;
    handler: typeof import("./minutesTaskify.js").minutesTaskifyPreview;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        dryRun: import("zod").ZodOptional<import("zod").ZodBoolean>;
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
        dryRun?: boolean | undefined;
    }, {
        spaceId: string;
        meetingId: string;
        dryRun?: boolean | undefined;
    }>;
    handler: typeof import("./minutesTaskify.js").minutesTaskify;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        dryRun: import("zod").ZodOptional<import("zod").ZodBoolean>;
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
        dryRun?: boolean | undefined;
    }, {
        spaceId: string;
        meetingId: string;
        dryRun?: boolean | undefined;
    }>;
    handler: typeof import("./minutesComplete.js").minutesCompleteChecked;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        name: import("zod").ZodString;
        dueDate: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        name: string;
        dueDate?: string | undefined;
    }, {
        spaceId: string;
        name: string;
        dueDate?: string | undefined;
    }>;
    handler: typeof import("./milestones.js").milestoneCreate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        milestoneId: import("zod").ZodString;
        name: import("zod").ZodOptional<import("zod").ZodString>;
        dueDate: import("zod").ZodOptional<import("zod").ZodString>;
        orderKey: import("zod").ZodOptional<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        milestoneId: string;
        name?: string | undefined;
        dueDate?: string | undefined;
        orderKey?: number | undefined;
    }, {
        spaceId: string;
        milestoneId: string;
        name?: string | undefined;
        dueDate?: string | undefined;
        orderKey?: number | undefined;
    }>;
    handler: typeof import("./milestones.js").milestoneUpdate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
    }, {
        spaceId: string;
    }>;
    handler: typeof import("./milestones.js").milestoneList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        milestoneId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        milestoneId: string;
    }, {
        spaceId: string;
        milestoneId: string;
    }>;
    handler: typeof import("./milestones.js").milestoneGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        milestoneId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        milestoneId: string;
    }, {
        spaceId: string;
        milestoneId: string;
    }>;
    handler: typeof import("./milestones.js").milestoneDelete;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        name: import("zod").ZodString;
        type: import("zod").ZodDefault<import("zod").ZodEnum<["project", "personal"]>>;
    }, "strip", import("zod").ZodTypeAny, {
        type: "project" | "personal";
        name: string;
    }, {
        name: string;
        type?: "project" | "personal" | undefined;
    }>;
    handler: typeof import("./spaces.js").spaceCreate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        name: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        name?: string | undefined;
    }, {
        spaceId: string;
        name?: string | undefined;
    }>;
    handler: typeof import("./spaces.js").spaceUpdate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        type: import("zod").ZodOptional<import("zod").ZodEnum<["project", "personal"]>>;
    }, "strip", import("zod").ZodTypeAny, {
        type?: "project" | "personal" | undefined;
    }, {
        type?: "project" | "personal" | undefined;
    }>;
    handler: typeof import("./spaces.js").spaceList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
    }, {
        spaceId: string;
    }>;
    handler: typeof import("./spaces.js").spaceGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        entityTable: import("zod").ZodOptional<import("zod").ZodString>;
        entityId: import("zod").ZodOptional<import("zod").ZodString>;
        actorId: import("zod").ZodOptional<import("zod").ZodString>;
        action: import("zod").ZodOptional<import("zod").ZodString>;
        from: import("zod").ZodOptional<import("zod").ZodString>;
        to: import("zod").ZodOptional<import("zod").ZodString>;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
        action?: string | undefined;
        entityTable?: string | undefined;
        entityId?: string | undefined;
        actorId?: string | undefined;
        from?: string | undefined;
        to?: string | undefined;
    }, {
        spaceId: string;
        action?: string | undefined;
        limit?: number | undefined;
        entityTable?: string | undefined;
        entityId?: string | undefined;
        actorId?: string | undefined;
        from?: string | undefined;
        to?: string | undefined;
    }>;
    handler: typeof import("./activity.js").activitySearch;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        entityTable: import("zod").ZodString;
        entityId: import("zod").ZodString;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        limit: number;
        entityTable: string;
        entityId: string;
    }, {
        entityTable: string;
        entityId: string;
        limit?: number | undefined;
    }>;
    handler: typeof import("./activity.js").activityEntityHistory;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        email: import("zod").ZodString;
        spaceId: import("zod").ZodString;
        role: import("zod").ZodDefault<import("zod").ZodEnum<["client", "member"]>>;
        expiresInDays: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        role: "client" | "member";
        email: string;
        expiresInDays: number;
    }, {
        spaceId: string;
        email: string;
        role?: "client" | "member" | undefined;
        expiresInDays?: number | undefined;
    }>;
    handler: typeof import("./clients.js").clientInviteCreate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        emails: import("zod").ZodArray<import("zod").ZodString, "many">;
        spaceId: import("zod").ZodString;
        expiresInDays: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        expiresInDays: number;
        emails: string[];
    }, {
        spaceId: string;
        emails: string[];
        expiresInDays?: number | undefined;
    }>;
    handler: typeof import("./clients.js").clientInviteBulkCreate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodOptional<import("zod").ZodString>;
        includeInvites: import("zod").ZodDefault<import("zod").ZodBoolean>;
    }, "strip", import("zod").ZodTypeAny, {
        includeInvites: boolean;
        spaceId?: string | undefined;
    }, {
        spaceId?: string | undefined;
        includeInvites?: boolean | undefined;
    }>;
    handler: typeof import("./clients.js").clientList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        userId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        userId: string;
    }, {
        userId: string;
    }>;
    handler: typeof import("./clients.js").clientGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        userId: import("zod").ZodString;
        spaceId: import("zod").ZodString;
        role: import("zod").ZodEnum<["client", "viewer"]>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        role: "client" | "viewer";
        userId: string;
    }, {
        spaceId: string;
        role: "client" | "viewer";
        userId: string;
    }>;
    handler: typeof import("./clients.js").clientUpdate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        userId: import("zod").ZodString;
        spaceId: import("zod").ZodString;
        role: import("zod").ZodDefault<import("zod").ZodEnum<["client", "viewer"]>>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        role: "client" | "viewer";
        userId: string;
    }, {
        spaceId: string;
        userId: string;
        role?: "client" | "viewer" | undefined;
    }>;
    handler: typeof import("./clients.js").clientAddToSpace;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodOptional<import("zod").ZodString>;
        status: import("zod").ZodDefault<import("zod").ZodEnum<["pending", "accepted", "expired", "all"]>>;
        role: import("zod").ZodDefault<import("zod").ZodEnum<["client", "member", "all"]>>;
    }, "strip", import("zod").ZodTypeAny, {
        role: "client" | "member" | "all";
        status: "expired" | "pending" | "accepted" | "all";
        spaceId?: string | undefined;
    }, {
        spaceId?: string | undefined;
        role?: "client" | "member" | "all" | undefined;
        status?: "expired" | "pending" | "accepted" | "all" | undefined;
    }>;
    handler: typeof import("./clients.js").clientInviteList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        inviteId: import("zod").ZodString;
        expiresInDays: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        expiresInDays: number;
        inviteId: string;
    }, {
        inviteId: string;
        expiresInDays?: number | undefined;
    }>;
    handler: typeof import("./clients.js").clientInviteResend;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
    }, {
        spaceId: string;
        limit?: number | undefined;
    }>;
    handler: typeof import("./wiki.js").wikiList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        pageId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        pageId: string;
    }, {
        spaceId: string;
        pageId: string;
    }>;
    handler: typeof import("./wiki.js").wikiGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        title: import("zod").ZodString;
        body: import("zod").ZodOptional<import("zod").ZodString>;
        format: import("zod").ZodOptional<import("zod").ZodEnum<["markdown", "html", "blocks"]>>;
        tags: import("zod").ZodOptional<import("zod").ZodArray<import("zod").ZodString, "many">>;
        folder: import("zod").ZodOptional<import("zod").ZodBoolean>;
        parentPageId: import("zod").ZodEffects<import("zod").ZodOptional<import("zod").ZodNullable<import("zod").ZodString>>, string | null | undefined, unknown>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        title: string;
        tags?: string[] | undefined;
        body?: string | undefined;
        format?: "markdown" | "html" | "blocks" | undefined;
        folder?: boolean | undefined;
        parentPageId?: string | null | undefined;
    }, {
        spaceId: string;
        title: string;
        tags?: string[] | undefined;
        body?: string | undefined;
        format?: "markdown" | "html" | "blocks" | undefined;
        folder?: boolean | undefined;
        parentPageId?: unknown;
    }>;
    handler: typeof import("./wiki.js").wikiCreate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        pageId: import("zod").ZodString;
        title: import("zod").ZodOptional<import("zod").ZodString>;
        body: import("zod").ZodOptional<import("zod").ZodString>;
        format: import("zod").ZodOptional<import("zod").ZodEnum<["markdown", "html", "blocks"]>>;
        tags: import("zod").ZodOptional<import("zod").ZodArray<import("zod").ZodString, "many">>;
        parentPageId: import("zod").ZodEffects<import("zod").ZodOptional<import("zod").ZodNullable<import("zod").ZodString>>, string | null | undefined, unknown>;
        milestoneId: import("zod").ZodEffects<import("zod").ZodOptional<import("zod").ZodNullable<import("zod").ZodString>>, string | null | undefined, unknown>;
        pinned: import("zod").ZodOptional<import("zod").ZodBoolean>;
        expectedUpdatedAt: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        pageId: string;
        title?: string | undefined;
        milestoneId?: string | null | undefined;
        tags?: string[] | undefined;
        body?: string | undefined;
        expectedUpdatedAt?: string | undefined;
        format?: "markdown" | "html" | "blocks" | undefined;
        parentPageId?: string | null | undefined;
        pinned?: boolean | undefined;
    }, {
        spaceId: string;
        pageId: string;
        title?: string | undefined;
        milestoneId?: unknown;
        tags?: string[] | undefined;
        body?: string | undefined;
        expectedUpdatedAt?: string | undefined;
        format?: "markdown" | "html" | "blocks" | undefined;
        parentPageId?: unknown;
        pinned?: boolean | undefined;
    }>;
    handler: typeof import("./wiki.js").wikiUpdate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        pageId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        pageId: string;
    }, {
        spaceId: string;
        pageId: string;
    }>;
    handler: typeof import("./wiki.js").wikiDelete;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        pageId: import("zod").ZodString;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
        pageId: string;
    }, {
        spaceId: string;
        pageId: string;
        limit?: number | undefined;
    }>;
    handler: typeof import("./wiki.js").wikiVersions;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        pageId: import("zod").ZodString;
        action: import("zod").ZodDefault<import("zod").ZodEnum<["add", "remove"]>>;
        expectedUpdatedAt: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        action: "add" | "remove";
        pageId: string;
        expectedUpdatedAt?: string | undefined;
    }, {
        spaceId: string;
        pageId: string;
        action?: "add" | "remove" | undefined;
        expectedUpdatedAt?: string | undefined;
    }>;
    handler: typeof import("./wiki.js").wikiToc;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
    }, {
        spaceId: string;
        meetingId: string;
    }>;
    handler: typeof import("./minutes.js").minutesGet;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
        minutesMd: import("zod").ZodString;
        expectedUpdatedAt: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
        minutesMd: string;
        expectedUpdatedAt?: string | undefined;
    }, {
        spaceId: string;
        meetingId: string;
        minutesMd: string;
        expectedUpdatedAt?: string | undefined;
    }>;
    handler: typeof import("./minutes.js").minutesUpdate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
        content: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        meetingId: string;
        content: string;
    }, {
        spaceId: string;
        meetingId: string;
        content: string;
    }>;
    handler: typeof import("./minutes.js").minutesAppend;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        meetingId: import("zod").ZodString;
        action: import("zod").ZodDefault<import("zod").ZodEnum<["add", "remove"]>>;
        expectedUpdatedAt: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        action: "add" | "remove";
        meetingId: string;
        expectedUpdatedAt?: string | undefined;
    }, {
        spaceId: string;
        meetingId: string;
        action?: "add" | "remove" | undefined;
        expectedUpdatedAt?: string | undefined;
    }>;
    handler: typeof import("./minutes.js").minutesToc;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        status: import("zod").ZodOptional<import("zod").ZodEnum<["open", "confirmed", "cancelled", "expired"]>>;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
        status?: "open" | "cancelled" | "confirmed" | "expired" | undefined;
    }, {
        spaceId: string;
        status?: "open" | "cancelled" | "confirmed" | "expired" | undefined;
        limit?: number | undefined;
    }>;
    handler: typeof import("./scheduling.js").schedulingList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        title: import("zod").ZodString;
        description: import("zod").ZodOptional<import("zod").ZodString>;
        durationMinutes: import("zod").ZodDefault<import("zod").ZodNumber>;
        slots: import("zod").ZodArray<import("zod").ZodObject<{
            startAt: import("zod").ZodString;
            endAt: import("zod").ZodString;
        }, "strip", import("zod").ZodTypeAny, {
            startAt: string;
            endAt: string;
        }, {
            startAt: string;
            endAt: string;
        }>, "many">;
        respondents: import("zod").ZodArray<import("zod").ZodObject<{
            userId: import("zod").ZodString;
            side: import("zod").ZodEnum<["client", "internal"]>;
            isRequired: import("zod").ZodDefault<import("zod").ZodBoolean>;
        }, "strip", import("zod").ZodTypeAny, {
            side: "client" | "internal";
            userId: string;
            isRequired: boolean;
        }, {
            side: "client" | "internal";
            userId: string;
            isRequired?: boolean | undefined;
        }>, "many">;
        expiresAt: import("zod").ZodOptional<import("zod").ZodString>;
        videoProvider: import("zod").ZodOptional<import("zod").ZodEnum<["google_meet", "zoom", "teams"]>>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        title: string;
        durationMinutes: number;
        slots: {
            startAt: string;
            endAt: string;
        }[];
        respondents: {
            side: "client" | "internal";
            userId: string;
            isRequired: boolean;
        }[];
        description?: string | undefined;
        expiresAt?: string | undefined;
        videoProvider?: "google_meet" | "zoom" | "teams" | undefined;
    }, {
        spaceId: string;
        title: string;
        slots: {
            startAt: string;
            endAt: string;
        }[];
        respondents: {
            side: "client" | "internal";
            userId: string;
            isRequired?: boolean | undefined;
        }[];
        description?: string | undefined;
        durationMinutes?: number | undefined;
        expiresAt?: string | undefined;
        videoProvider?: "google_meet" | "zoom" | "teams" | undefined;
    }>;
    handler: typeof import("./scheduling.js").schedulingCreate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        proposalId: import("zod").ZodString;
        responses: import("zod").ZodArray<import("zod").ZodObject<{
            slotId: import("zod").ZodString;
            response: import("zod").ZodEnum<["available", "unavailable_but_proceed", "unavailable"]>;
        }, "strip", import("zod").ZodTypeAny, {
            slotId: string;
            response: "available" | "unavailable_but_proceed" | "unavailable";
        }, {
            slotId: string;
            response: "available" | "unavailable_but_proceed" | "unavailable";
        }>, "many">;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        proposalId: string;
        responses: {
            slotId: string;
            response: "available" | "unavailable_but_proceed" | "unavailable";
        }[];
    }, {
        spaceId: string;
        proposalId: string;
        responses: {
            slotId: string;
            response: "available" | "unavailable_but_proceed" | "unavailable";
        }[];
    }>;
    handler: typeof import("./scheduling.js").schedulingRespond;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        proposalId: import("zod").ZodString;
        slotId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        proposalId: string;
        slotId: string;
    }, {
        spaceId: string;
        proposalId: string;
        slotId: string;
    }>;
    handler: typeof import("./scheduling.js").schedulingConfirm;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        proposalId: import("zod").ZodString;
        action: import("zod").ZodEnum<["cancel", "extend"]>;
        newExpiresAt: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        action: "cancel" | "extend";
        proposalId: string;
        newExpiresAt?: string | undefined;
    }, {
        spaceId: string;
        action: "cancel" | "extend";
        proposalId: string;
        newExpiresAt?: string | undefined;
    }>;
    handler: typeof import("./scheduling.js").schedulingCancel;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        proposalId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        proposalId: string;
    }, {
        spaceId: string;
        proposalId: string;
    }>;
    handler: typeof import("./scheduling.js").schedulingGetResponses;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        userIds: import("zod").ZodArray<import("zod").ZodString, "many">;
        startDate: import("zod").ZodString;
        endDate: import("zod").ZodString;
        durationMinutes: import("zod").ZodDefault<import("zod").ZodNumber>;
        businessHourStart: import("zod").ZodDefault<import("zod").ZodNumber>;
        businessHourEnd: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        startDate: string;
        durationMinutes: number;
        userIds: string[];
        endDate: string;
        businessHourStart: number;
        businessHourEnd: number;
    }, {
        spaceId: string;
        startDate: string;
        userIds: string[];
        endDate: string;
        durationMinutes?: number | undefined;
        businessHourStart?: number | undefined;
        businessHourEnd?: number | undefined;
    }>;
    handler: typeof import("./scheduling.js").schedulingSuggestSlots;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        proposalId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        proposalId: string;
    }, {
        spaceId: string;
        proposalId: string;
    }>;
    handler: typeof import("./scheduling.js").schedulingSendReminder;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        limit: import("zod").ZodDefault<import("zod").ZodNumber>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        limit: number;
    }, {
        spaceId: string;
        limit?: number | undefined;
    }>;
    handler: typeof import("./files.js").fileList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        name: import("zod").ZodString;
        mimeType: import("zod").ZodOptional<import("zod").ZodString>;
        sizeBytes: import("zod").ZodNumber;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        name: string;
        sizeBytes: number;
        mimeType?: string | undefined;
    }, {
        spaceId: string;
        name: string;
        sizeBytes: number;
        mimeType?: string | undefined;
    }>;
    handler: typeof import("./files.js").fileUploadUrl;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        fileId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        fileId: string;
    }, {
        spaceId: string;
        fileId: string;
    }>;
    handler: typeof import("./files.js").fileUploadComplete;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        fileId: import("zod").ZodString;
        description: import("zod").ZodOptional<import("zod").ZodNullable<import("zod").ZodString>>;
        name: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        fileId: string;
        name?: string | undefined;
        description?: string | null | undefined;
    }, {
        spaceId: string;
        fileId: string;
        name?: string | undefined;
        description?: string | null | undefined;
    }>;
    handler: typeof import("./files.js").fileUpdate;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        wikiPageId: import("zod").ZodOptional<import("zod").ZodString>;
        meetingId: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        wikiPageId?: string | undefined;
        meetingId?: string | undefined;
    }, {
        spaceId: string;
        wikiPageId?: string | undefined;
        meetingId?: string | undefined;
    }>;
    handler: typeof import("./votes.js").voteList;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        pollId: import("zod").ZodString;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        pollId: string;
    }, {
        spaceId: string;
        pollId: string;
    }>;
    handler: typeof import("./votes.js").voteShow;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        pollId: import("zod").ZodString;
        choice: import("zod").ZodEnum<["ok", "ng", "hold", "none"]>;
        memo: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        pollId: string;
        choice: "ok" | "none" | "ng" | "hold";
        memo?: string | undefined;
    }, {
        spaceId: string;
        pollId: string;
        choice: "ok" | "none" | "ng" | "hold";
        memo?: string | undefined;
    }>;
    handler: typeof import("./votes.js").voteCast;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        object: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        spaceId: string;
        object?: string | undefined;
    }, {
        spaceId: string;
        object?: string | undefined;
    }>;
    handler: typeof import("./crm.js").crmDescribe;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        object: import("zod").ZodString;
        fields: import("zod").ZodOptional<import("zod").ZodArray<import("zod").ZodString, "many">>;
        conditions: import("zod").ZodOptional<import("zod").ZodArray<import("zod").ZodObject<{
            field: import("zod").ZodString;
            operator: import("zod").ZodString;
            value: import("zod").ZodUnion<[import("zod").ZodString, import("zod").ZodNumber, import("zod").ZodBoolean, import("zod").ZodNull]>;
        }, "strip", import("zod").ZodTypeAny, {
            field: string;
            value: string | number | boolean | null;
            operator: string;
        }, {
            field: string;
            value: string | number | boolean | null;
            operator: string;
        }>, "many">>;
        order: import("zod").ZodOptional<import("zod").ZodString>;
        limit: import("zod").ZodOptional<import("zod").ZodNumber>;
        cursor: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
        object: string;
        spaceId: string;
        limit?: number | undefined;
        order?: string | undefined;
        fields?: string[] | undefined;
        conditions?: {
            field: string;
            value: string | number | boolean | null;
            operator: string;
        }[] | undefined;
        cursor?: string | undefined;
    }, {
        object: string;
        spaceId: string;
        limit?: number | undefined;
        order?: string | undefined;
        fields?: string[] | undefined;
        conditions?: {
            field: string;
            value: string | number | boolean | null;
            operator: string;
        }[] | undefined;
        cursor?: string | undefined;
    }>;
    handler: typeof import("./crm.js").crmQuery;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{}, "strip", import("zod").ZodTypeAny, {}, {}>;
    handler: typeof import("./crm.js").crmListSpaces;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        object: import("zod").ZodString;
        record: import("zod").ZodRecord<import("zod").ZodString, import("zod").ZodUnion<[import("zod").ZodString, import("zod").ZodNumber, import("zod").ZodBoolean, import("zod").ZodNull]>>;
    }, "strip", import("zod").ZodTypeAny, {
        object: string;
        spaceId: string;
        record: Record<string, string | number | boolean | null>;
    }, {
        object: string;
        spaceId: string;
        record: Record<string, string | number | boolean | null>;
    }>;
    handler: typeof import("./crm.js").crmUpsert;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        leadId: import("zod").ZodString;
        accountId: import("zod").ZodOptional<import("zod").ZodString>;
        accountName: import("zod").ZodOptional<import("zod").ZodString>;
        createOpportunity: import("zod").ZodOptional<import("zod").ZodBoolean>;
        opportunityName: import("zod").ZodOptional<import("zod").ZodString>;
        ownerId: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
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
    handler: typeof import("./crm.js").crmConvertLead;
} | {
    name: string;
    description: string;
    inputSchema: import("zod").ZodObject<{
        spaceId: import("zod").ZodString;
        object: import("zod").ZodString;
        id: import("zod").ZodString;
        dryRun: import("zod").ZodDefault<import("zod").ZodBoolean>;
        confirmToken: import("zod").ZodOptional<import("zod").ZodString>;
    }, "strip", import("zod").ZodTypeAny, {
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
    handler: typeof import("./crm.js").crmDelete;
})[];
/** MCP の tools/list が返す1件分の形 */
export interface ToolListEntry {
    name: string;
    description: string;
    inputSchema: {
        type: 'object';
        properties: Record<string, {
            type: string;
            description: string;
        }>;
        required: string[];
    };
}
/**
 * tools/list の中身を作る。zod スキーマを JSON Schema に直す唯一の場所。
 *
 * isAllowed を渡すと、そのツールだけを返す（リモートMCPは許可リストで絞る）。
 * 呼び出し側でこの変換を書き直さないこと（形がずれると AI の引数が合わなくなる）。
 */
export declare function toolListPayload(isAllowed?: (name: string) => boolean): ToolListEntry[];
export declare function registerTools(server: Server): void;
//# sourceMappingURL=index.d.ts.map