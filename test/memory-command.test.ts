import assert from "node:assert/strict";
import test, {type TestContext} from "node:test";
import {setImmediate} from "node:timers/promises";
import {stripVTControlCharacters} from "node:util";
import {initTheme, type ExtensionCommandContext} from "@earendil-works/pi-coding-agent";
import {getKeybindings, type Component, type TUI} from "@earendil-works/pi-tui";
import {theme} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import {MemoryCommand} from "../src/commands/MemoryCommand.js";
import {MemoryRuntime, type MemorySettings} from "../src/memory/MemoryRuntime.js";
import {SubagentReasoningSkill} from "../src/subagents/SubagentReasoning.js";
import {SubagentRuntime} from "../src/subagents/SubagentRuntime.js";
import {SettingsChoice} from "../src/tui/SettingsChoice.js";
import {createNativeExtensionApi} from "./fixtures/NativeExtensionApi.js";

const enter = "\r", esc = "\x1b";
const text = (component: Component) => stripVTControlCharacters(component.render(110).join("\n"));
function type(picker: SettingsChoice, query: string) {
    for (const key of query) picker.handleInput(key);
}

async function harness(t: TestContext) {
    initTheme("dark");
    const pi = await createNativeExtensionApi();
    const register = t.mock.method(pi, "registerCommand");
    const runtime = new MemoryRuntime("unused");
    let settings: MemorySettings = {model: "auto", thinking: "medium", maxTurns: 8, readers: 4};
    t.mock.method(runtime, "settings", () => ({...settings}));
    const save = t.mock.method(runtime, "save", (next: MemorySettings) => { settings = next; });
    t.mock.method(runtime, "overview", () => ({memory: "Memory · 4 pages", last: "Latest dream"}));
    t.mock.method(runtime, "history", () => ["Latest dream", "Earlier dream"]);
    const dream = t.mock.method(runtime, "dream");
    dream.mock.mockImplementation(async () => "3 sessions completed");
    const subagents = new SubagentRuntime({builtins: () => [], mcp: () => [], delegate: () => []});
    const models = ["local/one", "other/org/two", "unsafe/\x1b[2J"];
    t.mock.method(subagents, "availableModels", () => models);
    const resolve = t.mock.method(subagents, "resolveAutomaticModel");
    resolve.mock.mockImplementation(async () => "local/one");
    const memory = new MemoryCommand(pi, runtime, subagents);
    memory.register();
    assert.deepEqual(register.mock.calls.map(({arguments: [name]}) => name), ["memory"]);
    const command = register.mock.calls[0].arguments[1];
    const notifications: {message: string; severity: string}[] = [];
    const screens: Component[] = [];
    const widgets: (string | undefined)[] = [];
    let widget: Component | undefined;
    let renders = 0;
    const tui = {requestRender() { renders++; }} as TUI;
    const ctx = {mode: "tui", hasUI: true, ui: {
        notify(message: string, severity: "info" | "warning" | "error" = "info") { notifications.push({message, severity}); },
        setWidget(key: string, factory: Parameters<ExtensionCommandContext["ui"]["setWidget"]>[1]) {
            assert.equal(key, "pi.lot-dreaming");
            widgets.push(factory ? key : undefined);
            widget = typeof factory === "function" ? factory(tui, theme) : undefined;
        },
        async custom(factory: Parameters<ExtensionCommandContext["ui"]["custom"]>[0]) {
            let done!: (value: unknown) => void;
            const result = new Promise((resolve) => { done = resolve; });
            const keys = getKeybindings() as Parameters<typeof factory>[2];
            const screen = await factory(tui, theme, keys, done);
            screens.push(screen);
            try { return await result; } finally { screen.dispose?.(); }
        },
    }} as ExtensionCommandContext;
    async function picker() {
        await setImmediate();
        const screen = screens.shift();
        assert.ok(screen instanceof SettingsChoice);
        return screen;
    }
    const invoke = (args = "") => command.handler(args, ctx);
    return {ctx, command, invoke, picker, screens, notifications, runtime, models, save, resolve, dream,
        widgets, row: () => widget ? text(widget) : "", renders: () => renders, memory};
}

