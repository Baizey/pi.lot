import assert from "node:assert/strict";
import test from "node:test";
import {
    initTheme,
    keyHint,
    keyText,
    Theme,
    ToolExecutionComponent,
    type ExtensionAPI,
    type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
    ToolArgumentLayout,
    ToolArgumentPlacement,
    ToolTextDirection,
} from "../src/tui/tool/ToolPresentation.js";
import type {ToolPresentationSpec} from "../src/tui/tool/ToolPresentation.js";
import {resolveToolDisplayMode, ToolDisplayMode} from "../src/tui/tool/ToolDisplayMode.js";
import {ToolPresentationRenderer} from "../src/tui/tool/ToolPresentationRenderer.js";
import {ThemeColor} from "../src/tui/Color.js";
import {displayWidth} from "../src/tui/terminalText.js";
import {ToolDisplayRows, type ToolDisplayState} from "../src/tui/tool/ToolDisplayRows.js";
import type {ToolCallSpinnerState} from "../src/tui/tool/ToolCallSpinner.js";
import {memoryTool} from "../src/memory/Librarian.js";
import {EditTool} from "../src/tools/builtin/EditTool.js";
import {WebSearchTool} from "../src/tools/web-search/WebSearchTool.js";
// Pi's export helper is internal; using it here catches differences from TUI contexts.
import {createToolHtmlRenderer} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/export-html/tool-renderer.js";

const plainTheme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
} as unknown as Theme;

test("tool rows retain full-display toggles and invalidate only the selected call", () => {
    const rows = new ToolDisplayRows();
    const states = Array.from({length: 3}, () => ({} as {pilotFullDisplay?: boolean}));
    const invalidations = Array.from({length: 3}, () => 0);
    for (let index = 0; index < states.length; index++) {
        const args = {purpose: `Call ${index + 1}`};
        rows.observe("bash", args, renderContext(states[index]!, {
            args,
            toolCallId: `call-${index + 1}`,
            invalidate: () => invalidations[index]++,
        }));
    }

    assert.deepEqual(rows.list().map((row) => row.sequence), [1, 2, 3]);
    assert.equal(rows.toggle("call-2"), true);
    assert.equal(states[1]!.pilotFullDisplay, true);
    assert.equal(resolveToolDisplayMode(false, states[1]), ToolDisplayMode.FULL);
    assert.deepEqual(rows.list().map((row) => row.full), [false, true, false]);
    assert.deepEqual(invalidations, [0, 1, 0]);
    assert.equal(states[0]!.pilotFullDisplay, undefined);
    assert.equal(states[2]!.pilotFullDisplay, undefined);

    assert.equal(rows.toggle("call-2"), false);
    assert.equal(states[1]!.pilotFullDisplay, false);
    assert.equal(resolveToolDisplayMode(false, states[1]), ToolDisplayMode.MINIMAL);
    assert.equal(resolveToolDisplayMode(true, states[1]), ToolDisplayMode.TRUNCATED);
    assert.deepEqual(rows.list().map((row) => row.full), [false, false, false]);
    assert.deepEqual(invalidations, [0, 2, 0]);

    assert.equal(rows.toggle("unknown-call"), undefined);
    rows.clear();
    assert.deepEqual(rows.list(), []);
    assert.equal(rows.toggle("call-2"), undefined);
    assert.deepEqual(invalidations, [0, 2, 0]);
});

test("self-shell composition keeps symbolic content free of fill-to-width whitespace", () => {
    initTheme("dark");
    type Args = {path: string; content: string};
    const presentation = new ToolPresentationRenderer({
        toolName: "symbol_test",
        arguments: [
            {key: "path", placement: ToolArgumentPlacement.TITLE_PRIMARY},
            {key: "content", layout: ToolArgumentLayout.BLOCK},
        ],
        result: {direction: ToolTextDirection.HEAD},
    } satisfies ToolPresentationSpec<Args>);
    const definition = {
        name: "symbol_test",
        label: "Symbol test",
        description: "Exercise copy-safe symbolic rendering",
        parameters: {type: "object", properties: {}},
        renderShell: "self",
        async execute() {
            return {content: [{type: "text" as const, text: "unused"}], details: undefined};
        },
        renderCall: (args, theme, context) => presentation.renderCall(
            args as Args,
            theme,
            ToolDisplayMode.TRUNCATED,
            context,
        ),
        renderResult: (result, _options, theme, context) => presentation.renderResult(
            result,
            theme,
            {isError: context.isError},
            ToolDisplayMode.TRUNCATED,
        ),
    } as ToolDefinition<any, any>;
    const args = {path: "symbols-◽.txt", content: "界🙂e\u0301 → value"};
    const component = new ToolExecutionComponent(
        definition.name,
        "symbol-call",
        args,
        {outputPad: 0},
        definition,
        {requestRender() {}} as any,
        process.cwd(),
    );
    component.setArgsComplete();
    component.markExecutionStarted();
    component.updateResult({
        content: [{type: "text", text: "family 👨‍👩‍👧‍👦 · math ∑"}],
        isError: false,
    });

    const plainLines = component.render(80).map(stripAnsi);
    assert.equal(plainLines.includes("界🙂e\u0301 → value"), true);
    assert.equal(plainLines.includes("family 👨‍👩‍👧‍👦 · math ∑"), true);
    assert.equal(plainLines.every((line) => !/[ \t]+$/.test(line)), true);
    assert.equal(plainLines.some((line) => /^\s+界/.test(line)), false);
});

