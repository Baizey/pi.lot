import type {ExtensionAPI, ExtensionContext} from "@earendil-works/pi-coding-agent";
import {PilotSessionRuntime, PilotSessionRuntimeInterface} from "./runtime/PilotSessionRuntime.js";
import {BashTool} from "./tools/builtin/BashTool";
import {EditTool} from "./tools/builtin/EditTool";
import {ReadTool} from "./tools/builtin/ReadTool";
import {WriteTool} from "./tools/builtin/WriteTool";
import {PolicyCommand} from "./commands/PolicyCommand.js";
import {PolicySlips} from "./policy/PolicySlips.js";
import {PolicyDefaultsCommand} from "./commands/PolicyDefaultsCommand.js";
import {SubagentDefaultsCommand} from "./commands/SubagentDefaultsCommand.js";
import {DisplayCommand} from "./commands/DisplayCommand.js";
import {SandboxingCommand} from "./commands/SandboxingCommand.js";
import {ServerCommand} from "./commands/ServerCommand.js";
import {ServerService} from "./server/ServerService.js";
import {ServerSessionLifecycle} from "./server/ServerSessionLifecycle.js";
import {recordMainSessionIdentity} from "./sessions/SessionIdentity.js";
import {McpExtension, type McpExtensionInterface} from "./mcp/McpExtension.js";
import {SubagentRuntime} from "./subagents/SubagentRuntime.js";
import {SubagentCompaction} from "./subagents/SubagentCompaction.js";
import {setDelegationGuidance} from "./subagents/DelegationGuidance.js";
import type {SubagentToolProviders} from "./subagents/SubagentToolCatalog.js";
import type {SubagentModelPerformanceRanker} from "./subagents/SubagentModelResolver.js";
import type {SubagentDefaultsStore} from "./subagents/SubagentDefaults.js";
import {SubagentSpawnTool} from "./tools/subagent/SubagentSpawnTool";
import {SubagentStatusTool} from "./tools/subagent/SubagentStatusTool";
import {SubagentMessageTool} from "./tools/subagent/SubagentMessageTool";
import {SubagentStopTool} from "./tools/subagent/SubagentStopTool";
import {ToolDisplayRows} from "./tui/tool/ToolDisplayRows.js";
import type {ToolDisplayViews} from "./tui/tool/ToolDisplayMode.js";
import {DisplayDefaultsRuntime, type DisplayDefaultsStore} from "./tui/tool/DisplayDefaults.js";
import {TranscriptDisplayRuntime} from "./tui/TranscriptDisplayRuntime.js";
import {WebSearchTool} from "./tools/web-search/WebSearchTool.js";
import {ArchiveTools} from "./tools/server/ArchiveTools.js";
import {SubagentUiRuntime} from "./tui/subagent/SubagentUiRuntime.js";
import {ThinkingLevelUiRuntime} from "./tui/ThinkingLevelUiRuntime.js";
import {PilotDocumentation} from "./runtime/PilotDocumentation.js";
import {CodemodeExtension} from "./tools/codemode/CodemodeExtension.js";
import {PersonaCommand} from "./personas/PersonaCommand.js";
import {registerPersonaManageTool} from "./personas/PersonaManageTool.js";
import {PersonaStore} from "./personas/PersonaStore.js";
import {RoleCommand} from "./roles/RoleCommand.js";
import {RoleLibrary} from "./roles/RoleStore.js";
import {roleManageTool, roleReadTool} from "./roles/RoleTools.js";
import {PilotHumanWaits} from "./herdr/PilotHumanWaits.js";
import {MemoryCommand} from "./commands/MemoryCommand.js";
import {MemoryRuntime} from "./memory/MemoryRuntime.js";
import {memoryTool} from "./memory/Librarian.js";

export type PilotExtensionOptions = {
    createSessionRuntime?: (ctx: ExtensionContext) => PilotSessionRuntimeInterface;
    createMcpExtension?: (pi: ExtensionAPI, displayRows: ToolDisplayRows) => McpExtensionInterface;
    subagentModelRanker?: SubagentModelPerformanceRanker;
    subagentDefaultsStore?: SubagentDefaultsStore;
    toolDisplayViews?: ToolDisplayViews;
    displayDefaultsStore?: DisplayDefaultsStore;
};

