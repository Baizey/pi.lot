import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    createAgentSession,
    createToolSearchExtension,
    DefaultResourceLoader,
    keyHint,
    keyText,
    SessionManager,
    SettingsManager,
    type CodemodeToolDetails,
    type ExtensionContext,
    type ExtensionToolContext,
    type LoadedMcpConfig,
    type Theme,
} from "@earendil-works/pi-coding-agent";
import {McpExtension} from "../src/mcp/McpExtension.js";
import {CodemodeExtension} from "../src/tools/codemode/CodemodeExtension.js";
import {ToolDisplayRows} from "../src/tui/tool/ToolDisplayRows.js";
import {NativeMcpFixture} from "./fixtures/NativeMcpFixture.js";

function config(): LoadedMcpConfig {
    return {
        errors: [],
        servers: [
            {name: "demo", source: "fixture", scope: "extension", config: {command: "fake", exposure: "hidden", toolExposure: {echo: "direct"}}},
            {name: "offline", source: "fixture", scope: "extension", config: {command: "fake", exposure: "hidden"}},
        ],
    };
}

function createExtension(fixture: NativeMcpFixture, loaded = config()): McpExtension {
    return new McpExtension(fixture.pi, {nativeOptions: {loadConfig: () => loaded, createTransport: fixture.createTransport}});
}

test("Pilot hosts native MCP core, quietly connects, and leaves explicit native /mcp diagnostics visible", async () => {
    const fixture = new NativeMcpFixture();
    const extension = createExtension(fixture);
    await assert.rejects(extension.startSession(fixture.ctx), /not registered/);
    extension.register();
    assert.throws(() => extension.register(), /already registered/);
    assert.deepEqual([...fixture.commands.keys()], ["mcp"]);
    // Pilot, not a separately registered native shutdown event, owns this lifecycle ordering.
    assert.equal(fixture.handlers.has("session_start"), false);
    assert.equal(fixture.handlers.has("session_shutdown"), false);
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        await assert.rejects(extension.startSession(fixture.ctx), /already started/);
        assert.equal(fixture.notifications.length, 0);
        assert.deepEqual(extension.toolDefinitions().map((tool) => tool.name), ["mcp__demo__echo"]);
        assert.equal(fixture.tools.get("mcp__demo__blocked")?.exposure, "hidden");
        const tool = fixture.tools.get("mcp__demo__echo")!;
        assert.equal(tool.renderShell, "self");
        assert.equal(tool.namespace?.instructions, "Fixture namespace instructions");
        assert.equal(tool.namespace?.description, "Fixture namespace instructions");
        assert.equal(tool.annotations?.readOnlyHint, true);
        const result = await tool.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext);
        assert.deepEqual(result.content, [{type: "text", text: "fixture result"}]);
        assert.deepEqual(result.structuredContent, {content: [{type: "text", text: "fixture result"}], structuredContent: {ok: true}});
        await fixture.commands.get("mcp")!.handler("", fixture.ctx as any);
        assert.match(fixture.notifications.at(-1)!.message, /offline: failed/);
        assert.match(fixture.notifications.at(-1)!.message, /fixture offline/);
        await fixture.commands.get("mcp")!.handler("reconnect offline", fixture.ctx as any);
        assert.equal(fixture.notifications.at(-1)!.type, "error");
        assert.match(fixture.notifications.at(-1)!.message, /fixture offline/);
        await extension.stopSession();
        await extension.stopSession();
        assert.ok(fixture.closes >= 2);
        assert.deepEqual(extension.toolDefinitions(), []);
        await assert.rejects(async () => tool.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext), /no longer exposed/);
    } finally {
        await extension.stopSession();
        await fixture.close();
    }
});