test("tool padding applies once to calls and results and controls their wrapping width", () => {
    const renderer = new ToolPresentationRenderer({
        toolName: "padded_tool",
        arguments: [{key: "code", layout: ToolArgumentLayout.BLOCK, wrap: true}],
        result: {wrap: true},
    } satisfies ToolPresentationSpec<{code: string}>);
    const args = {code: "abcdefghij ".repeat(8).trimEnd()};
    const result = {content: [{type: "text", text: "klmnopqrst ".repeat(8).trimEnd()}]};
    for (const mode of [ToolDisplayMode.MINIMAL, ToolDisplayMode.TRUNCATED, ToolDisplayMode.FULL]) {
        for (const outputPad of [0, 1, 3]) {
            const width = 32;
            const indent = " ".repeat(outputPad);
            const expectedCall = renderer.renderCall(args, plainTheme, mode).render(width - 2 * outputPad)
                .map((line) => line ? indent + line : line);
            const expectedResult = renderer.renderResult(result, plainTheme, {}, mode).render(width - 2 * outputPad)
                .map((line) => line ? indent + line : line);
            const call = renderer.renderCall(args, plainTheme, mode, {outputPad}).render(width);
            const output = renderer.renderResult(result, plainTheme, {outputPad}, mode).render(width);
            assert.deepEqual(call, expectedCall);
            assert.deepEqual(output, expectedResult);
            assert.equal([...call, ...output].every((line) => displayWidth(line) <= width - outputPad), true);
            assert.equal([...call, ...output].every((line) => !/[ \t]+$/.test(line)), true);
        }
    }
});

test("global expansion selects truncated display while the row-local override selects full display", () => {
    assert.equal(resolveToolDisplayMode(false, {}), ToolDisplayMode.MINIMAL);
    assert.equal(resolveToolDisplayMode(true, {}), ToolDisplayMode.TRUNCATED);
    assert.equal(
        resolveToolDisplayMode(false, {pilotFullDisplay: true}),
        ToolDisplayMode.FULL,
    );
    assert.equal(
        resolveToolDisplayMode(true, {pilotFullDisplay: true}),
        ToolDisplayMode.FULL,
    );
});

test("full Bash presentation promotes purpose and timeout and shows complete output", () => {
    const renderer = new ToolPresentationRenderer(bashPresentation());

    assert.deepEqual(
        renderer.renderCall({
            purpose: "Build the native helper",
            command: "npm run build\nnpm test",
            timeout: 300,
        }, plainTheme, ToolDisplayMode.FULL).render(120),
        [
            "  bash | Build the native helper (timeout 300s)",
            "npm run build",
            "npm test",
        ],
    );
    assert.deepEqual(
        renderer.renderResult(
            {content: [{type: "text", text: "build complete"}]},
            plainTheme,
            {},
            ToolDisplayMode.FULL,
        ).render(120),
        ["", "build complete"],
    );
});

test("tool headers animate Pi's spinner and keep its blank slot after success or error", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const renderer = rows.bind(bashPresentation());
    const args = {purpose: "Check lifecycle", command: "true"};
    const state: ToolCallSpinnerState = {};
    let invalidations = 0;
    const options = renderContext(state, {isPartial: true, invalidate: () => invalidations++});
    const call = renderer.renderCall(args, plainTheme, options);
    assert.equal(invalidations, 0, "construction must not recursively invalidate the tool row");
    assert.deepEqual(call.render(120), ["⠋ bash | Check lifecycle"]);

    for (const frame of ["⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏", "⠋"]) {
        t.mock.timers.tick(80);
        assert.deepEqual(call.render(120), [`${frame} bash | Check lifecycle`]);
        assert.deepEqual(
            renderer.renderCall(args, plainTheme, options).render(120),
            call.render(120),
            "redraws must reuse the animation rather than resetting its phase",
        );
    }
    assert.equal(invalidations, 10);

    for (const mode of Object.values(ToolDisplayMode)) {
        rows.modes.setViews(mode, mode);
        for (const width of [1, 2, 10, 120]) {
            const lines = renderer.renderCall(args, plainTheme, options).render(width);
            assert.ok(lines.every((line) => displayWidth(line) <= width));
            assert.ok(lines.every((line) => !/[ \t]+$/.test(line)));
        }
    }

    const runningTitleColumn = call.render(120)[0]!.indexOf("bash");
    for (const isError of [false, true]) {
        for (const mode of Object.values(ToolDisplayMode)) {
            rows.modes.setViews(mode, mode);
            const completed = renderer.renderCall(args, plainTheme, {
                ...options, isPartial: false, isError,
            });
            const lines = completed.render(120);
            const header = lines[0]!;
            assert.equal(header, "  bash | Check lifecycle");
            assert.equal(header.indexOf("bash"), runningTitleColumn, "completion must not shift the title");
        }
        assert.deepEqual(call.render(120), ["  bash | Check lifecycle"]);
        assert.equal(state.pilotCallSpinner, null);
        const afterCompletion: number = invalidations;
        t.mock.timers.tick(800);
        assert.equal(invalidations, afterCompletion, "finished rows must stop requesting redraws");
    }
});

test("Pi tool execution keeps the spinner through streaming and expansion and stops it on completion", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const definition = {
        name: "bash",
        label: "Bash",
        description: "Exercise animated tool rendering",
        parameters: {type: "object", properties: {}},
        ...rows.bind(bashPresentation()),
        async execute() { return {content: [], details: undefined}; },
    } satisfies ToolDefinition<any, any>;
    const args = {purpose: "Streaming", command: "echo live"};

    for (const isError of [false, true]) {
        let renderRequests = 0;
        const component = new ToolExecutionComponent(
            "bash", `stream-${isError}`, args, {outputPad: 0}, definition,
            {requestRender() { renderRequests++; }} as any, process.cwd(),
        );
        component.setArgsComplete();
        component.markExecutionStarted();
        component.updateResult({content: [{type: "text", text: "partial output"}], isError}, true);
        assert.deepEqual(component.render(120).map(stripAnsi).filter(Boolean), ["⠋ bash | Streaming"]);
        const requestsBeforeTick = renderRequests;
        t.mock.timers.tick(80);
        assert.equal(renderRequests, requestsBeforeTick + 1);
        assert.deepEqual(component.render(120).map(stripAnsi).filter(Boolean), ["⠙ bash | Streaming"]);

        component.setExpanded(true);
        assert.deepEqual(component.render(120).map(stripAnsi).filter(Boolean), [
            "⠙ bash | Streaming", "echo live", "partial output",
        ]);
        rows.toggle(`stream-${isError}`);
        component.setExpanded(false);
        assert.ok(component.render(120).map(stripAnsi).includes("⠙ bash | Streaming"));

        component.updateResult({content: [{type: "text", text: "finished output"}], isError});
        assert.deepEqual(component.render(120).map(stripAnsi).filter(Boolean), [
            "  bash | Streaming", "echo live", "finished output",
        ]);
        const requestsAfterCompletion = renderRequests;
        t.mock.timers.tick(800);
        assert.equal(renderRequests, requestsAfterCompletion);
    }
});

