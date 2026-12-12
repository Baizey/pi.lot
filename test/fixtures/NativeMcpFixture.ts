import type {
    ExtensionAPI,
    ExtensionContext,
    ExtensionEvent,
    ExtensionHandler,
    McpServerConfig,
    McpTransportFactory,
    ToolDefinition,
    ToolRendererResolver,
    ToolRenderers,
} from "@earendil-works/pi-coding-agent";

type Transport = ReturnType<McpTransportFactory>;
type Message = Parameters<Transport["send"]>[0];
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
type PendingNamespace = ReturnType<ExtensionAPI["getPendingNamespaces"]>[number];

export class NativeMcpFixture {
    readonly tools = new Map<string, ToolDefinition>();
    readonly commands = new Map<string, Command>();
    readonly rendererResolvers: ToolRendererResolver[] = [];
    readonly notifications: Array<{message: string; type?: string}> = [];
    readonly handlers = new Map<string, Set<ExtensionHandler<ExtensionEvent, unknown>>>();
    readonly calls: Array<{method: string; params: unknown}> = [];
    readonly registeredServers = new Map<string, McpServerConfig>();
    private readonly pendingNamespaces = new Map<string, PendingNamespace>();
    active: string[] = [];
    closes = 0;
    startWait: Promise<void> | undefined;
    readonly serverStartWaits = new Map<string, Promise<void>>();
    toolNames: string[] | undefined;
    rejectInitialize = false;
    callResult: unknown = {content: [{type: "text", text: "fixture result"}], structuredContent: {ok: true}};
    private transports: Transport[] = [];
    private toolList = [
        {name: "echo", description: "Echo", inputSchema: {type: "object", properties: {}}, annotations: {readOnlyHint: true}},
        {name: "blocked", inputSchema: {type: "object", properties: {}}},
    ];
    private notifyToolsChanged: (() => void) | undefined;

    readonly ctx = {
        cwd: process.cwd(),
        mode: "print",
        hasUI: false,
        isProjectTrusted: () => false,
        ui: {
            notify: (message: string, type?: string) => { this.notifications.push({message, type}); },
        },
    } as unknown as ExtensionContext;

    readonly pi = {
        on: (name: string, handler: ExtensionHandler<ExtensionEvent, unknown>) => {
            const handlers = this.handlers.get(name) ?? new Set();
            this.handlers.set(name, handlers);
            handlers.add(handler);
            return () => { handlers.delete(handler); };
        },
        registerTool: (tool: ToolDefinition) => {
            this.tools.set(tool.name, tool);
            if ((tool.exposure === undefined || tool.exposure === "direct") && tool.defaultActive !== false) {
                this.active = [...new Set([...this.active, tool.name])];
            }
        },
        registerToolRenderer: (resolver: ToolRendererResolver) => { this.rendererResolvers.push(resolver); },
        registerCommand: (name: string, command: Command) => { this.commands.set(name, command); },
        getMcpServers: () => [...this.registeredServers].map(([name, config]) => ({name, config, extensionPath: "fixture-extension"})),
        getSettings: () => ({}),
        registerPendingNamespace: ((namespace, ready) => {
            const entry = {namespace, ready: ready.then(() => undefined)};
            this.pendingNamespaces.set(namespace.name, entry);
            const settle = () => {
                if (this.pendingNamespaces.get(namespace.name) === entry) this.pendingNamespaces.delete(namespace.name);
            };
            void entry.ready.then(settle, settle);
        }) satisfies ExtensionAPI["registerPendingNamespace"],
        getPendingNamespaces: () => [...this.pendingNamespaces.values()],
        getAllTools: () => [...this.tools.values()],
        getActiveTools: () => this.active,
        setActiveTools: (tools: string[]) => { this.active = tools; },
    } as unknown as ExtensionAPI;

    readonly createTransport: McpTransportFactory = (entry) => {
        const listeners = new Set<Parameters<Transport["onMessage"]>[0]>();
        const closes = new Set<Parameters<Transport["onClose"]>[0]>();
        let closed = false;
        const deliver = (message: Message) => {
            if (!closed) for (const listener of listeners) listener(message);
        };
        if (entry.name === "demo") {
            this.notifyToolsChanged = () => deliver({jsonrpc: "2.0", method: "notifications/tools/list_changed"});
        }
        const transport: Transport = {
            start: async () => {
                if (entry.name === "offline") throw new Error("fixture offline");
                await (this.serverStartWaits.get(entry.name) ?? this.startWait);
            },
            onMessage(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
            onError() { return () => {}; },
            onClose(listener) { closes.add(listener); return () => { closes.delete(listener); }; },
            close: async () => {
                if (closed) return;
                closed = true;
                this.closes++;
                for (const listener of closes) listener();
            },
            send: async (message) => {
                if (!("method" in message) || !("id" in message)) return;
                this.calls.push({method: message.method, params: message.params});
                let result: unknown;
                switch (message.method) {
                    case "initialize":
                        if (this.rejectInitialize) {
                            queueMicrotask(() => deliver({jsonrpc: "2.0", id: message.id,
                                error: {code: -32601, message: "Method not found"}}));
                            return;
                        }
                        result = {
                            protocolVersion: "2025-11-25", capabilities: {tools: {}, resources: {}},
                            serverInfo: {name: "fixture", version: "1"}, instructions: "Fixture namespace instructions",
                        };
                        break;
                    case "server/discover":
                        result = {supportedVersions: ["2026-07-28"], capabilities: {tools: {}},
                            instructions: "Fixture stateless instructions"};
                        break;
                    case "tools/list":
                        result = {tools: this.toolNames
                            ? this.toolNames.map((name) => ({name, inputSchema: {type: "object", properties: {}}}))
                            : this.toolList};
                        break;
                    case "tools/call":
                        result = this.callResult;
                        break;
                    case "resources/list":
                        result = {resources: [{name: "note", uri: "fixture://note"}]};
                        break;
                    case "resources/templates/list":
                        result = {resourceTemplates: []};
                        break;
                    case "resources/read":
                        result = {contents: [{uri: "fixture://note", text: "fixture resource"}]};
                        break;
                    default:
                        throw new Error(`Unexpected fixture request: ${message.method}`);
                }
                queueMicrotask(() => deliver({jsonrpc: "2.0", id: message.id, result}));
            },
        };
        this.transports.push(transport);
        return transport;
    };

    async emit(name: string, fields: Record<string, unknown> = {}, ctx = this.ctx): Promise<void> {
        const event = {
            type: name,
            ...(name === "before_agent_start" ? {
                prompt: "fixture prompt", systemPrompt: "BASE", systemPromptOptions: {sections: {}},
            } : {}),
            ...fields,
        } as ExtensionEvent;
        for (const handler of this.handlers.get(name) ?? []) await handler(event, ctx);
    }

    renderers(name: string): ToolRenderers | undefined {
        const resolve = (index: number): ToolRenderers | undefined => {
            const resolver = this.rendererResolvers[index];
            return resolver ? resolver(name, () => resolve(index + 1)) : this.tools.get(name);
        };
        return resolve(0);
    }

    async changeTools(names: string[]): Promise<void> {
        this.toolList = this.toolList.filter((tool) => names.includes(tool.name));
        this.notifyToolsChanged?.();
        await new Promise<void>((resolve) => setImmediate(resolve));
    }

    async close(): Promise<void> {
        await Promise.all(this.transports.map((transport) => transport.close()));
    }
}