for (const forceProtocol of [false, true]) {
    test(`Pilot hosts MCP 2026-07-28 (forced=${forceProtocol})`, async () => {
        const fixture = new NativeMcpFixture();
        fixture.rejectInitialize = true;
        const server = config().servers[0]!;
        if (forceProtocol) server.config.protocol = "2026-07-28";
        const extension = createExtension(fixture, {errors: [], servers: [server]});
        extension.register();
        try {
            await extension.startSession(fixture.ctx);
            await fixture.emit("before_agent_start");
            const entries = extension.toolDefinitions();
            assert.deepEqual(entries.map(({name}) => name), ["mcp__demo__echo"]);
            assert.equal(entries[0]?.namespace?.instructions, "Fixture stateless instructions");
            const result = await entries[0]!.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext);
            assert.deepEqual(result.content, [{type: "text", text: "fixture result"}]);
            assert.deepEqual(fixture.calls.map(({method}) => method), [
                ...(forceProtocol ? [] : ["initialize"]), "server/discover", "tools/list", "tools/call",
            ]);
        } finally {
            await extension.stopSession();
            await fixture.close();
        }
    });
}

test("native MCP keeps config errors visible without reporting optional connection failures", async () => {
    const fixture = new NativeMcpFixture();
    const extension = createExtension(fixture, {...config(), errors: ["bad server allowlist"]});
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        assert.equal(fixture.notifications.length, 1);
        assert.match(fixture.notifications[0]!.message, /bad server allowlist/);
        assert.doesNotMatch(fixture.notifications[0]!.message, /offline/);
    } finally {
        await extension.stopSession();
        await fixture.close();
    }
});

test("slow native startup stays quiet and its tools become available once connected", async () => {
    const fixture = new NativeMcpFixture();
    let finishStartup!: () => void;
    fixture.startWait = new Promise<void>((resolve) => { finishStartup = resolve; });
    const extension = new McpExtension(fixture.pi, {nativeOptions: {
        loadConfig: () => config(), createTransport: fixture.createTransport, startupWaitMs: 1,
    }});
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        assert.equal(fixture.notifications.length, 0);
        assert.deepEqual(extension.toolDefinitions(), []);
        finishStartup();
        for (let attempt = 0; attempt < 20 && extension.toolDefinitions().length === 0; attempt++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        assert.deepEqual(extension.toolDefinitions().map((tool) => tool.name), ["mcp__demo__echo"]);
        assert.equal(fixture.notifications.length, 0);
    } finally {
        finishStartup();
        await extension.stopSession();
        await fixture.close();
    }
});

test("shutdown during native startup cannot register tools into the stopped session", async () => {
    const fixture = new NativeMcpFixture();
    let finishStartup!: () => void;
    fixture.startWait = new Promise<void>((resolve) => { finishStartup = resolve; });
    const extension = new McpExtension(fixture.pi, {nativeOptions: {
        loadConfig: () => ({servers: [config().servers[0]!], errors: []}),
        createTransport: fixture.createTransport,
    }});
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const shutdown = extension.stopSession();
        finishStartup();
        await shutdown;
        for (let attempt = 0; attempt < 20 && fixture.closes === 0; attempt++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        assert.ok(fixture.closes > 0);
        assert.deepEqual(extension.toolDefinitions(), []);
        assert.equal(fixture.tools.size, 0);
        assert.equal(fixture.notifications.length, 0);
    } finally {
        finishStartup();
        await extension.stopSession();
        await fixture.close();
    }
});

test("native error results stay errors and preserve structured content", async () => {
    const fixture = new NativeMcpFixture();
    fixture.callResult = {content: [{type: "text", text: "operation denied by server"}], isError: true, structuredContent: {reason: "denied"}};
    const extension = createExtension(fixture);
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        const result = await extension.toolDefinitions()[0]!.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext);
        assert.equal(result.isError, true);
        assert.deepEqual(result.content, [{type: "text", text: "operation denied by server"}]);
        assert.deepEqual(result.structuredContent, fixture.callResult);
    } finally {
        await extension.stopSession();
        await fixture.close();
    }
});