test("clearing tool rows stops independent animations and cannot restart detached rows", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    const rows = new ToolDisplayRows();
    const renderer = rows.bind(bashPresentation());
    const args = {purpose: "Cleanup", command: "true"};
    const state: ToolCallSpinnerState = {};
    let invalidations = 0;
    const context = renderContext(state, {toolCallId: "first", isPartial: true, invalidate: () => invalidations++});
    const first = renderer.renderCall(args, plainTheme, context);
    t.mock.timers.tick(80);

    const secondContext = {...context, toolCallId: "second", state: {} as ToolCallSpinnerState};
    const second = renderer.renderCall(args, plainTheme, secondContext);
    assert.deepEqual(first.render(120), ["⠙ bash | Cleanup"]);
    assert.deepEqual(second.render(120), ["⠋ bash | Cleanup"]);
    t.mock.timers.tick(80);
    assert.equal(invalidations, 3);

    rows.clear();
    rows.clear();
    assert.deepEqual(rows.list(), []);
    for (const options of [context, secondContext]) {
        assert.equal(options.state.pilotCallSpinner, null);
        assert.deepEqual(
            renderer.renderCall(args, plainTheme, options).render(120),
            ["  bash | Cleanup"],
        );
    }
    assert.deepEqual(first.render(120), ["  bash | Cleanup"]);
    assert.deepEqual(second.render(120), ["  bash | Cleanup"]);
    t.mock.timers.tick(800);
    assert.equal(invalidations, 3);
});

test("ordinary bindings keep result-only completion terminal and cached nested layouts pure", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const binding = rows.bind(bashPresentation());
    const nested = rows.callPresentation("bash")!;
    const state: ToolDisplayState = {};
    let invalidations = 0;
    const context = renderContext(state, {isPartial: true, invalidate: () => invalidations++});
    const args = {purpose: "Bound lifecycle", command: "echo fixture"};
    binding.renderCall(args, plainTheme, context);
    rows.toggle(context.toolCallId);
    binding.renderCall({...args, command: "echo updated"}, plainTheme, {...context, executionStarted: true});
    assert.deepEqual(rows.list(), [{
        toolCallId: "call", toolName: "bash", args: {...args, command: "echo updated"}, sequence: 1, full: true,
    }]);
    const beforeNested = rows.list();
    assert.deepEqual(nested(args, plainTheme, ToolDisplayMode.MINIMAL, 120, "⠋"), ["⠋ bash | Bound lifecycle"]);
    assert.deepEqual(rows.list(), beforeNested);
    const beforeTick = invalidations;
    t.mock.timers.tick(80);
    assert.equal(invalidations, beforeTick + 1, "nested layouts do not allocate a second spinner");

    binding.renderResult({content: [{type: "text", text: "finished"}]}, {expanded: false, isPartial: false}, plainTheme, context);
    assert.equal(state.pilotCallSpinner, null, "result completion does not require another call render");
    binding.renderCall(args, plainTheme, context);
    binding.renderResult({content: []}, {expanded: false, isPartial: true}, plainTheme, context);
    const afterCompletion = invalidations;
    t.mock.timers.tick(800);
    assert.equal(invalidations, afterCompletion, "stale partial callbacks cannot restart completed rows");
    rows.clear();
    assert.equal(rows.callPresentation("bash"), nested, "cached bindings outlive row cleanup");
    assert.deepEqual(nested(args, plainTheme, ToolDisplayMode.MINIMAL, 120), ["  bash | Bound lifecycle"]);
    assert.deepEqual(rows.list(), []);
    t.mock.timers.tick(800);
    assert.equal(invalidations, afterCompletion);
});

test("actual Pi HTML rendering of an ordinary adapter neither owns nor completes live rows", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const definition = new WebSearchTool({} as ExtensionAPI, () => assert.fail("rendering cannot execute search"), rows).toolDefinition();
    const args = {query: "Fixture query"};
    let redraws = 0;
    const component = new ToolExecutionComponent("web_search", "live", args, {outputPad: 0}, definition,
        {requestRender() { redraws++; }} as ConstructorParameters<typeof ToolExecutionComponent>[5], process.cwd());
    component.markExecutionStarted();
    rows.toggle("live");
    const observed = rows.list();
    const html = createToolHtmlRenderer({getToolRenderers: () => definition, cwd: process.cwd(), theme: plainTheme});
    for (const id of ["live", "export-only"]) {
        const call = html.renderCall(id, "web_search", args);
        assert.match(call!, /web_search \| Fixture query/);
        assert.doesNotMatch(call!, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
        const result = html.renderResult(id, "web_search", [{type: "text", text: "Fixture result"}], undefined, false);
        assert.match(result!.expanded!, /Fixture result/);
        assert.deepEqual(rows.list(), observed);
    }
    const beforeTick = redraws;
    t.mock.timers.tick(80);
    assert.equal(redraws, beforeTick + 1, "exported results cannot complete the live spinner");
    component.updateResult({content: [], isError: false});
    const completed = redraws;
    t.mock.timers.tick(800);
    assert.equal(redraws, completed);
});

test("ordinary bindings apply padding once in all configured views", () => {
    const spec = bashPresentation();
    const renderer = new ToolPresentationRenderer(spec);
    const rows = new ToolDisplayRows();
    const binding = rows.bind(spec);
    const args = {purpose: "Padding", command: "fixture command"};
    const result = {content: [{type: "text", text: "fixture result"}]};
    for (const mode of Object.values(ToolDisplayMode)) {
        rows.modes.setViews(mode, mode);
        for (const outputPad of [0, 1, 3]) {
            const context = renderContext({}, {outputPad});
            assert.deepEqual(binding.renderCall(args, plainTheme, context).render(40),
                renderer.renderCall(args, plainTheme, mode, {outputPad}).render(40));
            assert.deepEqual(binding.renderResult(result, {expanded: false, isPartial: false}, plainTheme, context).render(40),
                renderer.renderResult(result, plainTheme, {outputPad}, mode).render(40));
        }
    }
    rows.clear();
});

