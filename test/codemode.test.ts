import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, rmSync, statSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
    createAgentSession,
    createCodemodeExtension,
    DefaultResourceLoader,
    initTheme,
    keyHint,
    keyText,
    SessionManager,
    SettingsManager,
    ToolExecutionComponent,
    type AgentToolResult,
    type BeforeProviderRequestEvent,
    type CodemodeToolDetails,
    type ExtensionAPI,
    type ExtensionContext,
    type ExtensionHandler,
    type Theme,
    type ToolDefinition,
    type ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import {createModels, hasApi, validateToolArguments, type JsonObject} from "@earendil-works/pi-ai";
import {githubCopilotProvider} from "@earendil-works/pi-ai/providers/github-copilot";
import {getCapabilities, setCapabilities} from "@earendil-works/pi-tui";
import {CodemodeExtension} from "../src/tools/codemode/CodemodeExtension.js";
import {BashTool} from "../src/tools/builtin/BashTool.js";
import {ReadTool} from "../src/tools/builtin/ReadTool.js";
import {EditTool} from "../src/tools/builtin/EditTool.js";
import {WriteTool} from "../src/tools/builtin/WriteTool.js";
import {WebSearchTool} from "../src/tools/web-search/WebSearchTool.js";
import {SubagentSpawnTool} from "../src/tools/subagent/SubagentSpawnTool.js";
import {SubagentStatusTool} from "../src/tools/subagent/SubagentStatusTool.js";
import {SubagentMessageTool} from "../src/tools/subagent/SubagentMessageTool.js";
import {SubagentStopTool} from "../src/tools/subagent/SubagentStopTool.js";
import {ToolDisplayRows} from "../src/tui/tool/ToolDisplayRows.js";
import {McpToolRegistry} from "../src/mcp/McpToolRegistry.js";
import {createNativeExtensionApi} from "./fixtures/NativeExtensionApi.js";
import {displayWidth} from "../src/tui/terminalText.js";

const plainTheme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
} as unknown as Theme;

test("codemode requires a purpose while keeping native exposure, defaults, and live loadout settings", () => {
    const rows = new ToolDisplayRows();
    const {pi, tool, settings} = harness(rows);
    let native!: ToolDefinition;
    createCodemodeExtension()({...pi, registerTool: (definition) => { native = definition as ToolDefinition; }});
    type Schema = ToolDefinition["parameters"] & {properties: Record<string, unknown>; required: string[]};
    const parameters = tool.parameters as Schema;
    const nativeParameters = native.parameters as Schema;
    assert.notEqual(parameters, nativeParameters);
    assert.equal(parameters.properties.code, nativeParameters.properties.code);
    assert.deepEqual(nativeParameters.required, ["code"], "the shared native schema must not be mutated");
    assert.ok(parameters.required.includes("purpose"));
    assert.equal(typeof tool.reachesTools, "function", "MCP readiness uses native reach metadata, not schema identity");
    assert.deepEqual(tool.reachesTools!({code: "return ALL_TOOLS;"}), native.reachesTools!({code: "return ALL_TOOLS;"}));
    assert.deepEqual(tool.reachesTools!({purpose: "ALL_TOOLS", code: "await tools.mcp__demo__echo({});"}),
        ["await", "tools", "mcp__demo__echo"]);
    assert.equal(tool.reachesTools!({purpose: "Discover tools", code: "return ALL_TOOLS;"}), "all");
    assert.deepEqual(parameters.properties.purpose, {
        type: "string",
        description: "A short, one-line explanation of what the script will achieve",
        minLength: 1,
        maxLength: 160,
        pattern: "^[^\\r\\n]+$",
    });
    assert.equal(tool.exposure, "model-only");
    assert.equal(tool.defaultActive, false);
    assert.equal(tool.renderShell, "self");
    assert.deepEqual(tool.constrainedSampling, {type: "json_schema", strict: "prefer"});
    for (const guideline of native.promptGuidelines ?? []) assert.ok(tool.promptGuidelines?.includes(guideline));
    assert.ok(tool.promptGuidelines?.some((guideline) => guideline.includes("JSON object")
        && guideline.includes("purpose") && guideline.includes("code")
        && guideline.includes("raw-input convention does not apply")));
    assertPurposeDescription(tool.description, native.description);
    assert.equal(tool.promptSnippet, native.promptSnippet);

    const callable: ToolLoadout["callable"] = [{
        name: "read", label: "read", description: "Read fixture",
        parameters: tool.parameters,
        async execute() { return {content: [], details: undefined}; },
    }];
    const loadout: ToolLoadout = {
        declared: callable, callable, registered: callable,
        getExposure: () => "direct",
        getNamespace: () => undefined,
        getPromptGuidelines: () => ["Keep fixture reads policy-mediated."],
    };
    for (const mode of ["on", "only"] as const) {
        settings.codemode.mode = mode;
        for (const inlineBudget of [0, 3000]) {
            settings.codemode.inlineBudget = inlineBudget;
            const prepared = tool.prepareLoadout!(loadout)!;
            const nativePrepared = native.prepareLoadout!(loadout)!;
            assert.deepEqual(prepared.hiddenDeclarations, nativePrepared.hiddenDeclarations);
            assert.equal(prepared.descriptions?.read, nativePrepared.descriptions?.read);
            assertPurposeDescription(prepared.descriptions!.codemode!, nativePrepared.descriptions!.codemode!);
            if (inlineBudget > 0 && mode === "only") {
                assert.match(prepared.descriptions!.codemode!, /Keep fixture reads policy-mediated/);
            }
            assert.deepEqual(prepared.hiddenDeclarations, mode === "only" ? ["read"] : []);
        }
    }
});