test("/memory status, history and nested completions never start work", async (t) => {
    const h = await harness(t);
    const complete = async (prefix: string) => (await h.command.getArgumentCompletions!(prefix))?.map(({value}) => value);
    assert.deepEqual(await complete(""), ["dream", "cancel", "config", "status", "history"]);
    assert.deepEqual(await complete("d"), ["dream"]);
    assert.deepEqual(await complete("config "), ["config model", "config level", "config budget", "config readers"]);
    assert.deepEqual(await complete("config re"), ["config readers"]);
    assert.deepEqual(await complete("config model "), ["config model auto", "config model local/one", "config model other/org/two"]);
    assert.deepEqual(await complete("config level m"), ["config level medium"]);
    assert.deepEqual(await complete("config budget 32"), ["config budget 32"]);
    assert.deepEqual(await complete("config readers "), Array.from({length: 8}, (_, i) => `config readers ${i + 1}`));
    for (const prefix of ["r", "model ", "dream ", "config dream ", "config readers 9", "config level high "]) {
        assert.deepEqual(await complete(prefix), [], prefix);
    }
    const browsing = h.invoke();
    const menu = await h.picker();
    assert.match(text(menu), /Memory · 4 pages/);
    assert.match(text(menu), /Dream.*Config.*Status.*History/s);
    assert.doesNotMatch(text(menu), /Model|Reasoning level|Budget|Readers/);
    type(menu, "history");
    assert.doesNotMatch(text(menu), /Config/);
    menu.handleInput(enter);
    await browsing;
    assert.equal(h.notifications.at(-1)?.message, "Latest dream\nEarlier dream");
    await h.invoke("history");
    assert.equal(h.notifications.at(-1)?.message, "Latest dream\nEarlier dream");
    await h.invoke("status");
    assert.match(h.notifications.at(-1)!.message, /4 pages\nauto · medium reasoning · 8 turns per session · 4 readers\nLatest dream/);
    h.ctx.mode = "rpc";
    await h.invoke();
    assert.deepEqual(h.notifications.at(-1), h.notifications.at(-2));
    assert.equal(h.resolve.mock.callCount(), 0);
    assert.equal(h.dream.mock.callCount(), 0);
    assert.equal(h.save.mock.callCount(), 0);
});

test("searchable catalogs save on Enter, not on highlight, Escape or a stale selection", async (t) => {
    const h = await harness(t);
    const selecting = h.invoke();
    type(await h.picker(), "config" + enter);
    const config = await h.picker();
    assert.match(text(config), /Model.*auto.*Reasoning level.*medium.*Budget.*8 turns per session.*Readers.*4 in parallel/s);
    type(config, "model" + enter);
    const models = await h.picker();
    assert.match(text(models), /→ ✓ auto/);
    type(models, "two");
    assert.match(text(models), /→ other\/org\/two/);
    assert.equal(h.save.mock.callCount(), 0);
    models.handleInput(enter);
    await selecting;
    assert.equal(h.runtime.settings().model, "other/org/two");
    const cancelled = h.invoke("config model");
    const pinned = await h.picker();
    assert.match(text(pinned), /→ ✓ other\/org\/two/);
    type(pinned, "auto" + esc);
    await cancelled;
    assert.equal(h.save.mock.callCount(), 1);
    const level = h.invoke("config level");
    const levels = await h.picker();
    assert.match(text(levels), /→ ✓ medium/);
    type(levels, "high" + enter);
    await level;
    const budget = h.invoke("config budget");
    const budgets = await h.picker();
    assert.match(text(budgets), /→ ✓ 8/);
    type(budgets, "32" + enter);
    await budget;
    const readers = h.invoke("config");
    type(await h.picker(), "readers" + enter);
    const counts = await h.picker();
    assert.match(text(counts), /→ ✓ 4/);
    type(counts, "8" + enter);
    await readers;
    assert.deepEqual(h.runtime.settings(), {model: "other/org/two", thinking: "high", maxTurns: 32, readers: 8});
    assert.match(h.notifications.at(-1)!.message, /Saved .*8 readers/);
    const stale = h.invoke("config budget");
    const picker = await h.picker();
    await h.invoke("config model auto");
    type(picker, "16" + enter);
    await stale;
    assert.match(h.notifications.at(-1)!.message, /settings changed/i);
    assert.deepEqual(h.runtime.settings(), {model: "auto", thinking: "high", maxTurns: 32, readers: 8});
    assert.equal(h.resolve.mock.callCount(), 0);
    assert.equal(h.dream.mock.callCount(), 0);
});