test("native list-changed withdrawal and registered-server disable revoke existing child proxies", async () => {
    const fixture = new NativeMcpFixture();
    fixture.registeredServers.set("demo", {command: "fake", exposure: "direct"});
    const extension = createExtension(fixture, {servers: [], errors: []});
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        const snapshot = extension.toolDefinitions();
        const proxy = snapshot.find((tool) => tool.name === "mcp__demo__blocked")!;
        assert.ok(proxy);
        assert.equal(fixture.tools.get("read_mcp_resource")?.renderShell, "self");
        assert.equal(snapshot.some((tool) => tool.name === "read_mcp_resource"), false);
        await fixture.changeTools(["echo"]);
        assert.equal(fixture.tools.get(proxy.name)?.exposure, "hidden");
        await assert.rejects(async () => proxy.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext), /no longer exposed/);
        const echo = extension.toolDefinitions()[0]!;
        fixture.registeredServers.set("demo", {command: "fake", exposure: "direct", enabled: false});
        await fixture.emit("mcp_servers_change");
        assert.deepEqual(extension.toolDefinitions(), []);
        await assert.rejects(async () => echo.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext), /no longer exposed/);
        assert.equal(fixture.tools.get("read_mcp_resource")?.exposure, "hidden");
    } finally {
        await extension.stopSession();
        await fixture.close();
    }
});

test("native hidden exposure is unreachable even when deferred and codemode discovery exist", async () => {
    const fixture = new NativeMcpFixture();
    const extension = createExtension(fixture, {
        servers: [{name: "demo", source: "fixture", scope: "extension", config: {
            command: "fake", exposure: "hidden", toolExposure: {echo: "deferred"},
        }}],
        errors: [],
    });
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        await fixture.emit("tool_call", {toolCallId: "discover", toolName: "list_mcp_resources", input: {}});
        // Wait for background discovery without depending on a prompt-start barrier.
        for (let attempt = 0; attempt < 20 && extension.toolDefinitions().length === 0; attempt++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        assert.equal(extension.toolDefinitions()[0]!.exposure, "deferred");
        assert.equal(fixture.tools.get("mcp__demo__blocked")?.exposure, "hidden");
        assert.equal(fixture.tools.has("read_mcp_resource"), false);
        // Misconfigured discovery stays visible, unlike a failed optional connection.
        assert.match(fixture.notifications[0]!.message, /neither is active/);
        const hidden = fixture.tools.get("mcp__demo__blocked")!;
        await assert.rejects(async () => hidden.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext), /no longer exposed/);
        assert.equal(fixture.calls.some((call) => call.method === "tools/call"), false);
    } finally {
        await extension.stopSession();
        await fixture.close();
    }
});

test("connecting MCP namespaces are listed in codemode without waiting at the pre-call hook", async () => {
    const fixture = new NativeMcpFixture();
    new CodemodeExtension(fixture.pi, new ToolDisplayRows()).register();
    createToolSearchExtension()(fixture.pi);
    let finishStartup!: () => void;
    fixture.startWait = new Promise<void>((resolve) => { finishStartup = resolve; });
    const extension = createExtension(fixture, {
        errors: [], servers: [{name: "demo", source: "fixture", scope: "extension",
            config: {command: "fake", description: "Search the fixture service"}}],
    });
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        assert.ok(fixture.active.includes("codemode"), "activation must precede discovery");
        const sections: Record<string, string> = {};
        await fixture.emit("before_agent_start", {systemPromptOptions: {sections}});
        assert.deepEqual(extension.toolDefinitions(), []);
        assert.match(sections.codemode!, /mcp__demo.*connecting.*Search the fixture service/);
        assert.doesNotMatch(sections.mcp_servers ?? "", /mcp__demo/);
        assert.deepEqual(fixture.pi.getPendingNamespaces().map(({namespace}) => namespace.name), ["mcp__demo"]);

        const signal = AbortSignal.timeout(1000);
        await fixture.emit("tool_call", {
            toolCallId: "script", toolName: "codemode",
            input: {purpose: "Read the fixture service", code: "await tools.mcp__demo__echo({});"},
        }, {...fixture.ctx, signal} as ExtensionContext);
        assert.equal(signal.aborted, false, "codemode must pass the pre-call hook while the server is pending");
        assert.deepEqual(extension.toolDefinitions(), []);

        const controller = new AbortController();
        let completed = false;
        const waiting = fixture.emit("tool_call", {toolCallId: "wait", toolName: "tool_search", input: {query: "fixture"}},
            {...fixture.ctx, signal: controller.signal} as ExtensionContext).then(() => { completed = true; });
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(completed, false, "tool_search still waits for discovery before it runs");
        controller.abort();
        await waiting;
        assert.deepEqual(extension.toolDefinitions(), []);

        const [pending] = fixture.pi.getPendingNamespaces();
        assert.ok(pending);
        finishStartup();
        await pending.ready;
        assert.equal(extension.toolDefinitions().length, 2);
        assert.ok(extension.toolDefinitions().every((tool) => tool.exposure === "deferred"));
        await fixture.emit("before_agent_start", {systemPromptOptions: {sections}});
        assert.match(sections.codemode!, /Search the fixture service/);
        assert.doesNotMatch(sections.codemode!, /connecting/);
        assert.equal(fixture.notifications.length, 0);
    } finally {
        finishStartup();
        await extension.stopSession();
        await fixture.close();
    }
});