test("Anthropic Messages sends flat non-strict codemode arguments without changing other tools", async () => {
    const {tool, definitions, rewriteProviderPayload} = harness(new ToolDisplayRows());
    const models = createModels();
    models.setProvider(githubCopilotProvider());
    const claude = models.getModel("github-copilot", "claude-sonnet-4.6");
    assert.ok(claude && hasApi(claude, "anthropic-messages") && claude.compat?.supportsStrictTools);

    const requests: {tools: {name: string; strict?: boolean; input_schema: unknown}[]}[] = [];
    await models.complete(claude, {
        messages: [{role: "user", content: "Check status", timestamp: 0}],
        tools: [...definitions, tool],
    }, {
        apiKey: "fixture-token",
        onPayload: rewriteProviderPayload,
        fetch: async (_url, init) => {
            requests.push(JSON.parse(String(init?.body)));
            return Response.json({type: "error", error: {type: "invalid_request_error", message: "Captured test request"}}, {status: 400});
        },
    });
    assert.equal(requests.length, 1);
    const tools = requests[0].tools;
    const codemode = tools.find(({name}) => name === "codemode");
    assert.ok(codemode);
    assert.equal(Object.hasOwn(codemode, "strict"), false);
    const parameters = tool.parameters as ToolDefinition["parameters"] & {properties: {code: unknown}};
    assert.deepEqual(codemode.input_schema, {
        type: "object",
        properties: {
            code: parameters.properties.code,
            purpose: {type: "string", description: "A short, one-line explanation of what the script will achieve"},
        },
        required: ["code", "purpose"],
    });
    assert.equal(tools.find(({name}) => name === "read")?.strict, true);

    const openai = models.getModel("github-copilot", "gpt-5.3-codex");
    assert.ok(openai && hasApi(openai, "openai-responses"));
    const openaiPayload = {tools: [{name: "codemode", strict: true, parameters: tool.parameters}]};
    assert.equal(await rewriteProviderPayload(openaiPayload, openai), undefined);
    assert.deepEqual(tool.constrainedSampling, {type: "json_schema", strict: "prefer"});
});

test("codemode validates purpose before script execution", () => {
    const {tool} = harness(new ToolDisplayRows());
    const validate = (args: JsonObject) => validateToolArguments(tool, {
        type: "toolCall", id: "script", name: "codemode", arguments: args,
    });
    assert.deepEqual(validate({purpose: "Read the fixture", code: "return 1;"}), {
        purpose: "Read the fixture", code: "return 1;",
    });
    assert.throws(() => validate({code: "return 1;"}), /purpose/);
    for (const purpose of ["", "first\nsecond", "first\rsecond", "x".repeat(161)]) {
        assert.throws(() => validate({purpose, code: "return 1;"}), /purpose/);
    }
});

test("codemode keeps all nested calls in every view with bounded script and output previews", (t) => {
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const {tool} = harness(rows);
    const script = Array.from({length: 12}, (_, index) => `console.log("line ${index + 1} 界🙂");`);
    const output = Array.from({length: 12}, (_, index) => `output ${index + 1} 界🙂`);
    const calls: CodemodeToolDetails["calls"] = Array.from({length: 12}, (_, index) => ({
        id: `script/${index + 1}`, name: `tool_${index + 1}`,
        args: '{"path":"fixture"}', status: "ok", durationMs: 12,
    }));
    const component = new ToolExecutionComponent(
        "codemode", "script", {purpose: "Inspect fixture tools", code: script.join("\n")}, {outputPad: 0}, tool,
        {requestRender() {}} as ConstructorParameters<typeof ToolExecutionComponent>[5], process.cwd(),
    );
    component.setArgsComplete();
    component.markExecutionStarted();
    component.updateResult({
        content: [{type: "text", text: "Script completed\nWall time 0.1 seconds\nOutput:\n"},
            {type: "text", text: output.join("\n")}],
        details: {calls, fullOutputPath: "/tmp/full-codemode.txt"},
        isError: false,
    });
    const minimal = component.render(120).map(stripAnsi).filter(Boolean);
    assert.equal(minimal[0], "  codemode | Inspect fixture tools");
    for (const call of calls) assert.ok(minimal.some((line) => line.includes(`  ${call.name} `)));
    assert.equal(minimal.some((line) => /[✓✗⊘]|earlier lines/.test(line)), false);
    assert.equal(minimal.some((line) => line.includes("console.log") || line.includes("output ")), false);
    assert.equal(minimal.some((line) => line.includes("Full output:")), false);
    assert.equal(minimal.length, calls.length + 1);
    for (const width of [1, 8, 20, 80]) {
        assert.ok(component.render(width).every((line) => displayWidth(line) <= width));
    }
    assert.equal(rows.list()[0]!.toolName, "codemode");

    component.setExpanded(true);
    const expanded = component.render(120).map(stripAnsi);
    assert.equal(expanded.includes(script[0]!), false);
    assert.ok(expanded.includes(script.at(-1)!));
    assert.ok(expanded.includes(output.at(-1)!));
    assert.equal(expanded.includes(output[0]!), false);
    for (const call of calls) assert.ok(expanded.some((line) => line.includes(`  ${call.name} `)));
    assert.ok(expanded.includes("Full output: /tmp/full-codemode.txt"));
    assert.equal(expanded.some((line) => line.includes("Script completed") || line.includes("Wall time")), false);

    rows.toggle("script");
    component.setExpanded(false);
    const full = component.render(120).map(stripAnsi);
    for (const line of [...script, ...output]) assert.ok(full.includes(line));
    for (const call of calls) assert.ok(full.some((line) => line.includes(`  ${call.name} `)));
    assert.ok(full.every((line) => !/[ \t]+$/.test(line)));
    for (const width of [1, 8, 20, 80]) {
        assert.ok(component.render(width).every((line) => displayWidth(line) <= width));
    }
});

