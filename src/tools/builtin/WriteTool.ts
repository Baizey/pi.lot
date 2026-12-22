import {
    createWriteToolDefinition,
    type ExtensionAPI,
    type ToolDefinition,
    type WriteToolInput,
} from "@earendil-works/pi-coding-agent";
import type {ToolPresentationSpec} from "../../tui/tool/ToolPresentation";
import {ToolArgumentLayout, ToolArgumentPlacement, ToolTextDirection} from "../../tui/tool/ToolPresentation";
import {ThemeColor} from "../../tui/Color";
import {FileToolOperations} from "./FileToolOperations.js";
import type {PilotSessionRuntimeInterface} from "../../runtime/PilotSessionRuntime";
import {ToolDisplayRows} from "../../tui/tool/ToolDisplayRows";

const WRITE_PRESENTATION = {
    toolName: "write",
    arguments: [
        {
            key: "path",
            placement: ToolArgumentPlacement.TITLE_PRIMARY,
            color: ThemeColor.text,
        },
        {
            key: "content",
            layout: ToolArgumentLayout.BLOCK,
            direction: ToolTextDirection.HEAD,
            previewDirection: ToolTextDirection.TAIL,
        },
    ],
} satisfies ToolPresentationSpec<WriteToolInput>;

export class WriteTool {
    private definition: ToolDefinition<any, any> | undefined;
    private registered = false;

    constructor(
        private readonly pi: ExtensionAPI,
        private readonly runtimeProvider: () => PilotSessionRuntimeInterface,
        private readonly displayRows: ToolDisplayRows,
    ) {
    }

    register(): void {
        if (this.registered) throw new Error("Write tool is already registered");
        this.registered = true;
        this.pi.registerTool(this.toolDefinition());
    }

    toolDefinition(): ToolDefinition<any, any> {
        if (this.definition) return this.definition;
        const definition = createWriteToolDefinition(process.cwd());
        const renderers = this.displayRows.bind(WRITE_PRESENTATION);
        const execute: typeof definition.execute = async (toolCallId, params, signal, onUpdate, ctx) => {
            const files = new FileToolOperations(
                this.runtimeProvider().policyRuntime, ctx.sessionManager.getSessionId(), toolCallId, signal,
            );
            const write = createWriteToolDefinition(ctx.cwd, {operations: files.write()});
            return write.execute(toolCallId, params, signal, onUpdate, ctx);
        };
        this.definition = {
            ...definition,
            ...renderers,
            execute,
        } as unknown as ToolDefinition<any, any>;
        return this.definition;
    }
}