test("memory shows the librarian reply as an inline aside, with sources only in Full", (t) => {
    const italic = t.mock.method(Theme.prototype, "italic");
    const fg = t.mock.method(Theme.prototype, "fg");
    const {component, rows} = memoryRow(t);
    const view = () => component.render(80).map(stripAnsi).map(line => line.trim()).filter(Boolean);
    const header = "memory | Earlier decisions?";
    const answer = numberedLines(14);
    const text = JSON.stringify({outcome: "answered", answer, citations: ["Project", "\x1b[8mUI"]});
    component.updateResult({content: [{type: "text", text}], isError: false});
    assert.deepEqual(view(), [header, ...answer.split("\n")]);
    const styled = fg.mock.calls.find(call => call.arguments[0] === ThemeColor.thinkingText && call.arguments[1] === "line 1");
    assert.ok(styled && italic.mock.calls.some(call => call.arguments[0] === styled.result));
    component.setExpanded(true);
    assert.deepEqual(view(), [header, "... (2 earlier lines)", ...answer.split("\n").slice(-12)]);
    rows.toggle("lookup");
    assert.deepEqual(view(), [header, ...answer.split("\n"), "Sources: Project · UI"]);
    assert.doesNotMatch(component.render(80).join(""), /\x1b\[8m/);
    rows.modes.setViews(ToolDisplayMode.HIDDEN, ToolDisplayMode.HIDDEN);
    assert.deepEqual(view(), [header, "... (2 earlier lines)", ...answer.split("\n").slice(-12)]);
});

test("memory wraps and sanitizes decoded answers without treating errors or old text as replies", (t) => {
    const {component} = memoryRow(t);
    const update = (text: string, isError = false) => component.updateResult({content: [{type: "text", text}], isError});
    update(JSON.stringify({outcome: "partial", answer: "\x1b[8m界🙂\x1b[2J\nNext line\x1b\x1b[0m[8m", citations: ["Page"]}));
    assert.doesNotMatch(component.render(80).join(""), /\x1b\[(?:8m|2J)/);
    const view = () => component.render(80).map(stripAnsi).join("\n");
    assert.match(view(), /Partial: 界🙂\n Next line/);
    for (const width of [1, 4, 9, 20]) assert.ok(component.render(width).every(line => displayWidth(line) <= width));
    update(JSON.stringify({outcome: "unanswered", answer: "No memories yet.", citations: []}));
    assert.match(view(), /No memories yet\./);
    update("older result");
    assert.doesNotMatch(view(), /older result/);
    component.setExpanded(true);
    assert.match(view(), /older result/);
    update("Lookup failed", true);
    assert.match(view(), /Lookup failed/);
});

test("minimal presentation shows title arguments and hides successful or failed output", () => {
    const renderer = new ToolPresentationRenderer(bashPresentation());
    const args = {
        purpose: "Build the native helper",
        command: "npm run build",
        timeout: 300,
    };

    assert.deepEqual(
        renderer.renderCall(args, plainTheme, ToolDisplayMode.MINIMAL).render(120),
        ["  bash | Build the native helper (timeout 300s)"],
    );
    assert.deepEqual(
        renderer.renderResult(
            {content: [{type: "text", text: "success"}]},
            plainTheme,
            {},
            ToolDisplayMode.MINIMAL,
        ).render(120),
        [],
    );
    assert.deepEqual(
        renderer.renderResult(
            {content: [{type: "text", text: "failure details"}]},
            plainTheme,
            {isError: true},
            ToolDisplayMode.MINIMAL,
        ).render(120),
        [],
    );
});

test("hidden finished calls are compact and only expanded modes format body arguments", () => {
    type Args = {block: string; path: string; range: string; note: string};
    const formatted: string[] = [];
    const format = (key: string, value: unknown): string => {
        formatted.push(key);
        return String(value);
    };
    const renderer = new ToolPresentationRenderer<Args>({
        toolName: "mixed",
        arguments: [
            {key: "block", layout: ToolArgumentLayout.BLOCK, format: (value) => format("block", value)},
            {key: "path", placement: ToolArgumentPlacement.TITLE_PRIMARY, format: (value) => format("path", value)},
            {key: "range", placement: ToolArgumentPlacement.TITLE_SECONDARY, format: (value) => format("range", value)},
            {key: "note", format: (value) => format("note", value)},
        ],
    });
    const args = {block: "line 1\nline 2", path: "file.txt", range: ":2", note: "first"};

    for (const mode of Object.values(ToolDisplayMode)) {
        formatted.length = 0;
        const lines = renderer.renderCall(args, plainTheme, mode, {isError: true}).render(120);
        const compact = mode === ToolDisplayMode.MINIMAL || mode === ToolDisplayMode.HIDDEN;
        assert.deepEqual(lines, compact
            ? ["  mixed | file.txt:2"]
            : ["  mixed | file.txt:2", "note: first", "block:", "line 1", "line 2"]);
        assert.deepEqual(formatted, compact
            ? ["path", "range"]
            : ["path", "range", "note", "block"]);
    }
});

test("truncated presentation keeps argument heads and output tails", () => {
    const renderer = new ToolPresentationRenderer(bashPresentation());
    const call = renderer.renderCall({
        purpose: "Exercise truncation",
        command: numberedLines(10),
    }, plainTheme, ToolDisplayMode.TRUNCATED).render(120);
    const result = renderer.renderResult(
        {content: [{type: "text", text: numberedLines(8)}]},
        plainTheme,
        {},
        ToolDisplayMode.TRUNCATED,
    ).render(120);

    assert.deepEqual(call.slice(0, 3), [
        "  bash | Exercise truncation",
        "line 1",
        "line 2",
    ]);
    assert.equal(call.at(-1), "... (2 more lines)");
    assert.equal(result[1]?.includes("3 earlier lines"), true);
    assert.deepEqual(result.slice(-5), ["line 4", "line 5", "line 6", "line 7", "line 8"]);
});

test("tail argument previews leave compact display and Full head safety limits unchanged", () => {
    const renderer = new ToolPresentationRenderer<{content: string}>({
        toolName: "preview-direction",
        arguments: [{
            key: "content", layout: ToolArgumentLayout.BLOCK,
            direction: ToolTextDirection.HEAD, previewDirection: ToolTextDirection.TAIL,
            previewLines: 3, maxFullLines: 4,
        }],
    });
    const args = {content: numberedLines(10)};
    assert.deepEqual(renderer.renderCall(args, plainTheme, ToolDisplayMode.TRUNCATED).render(120), [
        "  preview-direction", "... (7 earlier lines)", "line 8", "line 9", "line 10",
    ]);
    assert.deepEqual(renderer.renderCall(args, plainTheme, ToolDisplayMode.FULL).render(120), [
        "  preview-direction", "line 1", "line 2", "line 3", "... (7 lines omitted from display)",
    ]);
    assert.deepEqual(renderer.renderCall(args, plainTheme, ToolDisplayMode.MINIMAL).render(120), ["  preview-direction"]);
    assert.deepEqual(renderer.renderCall(args, plainTheme, ToolDisplayMode.HIDDEN, {isPartial: true}).render(120),
        renderer.renderCall(args, plainTheme, ToolDisplayMode.TRUNCATED).render(120));
});

test("tail argument previews apply character and wrapped-row limits at the preview boundary only", () => {
    const renderer = new ToolPresentationRenderer<{content: string}>({
        toolName: "characters",
        arguments: [{
            key: "content", layout: ToolArgumentLayout.BLOCK,
            previewDirection: ToolTextDirection.TAIL, maxCharacters: 5,
        }],
    });
    assert.deepEqual(renderer.renderCall({content: "abcdefghij"}, plainTheme, ToolDisplayMode.TRUNCATED).render(120),
        ["  characters", "[display truncated]", "fghij"]);
    assert.deepEqual(renderer.renderCall({content: "abcdefghij"}, plainTheme, ToolDisplayMode.FULL).render(120),
        ["  characters", "abcde", "[display truncated]"]);
    const wrapped = new ToolPresentationRenderer<{content: string}>({
        toolName: "wrapped",
        arguments: [{key: "content", layout: ToolArgumentLayout.BLOCK,
            previewDirection: ToolTextDirection.TAIL, previewLines: 3, wrap: true}],
    });
    const content = `START${"x".repeat(500)}END`;
    for (const width of [8, 40, 80]) {
        const preview = wrapped.renderCall({content}, plainTheme, ToolDisplayMode.TRUNCATED, {outputPad: 1}).render(width);
        assert.ok(preview.length <= 5, "header, fold notice, and three visual content rows");
        assert.ok(preview.at(-1)!.includes("END"));
        assert.equal(preview.some((line) => line.includes("START")), false);
        assert.ok(preview.every((line) => displayWidth(line) <= width));
        const full = wrapped.renderCall({content}, plainTheme, ToolDisplayMode.FULL).render(width);
        assert.equal(full.slice(1).join(""), content);
    }
});

test("known arguments retain declared order, unknown arguments sort, and blocks render last", () => {
    type Args = {block: string; known: string};
    const presentation = {
        toolName: "ordered",
        arguments: [
            {key: "block", layout: ToolArgumentLayout.BLOCK},
            {key: "known"},
        ],
    } satisfies ToolPresentationSpec<Args>;
    const renderer = new ToolPresentationRenderer(presentation);

    assert.deepEqual(
        renderer.renderCall({
            block: "configured block",
            known: "configured inline",
            zeta: 2,
            alpha: 1,
            unknownBlock: "first\nsecond",
        } as Args, plainTheme, ToolDisplayMode.FULL).render(120),
        [
            "  ordered",
            "known: configured inline",
            "alpha: 1",
            "zeta: 2",
            "block:",
            "configured block",
            "unknownBlock:",
            "first",
            "second",
        ],
    );
});

test("body argument values honor configured colors", () => {
    type Args = {inline: string; block: string};
    const presentation = {
        toolName: "colored",
        arguments: [
            {key: "inline", color: ThemeColor.warning},
            {key: "block", layout: ToolArgumentLayout.BLOCK, color: ThemeColor.text},
        ],
    } satisfies ToolPresentationSpec<Args>;
    const colorTheme = {
        fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
        bold: (text: string) => text,
    } as unknown as Theme;
    const renderer = new ToolPresentationRenderer(presentation);

    assert.deepEqual(
        renderer.renderCall({inline: "configured inline", block: "first\nsecond"}, colorTheme, ToolDisplayMode.FULL)
            .render(120),
        [
            "  <toolTitle>colored</toolTitle>",
            "<dim>inline:</dim> <warning>configured inline</warning>",
            "<dim>block:</dim>",
            "<text>first</text>",
            "<text>second</text>",
        ],
    );
});

test("result rows can select foreground colors without whole-line backgrounds", () => {
    type Args = Record<string, never>;
    const renderer = new ToolPresentationRenderer({
        toolName: "diff",
        arguments: [],
        result: {
            direction: ToolTextDirection.HEAD,
            color: (line) => line.startsWith("+") ? ThemeColor.toolDiffAdded : ThemeColor.toolDiffRemoved,
        },
    } satisfies ToolPresentationSpec<Args>);
    const colorTheme = {
        fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
        bold: (text: string) => text,
    } as unknown as Theme;

    assert.deepEqual(
        renderer.renderResult(
            {content: [{type: "text", text: "+added\n-removed"}]},
            colorTheme,
            {},
            ToolDisplayMode.FULL,
        ).render(120),
        [
            "",
            "<toolDiffAdded>+added</toolDiffAdded>",
            "<toolDiffRemoved>-removed</toolDiffRemoved>",
        ],
    );
});

test("full presentation retains hard row and terminal-width limits", () => {
    type Args = {content: string};
    const presentation = {
        toolName: "bounded",
        maxCallLines: 6,
        arguments: [{key: "content", layout: ToolArgumentLayout.BLOCK}],
        result: {direction: ToolTextDirection.TAIL, maxFullLines: 4},
    } satisfies ToolPresentationSpec<Args>;
    const renderer = new ToolPresentationRenderer(presentation);

    const callLines = renderer.renderCall(
        {content: numberedLines(20)},
        plainTheme,
        ToolDisplayMode.FULL,
    ).render(20);
    assert.equal(callLines.length, 6);
    assert.equal(callLines[5], "... (16 lines omitt…");
    assert.equal(callLines.every((line) => displayWidth(line) <= 20), true);
    assert.deepEqual(
        renderer.renderResult(
            {content: [{type: "text", text: numberedLines(10)}]},
            plainTheme,
            {},
            ToolDisplayMode.FULL,
        ).render(120),
        ["", "... (7 lines omitted from display)", "line 8", "line 9", "line 10"],
    );
});

test("every display mode enforces Pi's width contract", () => {
    const renderer = new ToolPresentationRenderer(bashPresentation());
    const ansiTheme = {
        fg: (_color: string, text: string) => `\x1b[31m${text}\x1b[39m`,
        bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
    } as unknown as Theme;
    const args = {
        purpose: "◽ purpose ".repeat(20),
        command: "printf '界🙂' ".repeat(20),
    };
    const result = {content: [{type: "text", text: "👨‍👩‍👧‍👦 output ◽ ".repeat(20)}]};

    for (const mode of Object.values(ToolDisplayMode)) {
        for (const width of [1, 2, 10, 20]) {
            const lines = [
                ...renderer.renderCall(args, ansiTheme, mode).render(width),
                ...renderer.renderResult(result, ansiTheme, {}, mode).render(width),
            ];
            assert.equal(
                lines.every((line) => displayWidth(line) <= width),
                true,
                `${mode} produced an over-wide line at width ${width}`,
            );
        }
    }
});

test("character safety limits retain the configured head or tail boundary", () => {
    type Args = {content: string};
    const presentation = {
        toolName: "character-bounded",
        arguments: [{key: "content", layout: ToolArgumentLayout.BLOCK, maxCharacters: 5}],
        result: {direction: ToolTextDirection.TAIL, maxCharacters: 5},
    } satisfies ToolPresentationSpec<Args>;
    const renderer = new ToolPresentationRenderer(presentation);

    assert.deepEqual(
        renderer.renderCall({content: "abcdefghij"}, plainTheme, ToolDisplayMode.FULL).render(120),
        ["  character-bounded", "abcde", "[display truncated]"],
    );
    assert.deepEqual(
        renderer.renderResult(
            {content: [{type: "text", text: "abcdefghij"}]},
            plainTheme,
            {},
            ToolDisplayMode.FULL,
        ).render(120),
        ["", "[display truncated]", "fghij"],
    );
});

test("secondary owners consume declared arguments and retain independent title parts", () => {
    type Args = {path: string; offset?: number; limit?: number; encoding?: string};
    const presentation = {
        toolName: "read",
        arguments: [
            {key: "path", placement: ToolArgumentPlacement.TITLE_PRIMARY, color: ThemeColor.text},
            {
                key: "offset",
                placement: ToolArgumentPlacement.TITLE_SECONDARY,
                color: ThemeColor.warning,
                format: (_value, args) => {
                    const from = args.offset ?? 1;
                    return args.limit === undefined ? `:${from}` : `:${from}-${from + args.limit - 1}`;
                },
            },
            {key: "limit", placement: ToolArgumentPlacement.TITLE_SECONDARY, consumedBy: "offset"},
            {
                key: "encoding",
                placement: ToolArgumentPlacement.TITLE_SECONDARY,
                format: (value) => ` (${String(value)})`,
            },
        ],
    } satisfies ToolPresentationSpec<Args>;
    const renderer = new ToolPresentationRenderer(presentation);

    assert.deepEqual(
        renderer.renderCall(
            {path: "file.txt", offset: 2, limit: 2, encoding: "utf8"},
            plainTheme,
            ToolDisplayMode.MINIMAL,
        ).render(120),
        ["  read | file.txt:2-3 (utf8)"],
    );
    assert.deepEqual(
        renderer.renderCall({path: "file.txt", limit: 2}, plainTheme, ToolDisplayMode.MINIMAL).render(120),
        ["  read | file.txt:1-2"],
    );
});

test("presentation specifications reject ambiguous argument declarations", () => {
    type Args = {value: string};
    assert.throws(
        () => new ToolPresentationRenderer({
            toolName: "duplicate",
            arguments: [{key: "value"}, {key: "value"}],
        } satisfies ToolPresentationSpec<Args>),
        /duplicate argument: value/,
    );
    assert.throws(
        () => new ToolPresentationRenderer({
            toolName: "forward-consumption",
            arguments: [
                {
                    key: "value",
                    placement: ToolArgumentPlacement.TITLE_SECONDARY,
                    consumedBy: "owner",
                },
                {
                    key: "owner",
                    placement: ToolArgumentPlacement.TITLE_SECONDARY,
                    format: String,
                },
            ],
        } satisfies ToolPresentationSpec<{value: string; owner: string}>),
        /must reference an earlier argument: owner/,
    );
});

test("Pi shows the edit replacement preview throughout argument streaming and execution, then collapses it", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const definition = renderingEditTool(rows);
    for (const isError of [false, true]) {
        let renderRequests = 0;
        const ui = {requestRender() { renderRequests++; }} as NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[5]>;
        const component = new ToolExecutionComponent(
            "edit", "edit-stream-" + isError, {path: "render-only-missing-file.ts"}, {outputPad: 0}, definition, ui, process.cwd(),
        );
        const view = () => component.render(120).map(stripAnsi).filter(Boolean);
        assert.deepEqual(view(), ["⠋ edit | render-only-missing-file.ts"]);
        component.updateArgs({path: "render-only-missing-file.ts", edits: [{oldText: "old value"}]});
        assert.equal(view()[0], "⠋ edit | render-only-missing-file.ts (1 replacement)");
        const args = {path: "render-only-missing-file.ts", edits: [{oldText: "old value", newText: "first line"}]};
        component.updateArgs(args);
        assert.ok(view().includes("Requested replacement 1 (preview):"));
        assert.ok(view().includes("+first line"));
        const grown = {...args, edits: [{...args.edits[0]!, newText: "first line\n界🙂 second line"}]};
        const original = structuredClone(grown);
        component.updateArgs(grown);
        assert.ok(view().includes("+界🙂 second line"));
        component.setArgsComplete();
        assert.ok(view().includes("+界🙂 second line"));
        component.markExecutionStarted();
        assert.ok(view().includes("+界🙂 second line"));
        component.updateResult({content: [{type: "text", text: "still working"}], isError: false}, true);
        assert.ok(view().includes("still working"));
        assert.ok(view().includes("+first line"));
        component.setExpanded(true);
        component.setExpanded(false);
        assert.ok(view().includes("+first line"));
        const beforeTick = renderRequests;
        t.mock.timers.tick(80);
        assert.equal(renderRequests, beforeTick + 1);
        assert.equal(view()[0], "⠙ edit | render-only-missing-file.ts (1 replacement)");
        for (const width of [1, 2, 10, 30, 80]) {
            const lines = component.render(width);
            assert.ok(lines.every((line) => displayWidth(line) <= width));
            assert.ok(lines.map(stripAnsi).every((line) => !/[ \t]+$/.test(line)));
        }
        const result = {
            content: [{type: "text" as const, text: isError ? "edit failed" : "edit complete"}],
            details: isError ? undefined : {diff: "-old value\n+applied value", patch: "", firstChangedLine: 1},
            isError,
        };
        component.updateResult(result);
        assert.deepEqual(view(), ["  edit | render-only-missing-file.ts (1 replacement)"]);
        const afterCompletion = renderRequests;
        t.mock.timers.tick(800);
        assert.equal(renderRequests, afterCompletion);
        component.setExpanded(true);
        assert.ok(view().includes(isError ? "edit failed" : "+applied value"));
        assert.equal(view().includes("Requested replacement 1 (preview):"), false);
        assert.equal(view().includes("+first line"), false);
        assert.deepEqual(grown, original, "rendering must not mutate edit arguments");
    }
});

test("working edit previews are truncated by default and preserve the row-local full override", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const args = {path: "render-only.ts", edits: [{oldText: numberedLines(50), newText: numberedLines(30)}]};
    const ui = {requestRender() {}} as NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[5]>;
    const component = new ToolExecutionComponent("edit", "edit-long", args, {outputPad: 0}, renderingEditTool(rows), ui, process.cwd());
    const view = () => component.render(120).map(stripAnsi).filter(Boolean);
    assert.deepEqual(view().slice(-12), numberedLines(30).split("\n").slice(-12).map((line) => `+${line}`));
    assert.equal(view().includes("+line 1"), false);
    assert.ok(view().some((line) => /19 earlier lines/.test(line)));
    assert.ok(view().length <= 15);
    component.updateArgs({...args, edits: [{...args.edits[0]!, newText: numberedLines(45)}]});
    assert.deepEqual(view().slice(-12), numberedLines(45).split("\n").slice(-12).map((line) => `+${line}`));
    assert.equal(view().includes("+line 30"), false, "older lines must leave the preview as replacement text grows");
    component.setExpanded(true);
    assert.equal(view().includes("+line 1"), false);
    assert.equal(rows.toggle("edit-long"), true);
    component.setExpanded(false);
    assert.ok(view().includes("+line 1"));
    assert.ok(view().includes("+line 45"));
    assert.equal(rows.toggle("edit-long"), false);
    assert.equal(view().includes("+line 1"), false);
    assert.ok(view().includes("+line 45"));
    rows.toggle("edit-long");
    component.updateResult({content: [{type: "text", text: "done"}], isError: false});
    assert.deepEqual(view(), ["  edit | render-only.ts (1 replacement)", "done"]);
    rows.toggle("edit-long");
    assert.deepEqual(view(), ["  edit | render-only.ts (1 replacement)"]);
});