test("Compact codemode marks a failed script without expanding its output", () => {
    const {tool} = harness(new ToolDisplayRows());
    const theme = {...plainTheme, fg: (color: string, text: string) => color === "error" ? `[${text}]` : text} as Theme;
    const args = {purpose: "Check", code: "throw new Error()"};
    for (const isError of [false, true]) {
        const context = renderContext({}, {expanded: false, isError});
        const title = tool.renderCall!(args, theme, context).render(120);
        assert.deepEqual(title, [isError ? "  [codemode] | Check" : "  codemode | Check"]);
        assert.deepEqual(tool.renderResult!({content: [{type: "text", text: "script output"}], details: {calls: []}},
            {expanded: false, isPartial: false}, theme, context).render(120), []);
    }
});

test("Bash omits the timeout suffix for a null optional argument", () => {
    const {definitions} = harness(new ToolDisplayRows());
    const bash = definitions.find((tool) => tool.name === "bash")!;
    const args = {purpose: "Check", command: "true"};
    const title = (timeout: number | null | undefined) => bash.renderCall!({...args, timeout}, plainTheme,
        renderContext({}, {expanded: false})).render(120);
    assert.deepEqual(title(null), title(undefined));
    assert.deepEqual(title(15), ["  bash | Check (timeout 15s)"]);
});

test("nested calls reuse ordinary builtin, web-search, and subagent layouts in every display mode", () => {
    const rows = new ToolDisplayRows();
    const {tool, definitions} = harness(rows);
    const content = Array.from({length: 12}, (_, index) => `content ${index}`).join("\n");
    const fixtures: [string, Record<string, unknown>][] = [
        ["bash", {purpose: "Locate integration points", command: "rg -n 'schema' src", timeout: 30}],
        ["read", {path: "src/schema.ts", offset: 20, limit: 40}],
        ["read", {path: "src/schema.ts", limit: 10}],
        ["edit", {path: "src/schema.ts", edits: [{oldText: "old", newText: "new"}]}],
        ["write", {path: "src/schema.ts", content}],
        ["web_search", {query: "Pi tool rendering", freshness: "week", maxResults: 3}],
        ["subagent_spawn", {role: "Review rendering", task: "Inspect the tool layouts", capabilities: ["fs_read"],
            reasoning_skill: "high", reasoning_amount: "mid"}],
        ["subagent_status", {jobIds: ["job-1"], waitSeconds: 10}],
        ["subagent_message", {jobId: "job-1", task: "Review the change"}],
        ["subagent_stop", {jobId: "job-1"}],
    ];
    for (const mode of [{expanded: false}, {expanded: true}, {expanded: false, pilotFullDisplay: true}]) {
        for (const [name, args] of fixtures) {
            const definition = definitions.find((entry) => entry.name === name)!;
            const ordinary = definition.renderCall!(args, plainTheme,
                renderContext({pilotFullDisplay: mode.pilotFullDisplay}, {...mode, toolCallId: `ordinary/${name}`}))
                .render(118);
            const observed = rows.list();
            const nested = tool.renderResult!({content: [], details: {calls: [
                {id: "script/1", name, args: JSON.stringify(args), status: "ok"},
            ]}}, {expanded: mode.expanded, isPartial: false}, plainTheme,
                renderContext({pilotFullDisplay: mode.pilotFullDisplay}, mode)).render(120);
            assert.deepEqual(nested, ["", ...ordinary.map((line) => `  ${line}`)], `${name} in ${JSON.stringify(mode)}`);
            assert.deepEqual(rows.list(), observed, "nested layouts cannot register independent rows");
        }
    }
    rows.clear();
    const afterClear = tool.renderResult!({content: [], details: {calls: [
        {id: "script/1", name: "read", args: '{"path":"fixture","offset":3,"limit":5}', status: "ok"},
    ]}}, {expanded: false, isPartial: false}, plainTheme, renderContext({})).render(120);
    assert.deepEqual(afterClear, ["", "    read | fixture:3-7"], "row cleanup preserves shared presentations");
});