test("/memory dream immediately resolves MAX once and passes the unchanged settings to one run", async (t) => {
    const h = await harness(t);
    await h.invoke("dream");
    assert.deepEqual(h.resolve.mock.calls.map((call) => call.arguments[0]), [SubagentReasoningSkill.MAX]);
    assert.equal(h.dream.mock.callCount(), 1);
    const [ctx, run] = h.dream.mock.calls[0].arguments;
    assert.equal(ctx, h.ctx);
    assert.equal(run.model, "local/one");
    assert.deepEqual(run.settings, {model: "auto", thinking: "medium", maxTurns: 8, readers: 4});
    assert.equal(h.screens.length, 0);
    await setImmediate();
    assert.deepEqual(h.widgets, ["pi.lot-dreaming", undefined]);
    assert.deepEqual(h.notifications, [{message: "3 sessions completed", severity: "info"}]);
});

test("model selection returns control immediately and can be cancelled without starting a dream", async t => {
    const h = await harness(t);
    h.resolve.mock.mockImplementation(async (_skill, signal) => {
        assert.ok(signal);
        return new Promise<string>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
    });
    await h.invoke("dream");
    assert.match(h.row(), /Dreaming.*Resolving/);
    assert.equal(h.screens.length, 0);
    await h.invoke("dream");
    assert.match(h.notifications.pop()!.message, /already running/);
    assert.equal(h.resolve.mock.callCount(), 1);
    assert.deepEqual(h.widgets, ["pi.lot-dreaming"]);
    await h.invoke("cancel");
    await setImmediate();
    assert.equal(h.dream.mock.callCount(), 0);
    assert.equal(h.row(), "");
    assert.deepEqual(h.notifications, [{message: "Cancelled before processing sessions.", severity: "info"}]);
});

test("menu Dream updates one bottom widget, leaving the editor free; Cancel keeps completed work", async t => {
    const h = await harness(t);
    await h.invoke("config model other/org/two");
    await h.invoke("config level low");
    await h.invoke("config budget 2");
    await h.invoke("config readers 1");
    h.notifications.length = 0;
    let finish!: (summary: string) => void;
    h.dream.mock.mockImplementation(async (_ctx, run) => {
        run.report?.({phase: "Editing", completed: 1, total: 5});
        return new Promise<string>((resolve) => { finish = resolve; });
    });
    const running = h.invoke();
    type(await h.picker(), "dream" + enter);
    await running;
    assert.equal(h.resolve.mock.callCount(), 0);
    assert.equal(h.dream.mock.callCount(), 1);
    const [, run] = h.dream.mock.calls[0].arguments;
    assert.equal(run.model, "other/org/two");
    assert.deepEqual(run.settings, {model: "other/org/two", thinking: "low", maxTurns: 2, readers: 1});
    assert.match(h.row(), /Dreaming.*2\/5.*Editing.*other\/org\/two/);
    assert.equal(h.screens.length, 0);
    const renders = h.renders();
    run.report?.({phase: "Checking", completed: 2, total: 5});
    assert.ok(h.renders() > renders);
    assert.match(h.row(), /3\/5.*Checking/);
    assert.deepEqual(h.widgets, ["pi.lot-dreaming"]);
    const cancelling = h.invoke();
    const menu = await h.picker();
    assert.match(text(menu), /Cancel.*Config.*Status.*History/s);
    assert.doesNotMatch(text(menu), /Process all pending/);
    type(menu, "cancel" + enter);
    await cancelling;
    assert.equal(run.signal?.aborted, true);
    run.report?.({phase: "stale report"});
    assert.match(h.row(), /Cancelling/);
    assert.deepEqual(h.notifications, []);
    finish("Cancelled · 1 completed session kept");
    await setImmediate();
    assert.equal(h.row(), "");
    assert.deepEqual(h.notifications, [{message: "Cancelled · 1 completed session kept", severity: "info"}]);
});