// noinspection JSUnusedGlobalSymbols
export default function pilotExtension(pi: ExtensionAPI): void {
    new PilotExtension(pi).register();
}

export class PilotExtension {
    private readonly createSessionRuntime: PilotExtensionOptions["createSessionRuntime"];
    private humanWaits: PilotHumanWaits | undefined;
    private readonly displayRows = new ToolDisplayRows();
    private readonly displayDefaultsStore: DisplayDefaultsStore | undefined;
    private readonly initialDisplayViews: ToolDisplayViews | undefined;
    private displayDefaults: DisplayDefaultsRuntime | undefined;
    private readonly documentation = new PilotDocumentation();
    private readonly transcriptDisplayRuntime: TranscriptDisplayRuntime;
    private readonly thinkingLevelUiRuntime: ThinkingLevelUiRuntime;
    private readonly builtinTools: readonly (BashTool | WebSearchTool | ReadTool | EditTool | WriteTool)[];
    private readonly archiveTools: ArchiveTools;
    private readonly memoryCommand: MemoryCommand;
    private readonly lookup: ReturnType<typeof memoryTool>;
    private readonly roles = new RoleLibrary();
    private readonly policySlips = new PolicySlips();
    private readonly roleLookup = roleReadTool(this.roles, this.displayRows);
    private readonly serverCommand: ServerCommand;
    private readonly serverLifecycle: ServerSessionLifecycle;
    private readonly mcpExtension: McpExtensionInterface;
    private readonly subagentRuntime: SubagentRuntime;
    private readonly subagentUiRuntime: SubagentUiRuntime;
    private readonly subagentTools: readonly (
        SubagentSpawnTool | SubagentStatusTool | SubagentMessageTool | SubagentStopTool
    )[];
    private sessionRuntime: PilotSessionRuntimeInterface | undefined;
    private sessionStartupError: Error | undefined;
    private sessionShutdown: Promise<void> | undefined;
    private registered = false;

    constructor(
        private readonly pi: ExtensionAPI,
        options: PilotExtensionOptions = {},
    ) {
        this.createSessionRuntime = options.createSessionRuntime;
        this.displayDefaultsStore = options.displayDefaultsStore;
        this.initialDisplayViews = options.toolDisplayViews;
        if (options.toolDisplayViews) {
            this.displayRows.modes.setViews(options.toolDisplayViews.normal, options.toolDisplayViews.alternate);
        }
        this.transcriptDisplayRuntime = new TranscriptDisplayRuntime(pi, this.displayRows);
        this.thinkingLevelUiRuntime = new ThinkingLevelUiRuntime((tui) => this.transcriptDisplayRuntime.attach(tui));
        const runtimeProvider = () => this.requireSessionRuntime();
        this.builtinTools = [
            new BashTool(pi, runtimeProvider, this.displayRows),
            new WebSearchTool(pi, runtimeProvider, this.displayRows),
            new ReadTool(pi, runtimeProvider, this.displayRows),
            new EditTool(pi, runtimeProvider, this.displayRows),
            new WriteTool(pi, runtimeProvider, this.displayRows),
        ];
        const server = new ServerService();
        const memory = new MemoryRuntime(undefined, (usage) => pi.appendUsage(usage));
        this.lookup = memoryTool(() => memory.open(), (usage) => pi.appendUsage(usage), this.displayRows);
        this.archiveTools = new ArchiveTools(pi, runtimeProvider, this.displayRows, {server});
        this.serverCommand = new ServerCommand(pi, server, (request) => this.humanWaits?.begin("server-auth", request));
        this.serverLifecycle = new ServerSessionLifecycle(pi, server, () => this.stopSession());
        this.mcpExtension = (
            options.createMcpExtension
            ?? ((extensionApi, displayRows) => new McpExtension(extensionApi, {displayRows}))
        )(pi, this.displayRows);
        const coordinator = () => this.subagentRuntime.coordinator();
        const subagentDefaults = () => this.subagentRuntime.defaults().values;
        this.subagentTools = [
            new SubagentSpawnTool(pi, coordinator, subagentDefaults, this.displayRows, this.roles),
            new SubagentStatusTool(pi, coordinator, this.displayRows),
            new SubagentMessageTool(pi, coordinator, this.displayRows),
            new SubagentStopTool(pi, coordinator, this.displayRows),
        ];
        const toolProviders: SubagentToolProviders = {
            builtins: () => [...this.builtinTools.map((tool) => tool.toolDefinition()), this.lookup],
            mcp: () => this.mcpExtension.toolDefinitions(),
            delegate: () => [...this.subagentTools.map((tool) => tool.toolDefinition()), this.roleLookup],
        };
        this.subagentRuntime = new SubagentRuntime(toolProviders, {
            modelRanker: options.subagentModelRanker,
            defaultsStore: options.subagentDefaultsStore,
            appendUsage: (record) => this.pi.appendUsage(record),
        });
        this.subagentUiRuntime = new SubagentUiRuntime();
        this.memoryCommand = new MemoryCommand(pi, memory, this.subagentRuntime);
    }