test("nested MCP calls use the ordinary generic layout without needing a live registration", async (t) => {
    const rows = new ToolDisplayRows();
    const {tool} = harness(rows);
    let mcp!: ToolDefinition<any, any>;
    const pi = await createNativeExtensionApi();
    t.mock.method(pi, "registerTool", (definition: ToolDefinition<any, any>) => { mcp = definition; });
    const registry = new McpToolRegistry(pi, rows);
    registry.startSession();
    registry.register({
        name: "mcp__fixture__search", label: "search", description: "Fixture search",
        parameters: {type: "object", properties: {}},
        async execute() { return {content: [], details: undefined}; },
    });
    const args = {query: "Search fixture", options: {limit: 3}, multiline: "first\nsecond"};
    for (const expanded of [false, true]) {
        const normal = mcp.renderCall!(args, plainTheme, renderContext({}, {expanded})).render(118);
        const nested = tool.renderResult!({content: [], details: {calls: [
            {id: "script/1", name: mcp.name, args: JSON.stringify(args), status: "ok"},
        ]}}, {expanded, isPartial: false}, plainTheme, renderContext({}, {expanded})).render(120);
        assert.deepEqual(nested, ["", ...normal.map((line) => `  ${line}`)]);
    }
    registry.stopSession();
    rows.clear();
});

test("restored truncated previews and model identifiers retain readable, sanitized fallback summaries", () => {
    const {tool} = harness(new ToolDisplayRows());
    const calls: CodemodeToolDetails["calls"] = [
        {id: "script/1", name: "read", args: '{"path":"fixture...', status: "ok"},
        {id: "script/2", name: "bash", args: "null", status: "cancelled"},
        {id: "script/3", name: "unknown", args: '["fixture"]', status: "ok"},
        {id: "script/4", name: "models.classify", args: "demo/model", status: "ok", cost: 0.001},
        {id: "script/5", name: "read", args: "\u001b]0;unsafe\u0007fixture...", status: "error"},
        {id: "script/6", name: "unknown", args: "first\r\n\u001b]0;unsafe\u0007second\rlast\nend", status: "ok"},
    ];
    const result = tool.renderResult!({content: [], details: {calls}},
        {expanded: false, isPartial: false}, plainTheme, renderContext({})).render(120);
    assert.deepEqual(result, ["", '    read {"path":"fixture...', "    bash null", '    unknown ["fixture"]',
        "    models.classify demo/model $0.0010", "    read fixture...",
        "    unknown first", "  second", "  last", "  end"]);
});

test("invalid read ranges and failing nested renderers cannot break subsequent calls", () => {
    const rows = new ToolDisplayRows();
    const {tool} = harness(rows);
    rows.registerCallPresentation("broken", () => { throw new Error("Renderer failure"); });
    const invalidArgs = '{"path":"fixture","offset":{"toString":null},"limit":1}';
    const calls: CodemodeToolDetails["calls"] = [
        {id: "script/1", name: "read", args: invalidArgs, status: "error"},
        {id: "script/2", name: "broken", args: '{"value":"fixture"}', status: "error"},
        {id: "script/3", name: "read", args: '{"path":"next"}', status: "ok"},
    ];
    for (const expanded of [false, true]) {
        const result = tool.renderResult!({content: [], details: {calls}},
            {expanded, isPartial: false}, plainTheme, renderContext({}, {expanded})).render(120);
        assert.deepEqual(result, ["", "    read | fixture", '    broken {"value":"fixture"}', "    read | next"]);
    }
});

test("codemode streams nested statuses and costs, stops its spinner, and retains full errors", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const {tool} = harness(rows);
    const state = {};
    let invalidations = 0;
    const context = renderContext(state, {isPartial: true, invalidate: () => invalidations++});
    const args = {purpose: "Inspect the fixture", code: "await tools.read({path: 'fixture'});"};
    assert.deepEqual(tool.renderCall!(args, plainTheme, context).render(120),
        ["⠋ codemode | Inspect the fixture", "await tools.read({path: 'fixture'});"]);
    assert.deepEqual(tool.renderCall!(args, plainTheme, {...context, expanded: false}).render(120),
        ["⠋ codemode | Inspect the fixture"]);
    t.mock.timers.tick(80);
    assert.equal(invalidations, 1);
    const calls: CodemodeToolDetails["calls"] = [
        {id: "script/?", name: "read", args: '{"path":"fixture"}', status: "running"},
        {id: "script/models.classify/1", name: "models.classify", args: "demo/model", status: "ok", cost: 0.001},
        {id: "script/models.classify/2", name: "models.classify", args: "demo/model", status: "error", cost: 0.002,
            error: "classifier failed\nsecond line", durationMs: 1200},
        {id: "script/2", name: "bash", args: "{}", status: "cancelled"},
    ];
    const result = {content: [{type: "text" as const, text: "must not appear while streaming"}], details: {calls}};
    const partialComponent = tool.renderResult!(result, {expanded: true, isPartial: true}, plainTheme, context);
    const partial = partialComponent.render(160);
    assert.ok(partial.includes("  ⠙ read | fixture"));
    assert.ok(partial.includes("    models.classify demo/model $0.0010"));
    assert.ok(partial.includes("    models.classify demo/model 1.2s $0.0020"));
    assert.ok(partial.includes("    bash"));
    assert.equal(partial.some((line) => /[✓✗⊘]/.test(line)), false);
    assert.ok(partial.includes("Model calls: $0.0030"));
    assert.equal(partial.includes("must not appear while streaming"), false);
    const minimal = tool.renderResult!(result, {expanded: false, isPartial: true}, plainTheme, context).render(160);
    assert.deepEqual(minimal, partial, "minimal mode still shows nested activity and costs");
    t.mock.timers.tick(80);
    assert.equal(invalidations, 2, "nested rows share the parent's single Pi loader");
    assert.ok(partialComponent.render(160).some((line) => line.startsWith("  ⠹ read ")));

    rows.toggle("script");
    const failed = {
        content: [{type: "text" as const, text: "Script failed\nWall time 1.2 seconds\nOutput:\n"},
            {type: "text" as const, text: "Script error:\nnested tool denied"}],
        details: {calls},
    };
    const completeContext = {...context, isPartial: false, isError: true};
    assert.deepEqual(tool.renderCall!({code: "throw new Error('denied');"}, plainTheme, completeContext).render(120),
        ["  codemode", "throw new Error('denied');"]);
    const full = tool.renderResult!(failed, {expanded: false, isPartial: false}, plainTheme, completeContext).render(160);
    assert.ok(full.includes("  classifier failed"));
    assert.ok(full.includes("  second line"));
    assert.ok(full.includes("nested tool denied"));
    assert.ok(full.some((line) => line.startsWith("    read ")), "finished parents suppress stale running indicators");
    const colorTheme = {
        ...plainTheme,
        fg: (color: string, text: string) => `\x1b[${color === "error" ? 31 : 37}m${text}\x1b[0m`,
    } as Theme;
    const colored = tool.renderResult!(failed, {expanded: false, isPartial: false}, colorTheme, completeContext).render(160);
    assert.ok(colored.find((line) => line.includes("classifier failed"))!.includes("\x1b[31m"));
    assert.ok(colored.find((line) => line.includes("second line"))!.includes("\x1b[31m"));
    const requestsAfterCompletion = invalidations;
    t.mock.timers.tick(800);
    assert.equal(invalidations, requestsAfterCompletion, "completed parent rows must stop requesting redraws");
});