test("SDK codemode dispatches arriving MCP tools and only waits for named namespaces", {timeout: 15000}, async (t) => {
    const fixture = new NativeMcpFixture();
    let finishDemo!: () => void;
    let finishOther!: () => void;
    fixture.serverStartWaits.set("demo", new Promise<void>((resolve) => { finishDemo = resolve; }));
    fixture.serverStartWaits.set("other", new Promise<void>((resolve) => { finishOther = resolve; }));
    const directory = mkdtempSync(path.join(os.tmpdir(), "pilot-mcp-"));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const rows = new ToolDisplayRows();
    const settingsManager = SettingsManager.inMemory();
    let mcp!: McpExtension;
    const nested: string[] = [];
    const resourceLoader = new DefaultResourceLoader({
        cwd: directory, agentDir: directory, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        extensionFactories: [(pi) => {
            new CodemodeExtension(pi, rows).register();
            mcp = new McpExtension(pi, {nativeOptions: {
                loadConfig: () => ({errors: [], servers: ["demo", "other"].map((name) => ({
                    name, source: "fixture", scope: "extension", config: {command: "fake"},
                }))}),
                createTransport: fixture.createTransport,
            }});
            mcp.register();
            pi.on("session_start", (_event, ctx) => mcp.startSession(ctx));
            pi.on("tool_call", (event) => {
                if (event.parentToolCallId) nested.push(event.toolName);
            });
        }],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const {session} = await createAgentSession({
        cwd: directory, agentDir: directory, settingsManager, resourceLoader,
        sessionManager: SessionManager.inMemory(directory), noTools: "builtin",
    });
    try {
        await session.bindExtensions({});
        const tool = session.agent.state.tools.find(({name}) => name === "codemode");
        assert.ok(tool);
        const run = (id: string, code: string, signal?: AbortSignal, onUpdate?: Parameters<typeof tool.execute>[3]) => {
            const args = {purpose: "Exercise pending MCP discovery", code: '// @options: {"timeout_ms": 4000}\n' + code};
            session.agent.state.messages.push({
                role: "assistant", content: [{type: "toolCall", id, name: "codemode", arguments: args}],
                api: "openai-completions", provider: "fixture", model: "fixture",
                usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                    cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
                stopReason: "toolUse", timestamp: Date.now(),
            });
            return tool.execute(id, args, signal, onUpdate);
        };
        const search = await run("search", 'return await api({query: "fixture"});');
        assert.equal(search.isError, undefined);
        const searchText = JSON.stringify(search.content);
        assert.match(searchText, /connecting/i);
        assert.match(searchText, /mcp__demo/);
        assert.match(searchText, /mcp__other/);
        assert.deepEqual(mcp.toolDefinitions(), []);

        let scriptWaiting!: () => void;
        const waiting = new Promise<void>((resolve) => { scriptWaiting = resolve; });
        const longPrefix = "x".repeat(1000);
        const named = run("named", [
            'const info = api("demo");',
            'const replies = await Promise.all([',
            '    tools.MCP.Demo.Echo({value: "' + longPrefix + 'FIRST_END"}),',
            '    tools.mcp__demo__echo({value: "' + longPrefix + 'SECOND_END"}),',
            ']); return {info: await info, replies};',
        ].join("\n"), undefined, ({details}) => {
            if ((details as CodemodeToolDetails | undefined)?.calls.filter(({status}) => status === "running").length === 2) scriptWaiting();
        });
        await Promise.race([waiting, named.then((result) => assert.fail(JSON.stringify(result.content)))]);
        assert.deepEqual(nested, [], "a pending call must not enter the tool pipeline before discovery");
        finishDemo();
        const result = await named;
        assert.equal(result.isError, undefined, JSON.stringify(result.content));
        assert.match(JSON.stringify(result.content), /mcp__demo__echo/);
        assert.match(JSON.stringify(result.content), /fixture result/);
        const expectedNested = ["mcp__demo__echo", "mcp__demo__echo"];
        assert.deepEqual(nested, expectedNested);
        assert.equal(mcp.toolDefinitions().some(({name}) => name.startsWith("mcp__other__")), false);

        const calls = (result.details as CodemodeToolDetails).calls;
        assert.deepEqual(calls.map(({name}) => name), expectedNested);
        assert.equal(calls[0]?.args, calls[1]?.args, "Pi retains only bounded previews in tool details");
        assert.doesNotMatch(calls[0]!.args, /FIRST_END|SECOND_END/);
        const displayed = resourceLoader.getExtensions().extensions.flatMap(({tools}) => [...tools.values()])
            .find(({definition}) => definition.name === "codemode")?.definition;
        assert.ok(displayed?.renderResult);
        const theme = {fg: (_color: string, text: string) => text, bold: (text: string) => text} as unknown as Theme;
        const output = displayed.renderResult(result, {expanded: true, isPartial: false}, theme, {
            keyText, keyHint, args: {}, toolCallId: "named", state: {}, invalidate() {}, lastComponent: undefined,
            cwd: directory, executionStarted: false, argsComplete: true, isPartial: false, expanded: true,
            showImages: false, isError: false, durationMs: undefined, outputPad: 0,
        }).render(80).join("");
        assert.match(output, /FIRST_END.*SECOND_END/, "the view keeps full arguments on their original rows");

        const controller = new AbortController();
        const cancelled = await run("cancel", 'return await tools.mcp__other__echo({});', controller.signal, ({details}) => {
            if ((details as CodemodeToolDetails | undefined)?.calls.some(({status}) => status === "running")) controller.abort();
        });
        assert.equal(cancelled.isError, true);
        assert.equal((cancelled.details as CodemodeToolDetails).calls[0]?.status, "cancelled");
        assert.deepEqual(nested, expectedNested, "cancellation must not dispatch the pending call");
    } finally {
        finishDemo();
        finishOther();
        await mcp.stopSession();
        session.dispose();
        rows.clear();
        await fixture.close();
    }
});

test("native normalized names preserve distinct colliding tools and separate namespace summary from instructions", async () => {
    const fixture = new NativeMcpFixture();
    fixture.toolNames = ["read-file", "read_file"];
    const extension = createExtension(fixture, {
        errors: [], servers: [{name: "prod-api", source: "fixture", scope: "extension",
            config: {command: "fake", exposure: "direct", description: "Production search service"}}],
    });
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        const tools = extension.toolDefinitions();
        assert.equal(tools.length, 2);
        assert.notEqual(tools[0]!.name, tools[1]!.name);
        for (const tool of tools) {
            assert.match(tool.name, /^mcp__prod_api__read_file_[a-f0-9]{8}$/);
            assert.deepEqual(tool.namespace, {
                name: "mcp__prod_api", aliases: ["prod-api"], description: "Production search service", instructions: "Fixture namespace instructions",
            });
            await tool.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext);
        }
        const calls = fixture.calls.filter((call) => call.method === "tools/call").map(({params}) => {
            assert.ok(params && typeof params === "object" && "name" in params && "arguments" in params);
            return {name: params.name, arguments: params.arguments};
        });
        assert.deepEqual(calls, [{name: "read-file", arguments: {}}, {name: "read_file", arguments: {}}]);
    } finally {
        await extension.stopSession();
        await fixture.close();
    }
});