    register(): void {
        if (this.registered) throw new Error("pi.lot extension is already registered");
        this.registered = true;

        const runtimeProvider = () => this.requireSessionRuntime();
        this.transcriptDisplayRuntime.register();
        this.serverLifecycle.registerPreparation();
        for (const tool of this.builtinTools) tool.register();
        new PolicyDefaultsCommand(this.pi, runtimeProvider).register();
        new PolicyCommand(this.pi, this.policySlips, () => runtimeProvider().policyRuntime).register();
        new SubagentDefaultsCommand(
            this.pi,
            () => this.subagentRuntime.defaults(),
            () => this.subagentRuntime.availableModels(),
            (level) => this.subagentRuntime.resolveAutomaticModel(level),
        ).register();
        new DisplayCommand(this.pi, () => this.requireDisplayDefaults()).register();
        new SandboxingCommand(this.pi, runtimeProvider).register();
        this.serverCommand.register();
        this.pi.registerTool(this.lookup);
        this.memoryCommand.register();
        this.archiveTools.register();
        new CodemodeExtension(this.pi, this.displayRows).register();
        this.mcpExtension.register();
        for (const tool of this.subagentTools) tool.register();

        this.pi.on("session_start", (_event, ctx) => this.startSession(ctx));
        const personas = new PersonaStore();
        new PersonaCommand(this.pi, personas).register();
        registerPersonaManageTool(this.pi, personas, this.displayRows);
        const roleCommand = new RoleCommand(this.pi, this.roles);
        roleCommand.register();
        this.pi.registerTool(this.roleLookup);
        this.pi.registerTool(roleManageTool(this.roles, () => this.serverLifecycle.scheduleRoleSync(), this.displayRows));
        new SubagentCompaction(this.pi, () => this.subagentRuntime.coordinator()).register();
        this.pi.on("before_agent_start", (event, ctx) => {
            if (event.messageType === "user") {
                this.sessionRuntime?.policyRuntime.updatePolicyPrincipalContext(
                    ctx.sessionManager.getSessionId(),
                    {task: event.prompt},
                );
            }
            event.systemPromptOptions.sections.pilot_docs = this.documentation.routingPrompt();
            setDelegationGuidance(this.pi, event.systemPromptOptions.sections);
            const role = roleCommand.promptSection(ctx);
            if (role) event.systemPromptOptions.sections.pilot_role = role;
            else delete event.systemPromptOptions.sections.pilot_role;
        });
        this.pi.on("thinking_level_select", () => this.thinkingLevelUiRuntime.update());
        this.pi.on("model_select", () => this.thinkingLevelUiRuntime.update());
        this.pi.on("session_compact", () => this.displayRows.clear());
        this.pi.on("session_tree", () => this.displayRows.clear());
        this.pi.on("session_shutdown", () => this.stopSession());
        // Pi awaits hooks in registration order: enqueue after local writers close.
        this.serverLifecycle.register();
    }