test("codemode export contexts cannot replace live rows or start animations", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const {tool} = harness(rows);
    const liveState = {};
    let invalidations = 0;
    const live = renderContext(liveState, {isPartial: true, invalidate: () => invalidations++});
    tool.renderCall!({code: "return 1;"}, plainTheme, live);
    t.mock.timers.tick(80);
    assert.equal(invalidations, 1);

    const exportState = {};
    const exported = renderContext(exportState, {
        executionStarted: true, isPartial: true, expanded: false,
        invalidate() { throw new Error("exports must not animate"); },
    });
    assert.deepEqual(tool.renderCall!({code: "return 1;"}, plainTheme, exported).render(120), ["  codemode"]);
    assert.equal(rows.list().length, 1);
    rows.toggle("script");
    assert.equal(invalidations, 2, "the live invalidator still owns this call");
    assert.equal(rows.list()[0]!.full, true);
    assert.equal("pilotFullDisplay" in exportState, false);

    tool.renderResult!({content: [], details: undefined}, {expanded: false, isPartial: false}, plainTheme, exported);
    tool.renderResult!({content: [], details: undefined}, {expanded: false, isPartial: false}, plainTheme, live);
    t.mock.timers.tick(800);
    assert.equal(invalidations, 2, "result completion stops animation without another call render");
});

test("codemode handles missing details, rejected input, images, terminal controls, and display limits", (t) => {
    const rows = new ToolDisplayRows();
    const {tool} = harness(rows);
    const context = renderContext({pilotFullDisplay: true}, {isError: true});
    const result = tool.renderResult!({
        content: [{type: "text", text: "Invalid options\n\u001b]0;unsafe\u0007denied"},
            {type: "image", mimeType: "image/png", data: "not displayed as text"}],
        details: undefined,
    }, {expanded: false, isPartial: false}, plainTheme, context).render(120);
    assert.ok(result.includes("Invalid options"));
    assert.ok(result.includes("denied"));
    assert.ok(result.includes("[image]"));
    const capabilities = getCapabilities();
    t.after(() => setCapabilities(capabilities));
    setCapabilities({...capabilities, images: null});
    const imageResult = {content: [{type: "image" as const, mimeType: "image/png", data: "opaque"}], details: undefined};
    assert.ok(tool.renderResult!(imageResult, {expanded: true, isPartial: false}, plainTheme,
        {...context, showImages: true}).render(120).includes("[image]"));
    setCapabilities({...capabilities, images: "kitty"});
    assert.deepEqual(tool.renderResult!(imageResult, {expanded: true, isPartial: false}, plainTheme,
        {...context, showImages: true}).render(120), []);
    assert.equal(result.some((line) => line.includes("unsafe") || line.includes("not displayed as text")), false);
    assert.deepEqual(tool.renderCall!({}, plainTheme, renderContext({}, {expanded: false})).render(120), ["  codemode"]);

    const script = Array.from({length: 500}, (_, index) => `line ${index}`).join("\n");
    const call = tool.renderCall!({code: script}, plainTheme, context).render(120);
    assert.ok(call.length <= 100);
    assert.ok(call.some((line) => line.includes("omitted from display")));
    const calls: CodemodeToolDetails["calls"] = Array.from({length: 500}, (_, index) => ({
        id: `script/${index}`, name: `tool_${index}`, args: "{}", status: "ok",
    }));
    const nested = tool.renderResult!({content: [], details: {calls}},
        {expanded: false, isPartial: false}, plainTheme, context).render(120);
    assert.equal(nested.length, calls.length + 1);
    assert.ok(nested.includes("    tool_0"));
    assert.ok(nested.includes("    tool_499"));
    assert.equal(nested.some((line) => line.includes("omitted from display")), false);
});

