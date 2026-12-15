import type {AgentToolResult, ExtensionAPI, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {SubagentCoordinator} from "../../subagents/SubagentCoordinator";
import type {SubagentStatusMode} from "../../subagents/types";
import {
    type SubagentToolDetails,
    subagentToolResult,
} from "../../subagents/SubagentToolResult";
import {
    arraySchema,
    enumSchema,
    numberSchema,
    objectSchema,
    stringSchema,
} from "../types";
import type {ToolPresentationSpec} from "../../tui/tool/ToolPresentation";
import {ToolArgumentPlacement, ToolTextDirection} from "../../tui/tool/ToolPresentation";
import {ToolDisplayRows} from "../../tui/tool/ToolDisplayRows";
import {ThemeColor} from "../../tui/Color";

type StatusToolInput = {jobIds?: string[]; waitSeconds?: number; mode?: SubagentStatusMode; afterJobId?: string};
type CoordinatorProvider = () => SubagentCoordinator;

const STATUS_PRESENTATION = {
    toolName: "subagent_status",
    arguments: [
        {
            key: "jobIds",
            placement: ToolArgumentPlacement.TITLE_PRIMARY,
            color: ThemeColor.text,
            format: (value) => Array.isArray(value) && value.length > 0 ? value.join(", ") : "all jobs",
        },
        {
            key: "mode",
            placement: ToolArgumentPlacement.TITLE_SECONDARY,
            format: (value) => ` (${String(value)})`,
        },
        {
            key: "waitSeconds",
            placement: ToolArgumentPlacement.TITLE_SECONDARY,
            format: (value) => ` (wait ${String(value)}s)`,
        },
        {key: "afterJobId", label: "after"},
    ],
    result: {direction: ToolTextDirection.TAIL, previewLines: 8},
} satisfies ToolPresentationSpec<StatusToolInput>;

export class SubagentStatusTool {
    private readonly definition: ToolDefinition<any, any>;
    private registered = false;

    constructor(
        private readonly pi: ExtensionAPI,
        coordinator: CoordinatorProvider,
        displayRows: ToolDisplayRows,
    ) {
        this.definition = createDefinition(coordinator, displayRows) as unknown as ToolDefinition<any, any>;
    }

    register(): void {
        if (this.registered) throw new Error("Subagent status tool is already registered");
        this.registered = true;
        this.pi.registerTool(this.definition);
    }

    toolDefinition(): ToolDefinition<any, any> {
        return this.definition;
    }
}

function createDefinition(
    coordinator: CoordinatorProvider,
    displayRows: ToolDisplayRows,
): ToolDefinition<any, SubagentToolDetails> {
    return {
        name: "subagent_status",
        label: "Subagent status",
        description: "Inspect jobs by ID or omit jobIds for the descendant tree. Optionally wait until all (default) or the first selected job is idle or terminal. Large results return a continuation.",
        ...displayRows.bind(STATUS_PRESENTATION),
        parameters: objectSchema({
            jobIds: arraySchema(
                stringSchema("Subagent job id"),
                "Jobs to inspect; omit for the invoking agent's scoped descendant tree",
            ),
            waitSeconds: numberSchema("Maximum wall-clock seconds to wait, including policy approvals. Expiry returns a snapshot without stopping jobs.", 0, 3_600, 0),
            mode: enumSchema(["all", "first"], "Wait for all selected jobs or the first idle/terminal job; already settled jobs count immediately", "all"),
            afterJobId: stringSchema("Continue a status page after this job ID with the same selection"),
        }),
        async execute(_id, params, signal, onUpdate): Promise<AgentToolResult<SubagentToolDetails>> {
            const input = params as StatusToolInput;
            const page = {tree: !input.jobIds?.length, afterJobId: input.afterJobId};
            const jobs = await coordinator().status(
                input.jobIds,
                input.waitSeconds ?? 0,
                signal,
                onUpdate ? (updates) => onUpdate(subagentToolResult(updates, page)) : undefined,
                input.mode ?? "all",
            );
            return subagentToolResult(jobs, page);
        },
    };
}