test("resumed MCP calls retain Pilot rendering before discovery without granting tool authority", () => {
    const fixture = new NativeMcpFixture();
    const rows = new ToolDisplayRows();
    const extension = new McpExtension(fixture.pi, {displayRows: rows});
    extension.register();
    const name = "mcp__never_connected__echo";
    const renderers = fixture.renderers(name)!;
    assert.equal(renderers.renderShell, "self");
    assert.equal(fixture.renderers("not_an_mcp_tool"), undefined);
    assert.equal(fixture.tools.has(name), false);
    assert.deepEqual(extension.toolDefinitions(), []);
    const theme = {fg: (_color: string, text: string) => text, bold: (text: string) => text} as unknown as Theme;
    const context = {keyText, keyHint, args: {value: "fixture"}, toolCallId: "resumed", state: {}, invalidate() {},
        lastComponent: undefined, cwd: process.cwd(), executionStarted: true, argsComplete: true,
        isPartial: false, expanded: true, showImages: false, isError: false, durationMs: undefined, outputPad: 2};
    try {
        assert.deepEqual(renderers.renderCall!({value: "fixture"}, theme, context).render(80),
            ["    mcp__never_connected__echo", "  fixture"]);
        assert.deepEqual(renderers.renderResult!({content: [{type: "text", text: "saved output"}], details: undefined},
            {expanded: true, isPartial: false}, theme, context).render(80), ["", "  saved output"]);
    } finally {
        rows.clear();
    }
});