test("codemode wraps nested titles and visible arguments inside their indent without width clipping", () => {
    const {tool} = harness(new ToolDisplayRows());
    const command = `START${"界🙂".repeat(150)}END`;
    const args = JSON.stringify({purpose: "Inspect fixture", command});
    const result = {content: [], details: {calls: [
        {id: "script/1", name: "bash", args, status: "ok" as const, durationMs: 5200},
    ]}};
    for (const mode of [{expanded: false}, {expanded: true}, {expanded: false, pilotFullDisplay: true}]) {
        for (const width of [1, 2, 8, 20, 40, 80]) {
            const lines = tool.renderResult!(result, {expanded: mode.expanded, isPartial: false}, plainTheme,
                renderContext({pilotFullDisplay: mode.pilotFullDisplay}, mode)).render(width);
            // Pi's word wrapping consumes separators at line boundaries, but no visible argument data.
            if (width >= 4) {
                assert.equal(lines.join("").replace(/\s/g, ""),
                    `bash|Inspectfixture5.2s${mode.expanded || mode.pilotFullDisplay ? command : ""}`);
                assert.equal(lines.some((line) => /omitted|earlier lines|\.\.\./.test(line)), false);
            }
            assert.ok(lines.every((line) => displayWidth(line) <= width));
        }
    }
});

test("codemode wraps long scripts and output before applying preview limits", () => {
    const rows = new ToolDisplayRows();
    const {tool} = harness(rows);
    const source = `START${"x".repeat(1000)}END`;
    const context = renderContext({});
    const preview = tool.renderCall!({code: source}, plainTheme, context).render(40);
    assert.ok(preview.length <= 10, "header, eight visual script rows, and fold notice");
    assert.equal(preview.some((line) => line.includes("START")), false);
    assert.ok(preview.some((line) => line.includes("END")));
    assert.ok(preview.every((line) => displayWidth(line) <= 40));
    const result = {content: [{type: "text" as const, text: source}], details: {calls: []}};
    const output = tool.renderResult!(result, {expanded: true, isPartial: false}, plainTheme, context).render(40);
    assert.ok(output.length <= 7, "spacer, fold notice, and five visual output rows");
    assert.ok(output.some((line) => line.includes("END")));
    rows.toggle("script");
    const full = tool.renderCall!({code: source}, plainTheme, context).render(40);
    assert.equal(full.slice(1).join(""), source);
});

