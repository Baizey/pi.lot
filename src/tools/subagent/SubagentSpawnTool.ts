import path from "node:path";
import type {AgentToolResult, ExtensionAPI, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {SubagentCoordinator} from "../../subagents/SubagentCoordinator";
import {resolveRole} from "../../roles/RoleCatalog.js";
import type {RoleLibrary} from "../../roles/RoleStore.js";
import type {SubagentDefaultValues} from "../../subagents/SubagentDefaults.js";
import {SUBAGENT_SPAWN_TOOL} from "../../subagents/DelegationGuidance.js";
import {
    DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
    MAX_SUBAGENT_TIMEOUT_SECONDS,
} from "../../subagents/SubagentBudgets.js";
import {
    SubagentReasoningAmount,
    SubagentReasoningSkill,
} from "../../subagents/SubagentReasoning.js";
import {
    AGENT_CAPABILITIES,
    type AgentCapability,
} from "../../subagents/AgentCapability.js";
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
import {
    ToolArgumentLayout,
    ToolArgumentPlacement,
    ToolTextDirection,
} from "../../tui/tool/ToolPresentation";
import {ToolDisplayRows} from "../../tui/tool/ToolDisplayRows";
import {ThemeColor} from "../../tui/Color";

type SpawnToolInput = {
    task: string;
    role?: string;
    roleProfile?: string;
    capabilities?: AgentCapability[];
    cwd?: string;
    timeoutSeconds?: number;
    reasoning_skill: SubagentReasoningSkill;
    reasoning_amount: SubagentReasoningAmount;
    systemPrompt?: string;
    contextPaths?: string[];
};

type CoordinatorProvider = () => SubagentCoordinator;
type DefaultsProvider = () => Readonly<SubagentDefaultValues>;

const SPAWN_PRESENTATION = {
    toolName: SUBAGENT_SPAWN_TOOL,
    arguments: [
        {
            key: "role",
            placement: ToolArgumentPlacement.TITLE_PRIMARY,
            color: ThemeColor.text,
        },
        {key: "roleProfile", label: "saved role"},
        {
            key: "capabilities",
            format: (value) => Array.isArray(value) && value.length > 0 ? value.join(", ") : "(none)",
        },
        {key: "reasoning_skill", label: "reasoning skill"},
        {key: "reasoning_amount", label: "reasoning amount"},
        {key: "cwd"},
        {key: "timeoutSeconds", label: "timeout", format: (value) => `${String(value)}s`},
        {
            key: "task",
            layout: ToolArgumentLayout.BLOCK,
            color: ThemeColor.text,
        },
        {
            key: "systemPrompt",
            label: "system prompt",
            layout: ToolArgumentLayout.BLOCK,
        },
        {
            key: "contextPaths",
            label: "context paths",
            layout: ToolArgumentLayout.BLOCK,
            format: (value) => Array.isArray(value) ? value.join("\n") : String(value),
        },
    ],
    result: {direction: ToolTextDirection.TAIL, previewLines: 8},
} satisfies ToolPresentationSpec<SpawnToolInput>;

export class SubagentSpawnTool {
    private readonly definition: ToolDefinition<any, any>;
    private registered = false;

    constructor(
        private readonly pi: ExtensionAPI,
        coordinator: CoordinatorProvider,
        defaults: DefaultsProvider,
        displayRows: ToolDisplayRows,
        roles?: RoleLibrary,
    ) {
        this.definition = createDefinition(coordinator, defaults, displayRows, roles) as unknown as ToolDefinition<any, any>;
    }

    register(): void {
        if (this.registered) throw new Error("Subagent spawn tool is already registered");
        this.registered = true;
        this.pi.registerTool(this.definition);
    }

    toolDefinition(): ToolDefinition<any, any> {
        return this.definition;
    }
}

function createDefinition(
    coordinator: CoordinatorProvider,
    defaults: DefaultsProvider,
    displayRows: ToolDisplayRows,
    roles?: RoleLibrary,
): ToolDefinition<any, SubagentToolDetails> {
    return {
        name: SUBAGENT_SPAWN_TOOL,
        label: "Spawn subagent",
        description: "Start a retained child-agent conversation with abstract reasoning capabilities and return its job ID immediately. Policy-area capabilities snapshot the parent's matching policy state; MCP and delegation are hard capabilities.",
        promptSnippet: "Delegate independent work to a retained in-process child-agent conversation with explicit reasoning and mechanism capabilities.",
        ...displayRows.bind(SPAWN_PRESENTATION),
        parameters: objectSchema({
            task: stringSchema("Task to delegate"),
            role: stringSchema("Concise ad hoc job title; required if no saved role is selected", 120),
            ...(roles ? {roleProfile: stringSchema("Optional saved role ID from role_lookup", 36)} : {}),
            capabilities: arraySchema(
                enumSchema([...AGENT_CAPABILITIES], "Capability"),
                "Policy areas to inherit plus optional MCP and delegation capabilities",
                [],
            ),
            cwd: stringSchema("Child working directory; relative paths resolve from the current tool context"),
            timeoutSeconds: numberSchema("Execution timeout for each child turn, excluding policy approval waits", 1, MAX_SUBAGENT_TIMEOUT_SECONDS, DEFAULT_SUBAGENT_TIMEOUT_SECONDS),
            reasoning_skill: enumSchema(
                Object.values(SubagentReasoningSkill),
                "Model reasoning skill; min favors cost and max favors estimated performance",
            ),
            reasoning_amount: enumSchema(
                Object.values(SubagentReasoningAmount),
                "Reasoning effort for the selected model",
            ),
            systemPrompt: stringSchema("Optional additional child instructions", 100_000),
            contextPaths: arraySchema(stringSchema("Suggested context path"), "Suggested context paths"),
        }, ["task", ...(roles ? [] : ["role"]), "reasoning_skill", "reasoning_amount"]),
        prepareArguments(args) {
            if (!args || typeof args !== "object" || Array.isArray(args) || !("mode" in args)) return args;
            const {mode: _legacyMode, ...current} = args as Record<string, unknown>;
            return current;
        },
        async execute(_id, params, signal, _onUpdate, ctx): Promise<AgentToolResult<SubagentToolDetails>> {
            const input = params as SpawnToolInput;
            signal?.throwIfAborted();
            if (input.roleProfile !== undefined && !roles) throw new Error("Saved roles are unavailable.");
            const profile = input.roleProfile !== undefined ? resolveRole(roles!.catalog(), input.roleProfile) : undefined;
            const role = input.role ?? profile?.title;
            if (!role) throw new Error("Specify a role title or a saved role ID.");
            const cwd = path.resolve(ctx.cwd, input.cwd ?? ".");
            const activeCoordinator = coordinator();
            const modelPreference = defaults()[input.reasoning_skill];
            const result = await activeCoordinator.spawn({
                parentAgentIdentifier: ctx.sessionManager.getSessionId(),
                task: input.task,
                role,
                ...(profile ? {roleProfile: profile} : {}),
                capabilities: input.capabilities ?? [],
                cwd,
                timeoutSeconds: input.timeoutSeconds ?? DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
                reasoningSkill: input.reasoning_skill,
                reasoningAmount: input.reasoning_amount,
                modelPreference,
                systemPrompt: input.systemPrompt,
                contextPaths: input.contextPaths?.map((entry) => path.resolve(cwd, entry)),
            }, signal);
            return subagentToolResult([result.job]);
        },
    };
}