test("working edit previews tolerate missing and partial entries and distinguish deletion", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const ui = {requestRender() {}} as NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[5]>;
    const component = new ToolExecutionComponent("edit", "edit-partial", {}, {outputPad: 0}, renderingEditTool(rows), ui, process.cwd());
    for (const edits of [undefined, null, "streaming", {}, [], [null, {}, {oldText: "only old"}]]) {
        component.updateArgs({path: "partial.ts", edits});
        assert.ok(component.render(120).map(stripAnsi).some((line) => line.includes("edit | partial.ts")));
    }
    component.updateArgs({path: "partial.ts", edits: [
        null, {}, {oldText: "waiting"}, {newText: "available new text"}, {oldText: "remove this", newText: ""},
    ]});
    const view = component.render(120).map(stripAnsi);
    assert.ok(view.includes("Requested replacement 4 (preview):"));
    assert.ok(view.includes("+available new text"));
    assert.ok(view.includes("Requested replacement 5 (preview): delete matched text"));
    assert.equal(view.some((line) => line.includes("Requested replacement 3")), false);
    component.updateArgs({path: "partial.ts", edits: [{newText: "replacement refreshed"}]});
    const updated = component.render(120).map(stripAnsi);
    assert.ok(updated.includes("+replacement refreshed"));
    assert.equal(updated.includes("+available new text"), false);
    component.updateResult({content: [{type: "text", text: "cancelled"}], isError: true});
    assert.deepEqual(component.render(120).map(stripAnsi).filter(Boolean), ["  edit | partial.ts (1 replacement)"]);
});