test("real loader replaces only the duplicate builtin and SDK execution preserves nested routing and store", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pilot-codemode-"));
    const rows = new ToolDisplayRows();
    try {
        for (const suppressed of [false, true]) {
            const settingsManager = SettingsManager.inMemory({
                extensions: suppressed ? ["-builtin:codemode"] : [],
                defaultTools: ["codemode"],
                codemode: {mode: "only", inlineBudget: 0},
            });
            const loader = new DefaultResourceLoader({
                cwd: directory, agentDir: directory, settingsManager,
                noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
                extensionFactories: [
                    {name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true},
                    (pi) => new CodemodeExtension(pi, rows).register(),
                ],
            });
            await loader.reload();
            const loaded = loader.getExtensions();
            assert.deepEqual(loaded.errors, []);
            assert.equal(loaded.extensions.filter((extension) => extension.tools.has("codemode")).length, 1);
            assert.equal((loaded.warnings ?? []).some((warning) => warning.path === "builtin:codemode"), !suppressed);
            const received: unknown[] = [];
            const {session} = await createAgentSession({
                cwd: directory, agentDir: directory, settingsManager, resourceLoader: loader,
                sessionManager: SessionManager.inMemory(directory),
                noTools: "builtin",
                customTools: [{
                    name: "echo", label: "echo", description: "Fixture echo", exposure: "codemode",
                    promptGuidelines: ["Use only approved fixture requests."],
                    parameters: {type: "object", properties: {
                        count: {type: "integer", minimum: 1}, tags: {type: "array", items: {type: "string"}},
                    }},
                    async execute(_id, params, _signal, _onUpdate, ctx) {
                        received.push(params);
                        assert.equal(ctx.cwd, directory);
                        return {content: [{type: "text", text: "nested fixture"}], details: undefined};
                    },
                }],
            });
            try {
                await session.bindExtensions({});
                session.setActiveToolsByName(["codemode"]);
                const tool = session.agent.state.tools.find((definition) => definition.name === "codemode");
                assert.ok(tool);
                const nested: string[] = [];
                const unsubscribe = session.subscribe((event) => {
                    if (event.type === "tool_execution_start" && event.parentToolCallId) nested.push(event.toolName);
                });
                try {
                    const run = async (id: string, code: string, onUpdate?: (result: AgentToolResult<unknown>) => void) => {
                        const args = {purpose: "Exercise nested routing and storage", code};
                        session.agent.state.messages.push({
                            role: "assistant", content: [{type: "toolCall", id, name: "codemode", arguments: args}],
                            api: "openai-completions", provider: "fixture", model: "fixture",
                            usage: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                                cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0}},
                            stopReason: "toolUse", timestamp: Date.now(),
                        });
                        return tool.execute(id, args, undefined, onUpdate);
                    };
                    const first = await run("first", 'const value = await tools.echo({}); store("fixture", value); return value;');
                    assert.equal(first.isError, undefined);
                    assert.match(JSON.stringify(first.content), /nested fixture/);
                    assert.deepEqual(nested, ["echo"]);
                    const coerced = await run("coercion", 'return await tools.echo({count: "2", tags: "fixture"});');
                    assert.equal(coerced.isError, undefined);
                    assert.deepEqual(received.at(-1), {count: 2, tags: ["fixture"]});
                    const beforeInvalid = received.length;
                    const invalid = await run("invalid-coercion", 'return await tools.echo({count: "not-a-number"});');
                    assert.equal(invalid.isError, true);
                    assert.match(JSON.stringify(invalid.content), /count/);
                    assert.equal(received.length, beforeInvalid, "invalid nested arguments never reach execution");
                    const second = await run("second", 'return load("fixture");');
                    assert.match(JSON.stringify(second.content), /nested fixture/);
                    assert.ok(session.sessionManager.getBranch().some((entry) => entry.type === "custom"
                        && entry.customType === "codemode-store"));
                    const globals = await run("globals", 'return {imageGeneration: typeof models.generateImages, missingTool: "missing" in tools};');
                    assert.equal(globals.isError, undefined);
                    assert.match(JSON.stringify(globals.content), /imageGeneration.*function/);
                    assert.match(JSON.stringify(globals.content), /missingTool.*false/);
                    const discovery = await run("guidelines", 'return {description: await describeTool("echo"), all: ALL_TOOLS};');
                    assert.equal(discovery.isError, undefined);
                    assert.match(JSON.stringify(discovery.content), /Use only approved fixture requests/);
                    const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=";
                    const pictured = await run("image", `image("data:image/png;base64,${imageData}");`);
                    assert.equal(pictured.isError, undefined);
                    const label = pictured.content.find((part) => part.type === "text" && part.text.includes("Image saved to"));
                    assert.ok(label?.type === "text");
                    const imagePath = /Image saved to (.+?) \(image\/png,/.exec(label.text)?.[1];
                    assert.ok(imagePath);
                    try {
                        assert.deepEqual(readFileSync(imagePath), Buffer.from(imageData, "base64"));
                        assert.equal(statSync(imagePath).mode & 0o777, 0o600);
                        assert.ok(pictured.content.some((part) => part.type === "image" && part.data === imageData));
                    } finally {
                        rmSync(imagePath, {force: true});
                    }
                    const output = await run("output", 'text("first"); console.log("logged"); text("second"); console.warn("warned"); return "last";');
                    assert.equal(output.isError, undefined);
                    assert.deepEqual(output.content.slice(1), [{type: "text", text:
                        '==> text 1/3 <==\nfirst\n==> text 2/3 <==\nsecond\n==> text 3/3 <==\nlast\n<console_output>\nlogged\nwarned\n</console_output>'}]);
                    const failedOutput = await run("failed-output", 'text("kept"); console.log("logged failure"); throw new Error("fixture failure");');
                    assert.equal(failedOutput.isError, true);
                    const failedText = JSON.stringify(failedOutput.content);
                    assert.match(failedText, /kept/);
                    assert.match(failedText, /<console_output>/);
                    assert.match(failedText, /Script error:/);
                    const unknown = await run("unknown", 'return typeof tools.missing;');
                    assert.equal(unknown.isError, true);
                    assert.match(JSON.stringify(unknown.content), /missing/);

                    const displayed = loaded.extensions.find((extension) => extension.tools.has("codemode"))!
                        .tools.get("codemode")!.definition;
                    const prefix = "START" + "x".repeat(1000);
                    const updates: AgentToolResult<unknown>[] = [];
                    const parallel = await run("parallel", `return await Promise.all([
                        tools.echo({text: ${JSON.stringify(prefix + "FIRST_END")}}),
                        tools.echo({text: ${JSON.stringify(prefix + "SECOND_END")}}),
                    ]);`, (update) => updates.push(update));
                    assert.equal(parallel.isError, undefined);
                    const nativeCalls = (parallel.details as CodemodeToolDetails).calls;
                    assert.equal(nativeCalls.length, 2);
                    assert.equal(nativeCalls[0]!.args, nativeCalls[1]!.args, "native previews remain identical and bounded");
                    assert.doesNotMatch(nativeCalls[0]!.args, /FIRST_END|SECOND_END/);
                    const rendered = displayed.renderResult!(parallel, {expanded: true, isPartial: false},
                        plainTheme, renderContext({})).render(40);
                    const text = rendered.join("");
                    assert.match(text, /FIRST_END/);
                    assert.match(text, /SECOND_END/);
                    assert.ok(text.indexOf("FIRST_END") < text.indexOf("SECOND_END"));
                    assert.ok(rendered.every((line) => displayWidth(line) <= 40));
                    const streaming = updates.filter((update) => (update.details as CodemodeToolDetails | undefined)
                        ?.calls.some((call) => call.status === "running"));
                    assert.ok(streaming.length > 0);
                    assert.ok(streaming.some((update) => displayed.renderResult!(update,
                        {expanded: true, isPartial: true}, plainTheme, renderContext({isPartial: true}))
                        .render(40).join("").includes("FIRST_END")), "live snapshots also retain full arguments");
                } finally {
                    unsubscribe();
                }
            } finally {
                session.dispose();
            }
        }
    } finally {
        rows.clear();
        rmSync(directory, {recursive: true, force: true});
    }
});

