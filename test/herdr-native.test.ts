import assert from "node:assert/strict";
import {test} from "node:test";
import {setImmediate} from "node:timers/promises";
import {initTheme, InteractiveMode, type ExtensionContext} from "@earendil-works/pi-coding-agent";
import {Container, formatProgramStatus, type Component, type ProgramStatus, type Terminal} from "@earendil-works/pi-tui";
import {KeybindingsManager} from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import {ProgramStatusReporter} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/program-status-reporter.js";
import {PolicyDecisionFlow, type PolicyChoice} from "../src/policy/PolicyDecisionFlow.js";
import {PolicyAccessType, PolicyResolutionSource, PolicyResponse, PolicyResult} from "../src/policy/types.js";
import {UiDecisionFlowManager} from "../src/tui/UiDecisionFlowManager.js";

// Exercise Pi 1.11's actual dialog stack and status reporter, not an imitation of
// its blockedKind defaults. Do not construct a runtime, start a TUI or load Pilot IPC.
function nativeDialogs() {
    initTheme("dark");
    const reports: ProgramStatus[] = [];
    const terminal: Terminal = {
        columns: 80, rows: 24, kittyProtocolActive: false,
        start() { assert.fail("unexpected terminal start"); },
        write() { assert.fail("unexpected terminal output"); },
        stop() {}, async drainInput() {}, moveBy() {}, hideCursor() {}, showCursor() {},
        clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {},
        setProgramStatus(status) { reports.push(status); },
    };
    const programStatus = new ProgramStatusReporter(() => terminal, () => undefined);
    let focused: Component | undefined;
    // Test-only seam into the pinned interactive mode: supply just the backing
    // fields of inline dialogs, retaining Pi's own custom(), input() and disposal.
    const host = Object.assign(Object.create(InteractiveMode.prototype), {
        programStatus, extensionDialogs: [], editorContainer: new Container(),
        editor: {invalidate() {}, getText: () => "", setText() {}},
        ui: {requestRender() {}, setFocus(component: Component) { focused = component; }},
        keybindings: new KeybindingsManager(),
    }) as {createExtensionUIContext(): ExtensionContext["ui"]};
    const ui = host.createExtensionUIContext();
    const ctx = {mode: "tui", hasUI: true, ui} as ExtensionContext;
    const policy = new PolicyDecisionFlow({decisionFlows: new UiDecisionFlowManager(ctx)});
    const target = "https://example.invalid/sensitive-target";
    const access = PolicyAccessType.HTTP_GET;
    const complete = async (choice: PolicyChoice) => new PolicyResult(target, access, choice.uri, choice.lifetime,
        choice.status, choice.reason, PolicyResolutionSource.NEW_USER_DECISION);
    return {
        ui, programStatus, reports,
        request: (signal?: AbortSignal) => policy.resolveQueuedPolicy(target, access, {
            beforePrompt: () => undefined, complete,
        }, signal, {
            requestId: "request", requestingAgentIdentifier: "child",
            ancestry: [{agentIdentifier: "child", role: "reviewer", task: "sensitive-task"}],
            toolCall: {command: "sensitive-command"},
        }),
        async press(key: string) {
            assert.ok(focused?.handleInput);
            focused.handleInput(key);
            await setImmediate();
        },
    };
}

const permission = {state: "blocked", app: "pi", kind: "permission", message: "Policy approval required"};

test("Pi reports a child-requested policy dialog at the root and resumes work until settlement", async () => {
    const {programStatus, reports, request, press} = nativeDialogs();
    programStatus.handleEvent({type: "agent_start"});
    const pending = request();
    await setImmediate();
    assert.deepEqual(reports.at(-1), permission);
    const label = Buffer.from(permission.message).toString("base64");
    assert.equal(formatProgramStatus(reports.at(-1)!), `\x1b]7501;state=blocked:app=pi:kind=permission:msg=${label}\x1b\\`);
    await press("\r"); // scope
    await press("\x1b[B"); // deny
    await press("\r");
    await press("\r"); // once
    assert.deepEqual(reports.filter(report => report.state === "blocked"), [
        permission, permission, permission,
        {state: "blocked", app: "pi", kind: "question", message: "Reason for denying access (optional)"},
    ]);
    await press("\r");
    assert.equal((await pending).matchedStatus, PolicyResponse.DENIED);
    assert.equal(reports.at(-1)?.state, "working");
    programStatus.handleEvent({type: "agent_end", messages: [], willRetry: true});
    assert.equal(reports.at(-1)?.state, "working");
    programStatus.handleEvent({type: "agent_start"});
    programStatus.handleEvent({type: "agent_settled", aborted: false});
    assert.equal(reports.at(-1)?.state, "done");
    assert.doesNotMatch(JSON.stringify(reports), /sensitive-/);
});

test("native status tracks the visible dialog, not the legacy reporter's aggregate wait", async () => {
    const {ui, programStatus, reports, request} = nativeDialogs();
    programStatus.report();
    const approval = new AbortController();
    const pending = request(approval.signal);
    await setImmediate();
    const other = new AbortController();
    const input = ui.input("Another question\nsensitive-details", undefined, {signal: other.signal});
    other.abort();
    await input;
    approval.abort();
    assert.equal((await pending).matchedStatus, PolicyResponse.DENIED);
    assert.deepEqual(reports, [
        {state: "idle", app: "pi"}, permission,
        {state: "blocked", app: "pi", kind: "question", message: "Another question"},
        permission, {state: "idle", app: "pi"},
    ]);
});