test("working edit partial results retain truncation, full override, and completion semantics", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const ui = {requestRender() {}} as NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[5]>;
    const component = new ToolExecutionComponent("edit", "edit-partial-result", {path: "result.ts"}, {outputPad: 0}, renderingEditTool(rows), ui, process.cwd());
    component.setArgsComplete();
    component.markExecutionStarted();
    component.updateResult({content: [{type: "text", text: numberedLines(30)}], isError: false}, true);
    const view = () => component.render(120).map(stripAnsi).filter(Boolean);
    assert.deepEqual(view().slice(-12), numberedLines(30).split("\n").slice(-12));
    assert.equal(view().includes("line 1"), false);
    assert.ok(view().some((line) => /18 earlier lines/.test(line)));
    component.updateResult({content: [{type: "text", text: numberedLines(45)}], isError: false}, true);
    assert.deepEqual(view().slice(-12), numberedLines(45).split("\n").slice(-12));
    assert.equal(view().includes("line 30"), false, "partial results must follow the latest streamed lines");
    rows.toggle("edit-partial-result");
    assert.ok(view().includes("line 1"));
    assert.ok(view().includes("line 45"));
    rows.toggle("edit-partial-result");
    assert.equal(view().includes("line 1"), false);
    assert.ok(view().includes("line 45"));
    component.updateResult({content: [{type: "text", text: "complete"}], isError: false});
    assert.deepEqual(view(), ["  edit | result.ts"]);
});