    private async startSession(ctx: ExtensionContext): Promise<void> {
        if (this.sessionRuntime) throw new Error("pi.lot session runtime is already started");
        this.sessionShutdown = undefined;
        this.sessionStartupError = undefined;
        const humanWaits = this.humanWaits = new PilotHumanWaits(this.pi.events);
        let runtime: PilotSessionRuntimeInterface | undefined;
        try {
            recordMainSessionIdentity(this.pi, ctx.sessionManager);
            this.serverLifecycle.captureSource(ctx);
            runtime = this.createSessionRuntime?.(ctx) ?? new PilotSessionRuntime(ctx, {
                policySlips: this.policySlips,
                onHumanPolicyWaitChange: (active) => humanWaits.setPolicyWaiting(active),
            });
            this.sessionRuntime = runtime;
            await runtime.start?.();
            await this.startOwnedExtensions(ctx);
        } catch (error) {
            humanWaits.close();
            if (this.humanWaits === humanWaits) this.humanWaits = undefined;
            this.sessionStartupError = error instanceof Error ? error : new Error(String(error));
            this.sessionRuntime = undefined;
            this.displayDefaults = undefined;
            const failures: unknown[] = [error];
            try {
                await this.stopOwnedExtensions();
            } catch (cleanupError) {
                failures.push(cleanupError);
            }
            this.displayRows.clear();
            try {
                await runtime?.close();
            } catch (cleanupError) {
                failures.push(cleanupError);
            }
            if (failures.length > 1) {
                throw new AggregateError(failures,
                    `pi.lot startup failed: ${this.sessionStartupError.message}; cleanup also failed.`, {cause: error});
            }
            throw error;
        }
    }

    private stopSession(): Promise<void> {
        return this.sessionShutdown ??= this.closeSession();
    }

    private async closeSession(): Promise<void> {
        this.humanWaits?.close();
        this.humanWaits = undefined;
        const runtime = this.sessionRuntime;
        runtime?.beginShutdown();
        try {
            await this.stopOwnedExtensions();
        } finally {
            if (this.sessionRuntime === runtime) this.sessionRuntime = undefined;
            this.displayDefaults = undefined;
            this.displayRows.clear();
            await runtime?.close();
        }
    }

    private async startOwnedExtensions(ctx: ExtensionContext): Promise<void> {
        this.displayDefaults = new DisplayDefaultsRuntime(this.displayRows.modes, this.displayDefaultsStore);
        if (this.initialDisplayViews) {
            this.displayDefaults.setViews(this.initialDisplayViews.normal, this.initialDisplayViews.alternate);
        }
        await this.mcpExtension.startSession(ctx);
        await this.subagentRuntime.startSession(ctx, this.requireSessionRuntime().policyRuntime);
        await this.subagentUiRuntime.startSession(ctx, this.subagentRuntime.coordinator());
        this.transcriptDisplayRuntime.startSession(ctx);
        this.thinkingLevelUiRuntime.startSession(ctx);
    }

    private async stopOwnedExtensions(): Promise<void> {
        let firstError: unknown;
        try {
            await this.memoryCommand.stopSession();
        } catch (error) {
            firstError = error;
        }
        try {
            this.transcriptDisplayRuntime.stopSession();
        } catch (error) {
            firstError ??= error;
        }
        try {
            this.thinkingLevelUiRuntime.stopSession();
        } catch (error) {
            firstError ??= error;
        }
        try {
            await this.subagentUiRuntime.stopSession();
        } catch (error) {
            firstError ??= error;
        }
        try {
            await this.subagentRuntime.stopSession();
        } catch (error) {
            firstError ??= error;
        }
        try {
            await this.mcpExtension.stopSession();
        } catch (error) {
            firstError ??= error;
        }
        if (firstError !== undefined) throw firstError;
    }

    private requireDisplayDefaults(): DisplayDefaultsRuntime {
        if (!this.displayDefaults) throw new Error("pi.lot display defaults are not available before session startup");
        return this.displayDefaults;
    }

    private requireSessionRuntime(): PilotSessionRuntimeInterface {
        if (!this.sessionRuntime) {
            if (this.sessionStartupError) {
                throw new Error(
                    `pi.lot session runtime is not available because startup failed: ${this.sessionStartupError.message}. `
                    + "Correct the startup failure, then run /reload or restart Pi.",
                    {cause: this.sessionStartupError},
                );
            }
            throw new Error("pi.lot session runtime is not available. Run /reload or restart Pi to initialize it.");
        }
        return this.sessionRuntime;
    }
}