test("codemode timing uses the live spinner lifecycle and recorded durations, with padded output", (t) => {
    t.mock.timers.enable({apis: ["Date", "setInterval"], now: 1000});
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const {tool} = harness(rows);
    const state = {};
    let redraws = 0;
    const context = renderContext(state, {expanded: true, isPartial: true, outputPad: 2,
        invalidate: () => { redraws++; }});
    const args = {purpose: "Inspect timing", code: 'return "output";'};
    tool.renderCall!(args, plainTheme, context);
    tool.renderCall!(args, plainTheme, {...context, executionStarted: true});
    const partial = tool.renderResult!({content: [], details: {calls: []}},
        {expanded: true, isPartial: true}, plainTheme, context);
    t.mock.timers.tick(1200);
    assert.ok(partial.render(30).includes("  Elapsed 1.2s"));
    assert.ok(redraws > 0);
    const restored = tool.renderResult!({content: [{type: "text", text: "native output"}], details: {calls: []}},
        {expanded: true, isPartial: false}, plainTheme, {...context, isPartial: false, durationMs: 5300});
    const lines = restored.render(30);
    assert.ok(lines.includes("  native output"));
    assert.ok(lines.includes("  Took 5.3s"), "recorded duration wins over the render clock");
    assert.ok(lines.every((line) => !line || line.startsWith("  ")));
    assert.ok(lines.every((line) => displayWidth(line) <= 28 && !/[ \t]+$/.test(line)));
    const after = redraws;
    t.mock.timers.tick(5000);
    assert.equal(redraws, after, "final results stop redraws without owning an extra timer");
    assert.deepEqual(tool.renderResult!({content: [], details: undefined}, {expanded: false, isPartial: false},
        plainTheme, renderContext({}, {expanded: false, durationMs: 5300})).render(30), [], "compact mode remains activity-only");
});

function assertPurposeDescription(description: string, native: string): void {
    assert.match(description, /JSON object.*`purpose`.*`code`/);
    assert.match(description, /`code` runs as an async function body/);
    assert.match(description, /Optional first line of `code`: `\/\/ @options:/);
    assert.doesNotMatch(description, /The input is raw JavaScript|not JSON|start the tool input/);
    assert.match(description, /classifiers and image generation\. Read .*codemode\.md first/);
    // Pi still owns globals, docs references, and the generated tool catalogue verbatim.
    assert.equal(description.slice(description.indexOf("\n\n")), native.slice(native.indexOf("\n\n")));
}

function harness(rows: ToolDisplayRows) {
    let tool!: ToolDefinition;
    let beforeProviderRequest: ExtensionHandler<BeforeProviderRequestEvent, unknown> | undefined;
    const settings = {codemode: {mode: "on" as "on" | "only", inlineBudget: 3000}};
    const pi = {
        registerTool: (definition: ToolDefinition) => { tool = definition; },
        on(event: string, handler: ExtensionHandler<BeforeProviderRequestEvent, unknown>) {
            if (event === "before_provider_request") beforeProviderRequest = handler;
            return () => {};
        },
        getSettings: () => settings,
        getAllTools: () => [],
        appendEntry() {},
    } as unknown as ExtensionAPI;
    const unavailable = () => { throw new Error("Rendering must not execute tools"); };
    const definitions = [
        new BashTool(pi, unavailable, rows).toolDefinition(),
        new ReadTool(pi, unavailable, rows).toolDefinition(),
        new EditTool(pi, unavailable, rows).toolDefinition(),
        new WriteTool(pi, unavailable, rows).toolDefinition(),
        new WebSearchTool(pi, unavailable, rows).toolDefinition(),
        new SubagentSpawnTool(pi, unavailable, unavailable, rows).toolDefinition(),
        new SubagentStatusTool(pi, unavailable, rows).toolDefinition(),
        new SubagentMessageTool(pi, unavailable, rows).toolDefinition(),
        new SubagentStopTool(pi, unavailable, rows).toolDefinition(),
    ];
    new CodemodeExtension(pi, rows).register();
    const rewriteProviderPayload = (payload: unknown, model: ExtensionContext["model"]) => (
        beforeProviderRequest?.({type: "before_provider_request", payload}, {model} as ExtensionContext)
    );
    return {pi, tool, settings, definitions, rewriteProviderPayload};
}

function renderContext(state: object, options: Partial<Parameters<NonNullable<ToolDefinition["renderCall"]>>[2]> = {}) {
    return {
        keyText, keyHint, args: {}, toolCallId: "script", state, invalidate() {}, lastComponent: undefined,
        cwd: process.cwd(), executionStarted: false, argsComplete: true,
        isPartial: false, expanded: true, showImages: false, isError: false,
        durationMs: undefined, outputPad: 0,
        ...options,
    };
}

function stripAnsi(value: string): string {
    return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}