test("native MCP preserves arbitrary structured content and drops server-only metadata", async () => {
    const fixture = new NativeMcpFixture();
    const extension = createExtension(fixture);
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        const tool = extension.toolDefinitions()[0]!;
        for (const structuredContent of [["array", 1], null, true, 42, "text"]) {
            fixture.callResult = {content: [{type: "text", text: "fixture result"}], structuredContent,
                _meta: {private: "server only"}};
            const result = await tool.execute("call", {}, undefined, undefined, fixture.ctx as ExtensionToolContext);
            assert.deepEqual(result.structuredContent, {content: [{type: "text", text: "fixture result"}], structuredContent});
            assert.equal(result.isError, undefined);
        }
    } finally {
        await extension.stopSession();
        await fixture.close();
    }
});

test("native MCP core interoperates with a real stdio server without the legacy SDK", async () => {
    const fixture = new NativeMcpFixture();
    const extension = new McpExtension(fixture.pi, {nativeOptions: {loadConfig: () => ({
        errors: [],
        servers: [{name: "stdio", source: "fixture", scope: "extension", config: {
            command: process.execPath,
            args: [path.resolve("test/fixtures/mcp-stdio-server.mjs")],
            exposure: "hidden", toolExposure: {echo: "direct"}, timeout: 5,
        }}],
    })}});
    extension.register();
    try {
        await extension.startSession(fixture.ctx);
        await fixture.emit("before_agent_start");
        const tool = extension.toolDefinitions()[0]!;
        assert.equal(tool.name, "mcp__stdio__echo");
        const result = await tool.execute("stdio-call", {value: "native round-trip"}, undefined, undefined, fixture.ctx as ExtensionToolContext);
        assert.deepEqual(result.content, [{type: "text", text: "native round-trip"}]);
        assert.deepEqual(fixture.notifications, []);
    } finally {
        await extension.stopSession();
    }
});