test("completed edit diffs show the tail when expanded and retain minimal and full display", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const ui = {requestRender() {}} as NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[5]>;
    const args = {path: "diff.ts", edits: [{oldText: "old value", newText: "requested value"}]};
    const component = new ToolExecutionComponent("edit", "edit-diff", args, {outputPad: 0}, renderingEditTool(rows), ui, process.cwd());
    component.setArgsComplete();
    component.markExecutionStarted();
    const diffLines = ["-old value", ...numberedLines(30).split("\n").map((line) => `+${line}`)];
    component.updateResult({
        content: [{type: "text", text: "edit complete"}],
        details: {diff: diffLines.join("\n"), patch: "", firstChangedLine: 1},
        isError: false,
    });
    const view = () => component.render(120).map(stripAnsi).filter(Boolean);
    const header = "  edit | diff.ts (1 replacement)";
    assert.deepEqual(view(), [header]);
    component.setExpanded(true);
    assert.deepEqual(view().slice(-12), diffLines.slice(-12));
    assert.equal(view().includes("+line 1"), false);
    assert.ok(view().some((line) => /19 earlier lines/.test(line)));
    assert.equal(view().includes("edit complete"), false, "completed previews must use the applied diff");
    assert.equal(view().includes("+requested value"), false);
    rows.toggle("edit-diff");
    component.setExpanded(false);
    assert.deepEqual(view(), [header, ...diffLines]);
    rows.toggle("edit-diff");
    assert.deepEqual(view(), [header]);
});