test("only saving a changed setting cancels an active dream", async t => {
    const h = await harness(t);
    h.dream.mock.mockImplementation(async (_ctx, run) => new Promise(resolve => {
        run.signal?.addEventListener("abort", () => resolve("Cancelled"), {once: true});
    }));
    await h.invoke("dream");
    const [, run] = h.dream.mock.calls[0].arguments;
    const config = h.invoke("config");
    (await h.picker()).handleInput(esc);
    await config;
    const readers = h.invoke("config readers");
    type(await h.picker(), "1" + esc);
    await readers;
    await h.invoke("config readers 4");
    await h.invoke("config readers 9");
    assert.equal(h.save.mock.callCount(), 0);
    assert.equal(run.signal?.aborted, false);
    await h.invoke("config readers 1");
    assert.equal(h.save.mock.callCount(), 1);
    assert.equal(run.signal?.aborted, true);
    await setImmediate();
    assert.equal(h.row(), "");
});

test("shutdown aborts and drains the run before teardown without notifying the next session", async t => {
    const h = await harness(t);
    let finish!: (summary: string) => void;
    h.dream.mock.mockImplementation(async () => new Promise(resolve => { finish = resolve; }));
    await h.invoke("dream");
    const [, run] = h.dream.mock.calls[0].arguments;
    let closed = false;
    const closing = h.memory.stopSession().then(() => { closed = true; });
    await setImmediate();
    assert.equal(run.signal?.aborted, true);
    assert.equal(closed, false);
    finish("Cancelled");
    await closing;
    await h.memory.stopSession();
    assert.deepEqual(h.widgets, ["pi.lot-dreaming", undefined]);
    assert.deepEqual(h.notifications, []);
    await h.invoke("dream");
    assert.equal(h.dream.mock.callCount(), 2);
    finish("Finished");
    await setImmediate();
    assert.equal(h.notifications.length, 1);
});

test("invalid arguments, non-terminal runs and unavailable pins fail without automatic fallback", async (t) => {
    const h = await harness(t);
    for (const arg of ["run", "dream yes", "model local/one", "level high", "budget 7", "readers 1", "config dream",
        "config model local", "config level max", "config budget 1", "config budget 33", "config budget 2.5",
        "config readers 0", "config readers 9", "config readers 1.5", "config readers 2 extra"]) {
        await h.invoke(arg);
        assert.equal(h.notifications.pop()?.severity, "error", arg);
    }
    assert.equal(h.save.mock.callCount(), 0);
    h.ctx.mode = "rpc";
    await h.invoke("dream");
    assert.match(h.notifications.at(-1)!.message, /interactive terminal/);
    h.ctx.mode = "tui";
    await h.invoke("config model local/one");
    h.models.length = 0;
    await h.invoke("dream");
    await setImmediate();
    assert.match(h.notifications.at(-1)!.message, /available model/);
    assert.equal(h.resolve.mock.callCount(), 0);
    assert.equal(h.dream.mock.callCount(), 0);
});

test("fatal errors close progress and are displayed without terminal controls", async (t) => {
    const h = await harness(t);
    h.dream.mock.mockImplementation(async () => { throw new Error("Failed\x1b[2J\u202e"); });
    await h.invoke("dream");
    await setImmediate();
    assert.equal(h.row(), "");
    assert.equal(h.notifications.at(-1)?.severity, "error");
    assert.match(h.notifications.at(-1)!.message, /Failed/);
    assert.doesNotMatch(h.notifications.at(-1)!.message, /[\x1b\u202e]/);
});