test("working edit previews normalize newlines and reuse character and terminal-safety limits", (t) => {
    t.mock.timers.enable({apis: ["setInterval"]});
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const ui = {requestRender() {}} as NonNullable<ConstructorParameters<typeof ToolExecutionComponent>[5]>;
    const component = new ToolExecutionComponent("edit", "edit-safe", {}, {outputPad: 0}, renderingEditTool(rows), ui, process.cwd());
    const args = {path: "safe.ts", edits: [{newText: "alpha\r\nbeta\rgamma\n\tindent\x1b[2J\x1b]0;unsafe-title\x07\x00value"}]};
    const original = structuredClone(args);
    component.updateArgs(args);
    const view = component.render(120).map(stripAnsi);
    for (const line of ["+alpha", "+beta", "+gamma", "+  indentvalue"]) assert.ok(view.includes(line));
    assert.equal(view.some((line) => /unsafe-title|[\x00\x07\x1b\r]/.test(line)), false);
    assert.deepEqual(args, original);
    component.updateArgs({path: "safe.ts", edits: [{newText: "x".repeat(70 * 1024)}]});
    assert.ok(component.render(120).map(stripAnsi).includes("[display truncated]"));
    rows.toggle("edit-safe");
    assert.ok(component.render(120).map(stripAnsi).includes("[display truncated]"));
    for (const width of [1, 2, 10, 30, 80]) {
        const lines = component.render(width);
        assert.ok(lines.every((line) => displayWidth(line) <= width));
        assert.ok(lines.length <= 6);
    }
    component.updateResult({content: [{type: "text", text: "done"}], isError: false});
});

function renderingEditTool(rows: ToolDisplayRows): ReturnType<EditTool["toolDefinition"]> {
    return new EditTool(
        {} as ExtensionAPI,
        () => assert.fail("rendering must not access the policy runtime or execute edits"),
        rows,
    ).toolDefinition();
}

function bashPresentation(): ToolPresentationSpec<{
    purpose: string;
    command: string;
    timeout?: number;
}> {
    return {
        toolName: "bash",
        arguments: [
            {key: "purpose", placement: ToolArgumentPlacement.TITLE_PRIMARY},
            {
                key: "timeout",
                placement: ToolArgumentPlacement.TITLE_SECONDARY,
                format: (value) => ` (timeout ${String(value)}s)`,
            },
            {key: "command", layout: ToolArgumentLayout.BLOCK, direction: ToolTextDirection.HEAD},
        ],
        result: {direction: ToolTextDirection.TAIL},
    };
}

function memoryRow(t: test.TestContext) {
    initTheme("dark");
    const rows = new ToolDisplayRows();
    t.after(() => rows.clear());
    const tool = memoryTool(() => assert.fail("rendering must not query memory"), () => {}, rows);
    const component = new ToolExecutionComponent("memory", "lookup", {purpose: "Earlier decisions?"},
        {outputPad: 1}, tool, {requestRender() {}} as ConstructorParameters<typeof ToolExecutionComponent>[5], process.cwd());
    component.setArgsComplete();
    component.markExecutionStarted();
    return {component, rows};
}

function stripAnsi(value: string): string {
    return value.replace(/\x1b\[[0-?]*[ -/]*m/g, "");
}

type DisplayContext = Parameters<ReturnType<ToolDisplayRows["bind"]>["renderCall"]>[2];

function renderContext(state: ToolDisplayState, options: Partial<DisplayContext> = {}): DisplayContext {
    return {
        keyText, keyHint, args: {}, toolCallId: "call", state, invalidate() {}, lastComponent: undefined,
        cwd: process.cwd(), executionStarted: false, argsComplete: true,
        isPartial: false, expanded: false, showImages: false, isError: false,
        durationMs: undefined, outputPad: 0,
        ...options,
    };
}

function numberedLines(count: number): string {
    return Array.from({length: count}, (_, index) => `line ${index + 1}`).join("\n");
}
