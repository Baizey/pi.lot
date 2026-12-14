import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test, {type TestContext} from "node:test";
import type {ExtensionAPI, ExtensionCommandContext} from "@earendil-works/pi-coding-agent";
import {MemoryCommand} from "../src/memory/MemoryCommand.js";
import {MemoryRuntime} from "../src/memory/MemoryRuntime.js";
import {mockIsolatedDatabaseOpens} from "./fixtures/IsolatedTestDatabase.js";

type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

function harness(t: TestContext) {
    mockIsolatedDatabaseOpens(t);
    const directory = mkdtempSync(join(tmpdir(), "pilot-memory-command-"));
    t.after(() => rmSync(directory, {force: true, recursive: true}));
    const runtime = new MemoryRuntime(directory);
    const dream = t.mock.method(runtime, "dream", async () => "4 entries · 2 edits · 37 tokens");
    const commands = new Map<string, Command>();
    const pi = {registerCommand(name: string, command: Command) { commands.set(name, command); }} as ExtensionAPI;
    const registration = new MemoryCommand(pi, runtime);
    registration.register();
    const messages: {message: string; type: string}[] = [];
    const prompts: {title: string; options: string[]}[] = [];
    const answers: (string | undefined)[] = [];
    const models: {provider: string; id: string}[] = [];
    const getAvailable = t.mock.fn(() => models);
    const ctx = {
        hasUI: true,
        mode: "tui",
        modelRegistry: {getAvailable},
        ui: {
            notify(message: string, type: string) { messages.push({message, type}); },
            async select(title: string, options: string[]) {
                prompts.push({title, options});
                return answers.shift();
            },
            async input() { return answers.shift(); },
            async editor() { return answers.shift(); },
        },
    } as unknown as ExtensionCommandContext;
    const invoke = async (name: string, args: string, ...replies: (string | undefined)[]) => {
        const command = commands.get(name);
        assert.ok(command);
        answers.push(...replies);
        await command.handler(args, ctx);
        assert.deepEqual(answers, [], `unused replies for /${name} ${args}`);
    };
    const snapshot = () => {
        const store = runtime.open();
        try { return store.snapshot(); } finally { store.close(); }
    };
    return {registration, commands, ctx, invoke, messages, prompts, models, getAvailable, runtime, dream, snapshot};
}

test("memory and dreaming have separate menus, commands and read-only reports", async (t) => {
    const h = harness(t);
    assert.throws(() => h.registration.register(), /already registered/);
    assert.deepEqual([...h.commands.keys()], ["memory", "dreaming"]);
    t.mock.method(h.runtime, "status", () => "3 entries pending");
    t.mock.method(h.runtime, "history", () => ["latest", "earlier"]);
    await h.invoke("memory", "", "status");
    await h.invoke("dreaming", "status");
    await h.invoke("dreaming", "", "history");
    assert.deepEqual(h.messages.map(({message}) => message), ["3 entries pending", "3 entries pending", "latest\nearlier"]);
    assert.ok(h.prompts[0].options.includes("browse"));
    assert.ok(!h.prompts[0].options.includes("run"));
    assert.ok(h.prompts[1].options.includes("run"));
    for (const [command, args] of [["memory", "dream"], ["dreaming", "automatic"], ["dreaming", "run yes"]]) {
        await h.invoke(command, args);
        assert.equal(h.messages.at(-1)?.type, "error");
    }
    assert.equal(h.dream.mock.callCount(), 0);
});

test("offline wiki management works with lookup disabled and preserves links and page identity", async (t) => {
    const h = harness(t);
    await h.invoke("memory", "", "new", "Project notes", "Original body", "Cancel");
    assert.equal(h.snapshot().pages.length, 0);
    assert.deepEqual(h.prompts.at(-1)?.options, ["Cancel", "Save"]);
    await h.invoke("memory", "new Project notes", "Original body", "Save");
    const original = h.snapshot().pages[0];
    await h.invoke("memory", "search ORIGINAL", "1. Project notes", "view");
    assert.deepEqual(h.prompts.at(-2)?.options, ["1. Project notes"]);
    assert.match(h.messages.at(-1)!.message, /Original body/);
    await h.invoke("memory", "edit Project notes", undefined);
    assert.deepEqual(h.snapshot().pages[0], original);
    await h.invoke("memory", "browse", "1. Project notes", "edit", "Edited\nbody", "Save");
    await h.invoke("memory", "landing", "[[Project notes]]", "Save");
    await h.invoke("memory", "rename Project notes", "Decisions", "Save");
    const edited = h.snapshot();
    assert.equal(edited.pages[0].id, original.id);
    assert.equal(edited.pages[0].content, "Edited\nbody");
    assert.equal(edited.landing, "[[Decisions]]");
    await h.invoke("memory", "delete Decisions", "Delete");
    assert.equal(h.messages.at(-1)?.type, "error");
    assert.deepEqual(h.snapshot(), edited);
    await h.invoke("memory", "landing", "", "Save");
    await h.invoke("memory", "delete Decisions", "Cancel");
    assert.match(h.prompts.at(-1)!.title, /does not erase the source sessions/);
    assert.equal(h.snapshot().pages.length, 1);
    await h.invoke("memory", "delete Decisions", "Delete");
    assert.deepEqual(h.snapshot().pages, []);
    assert.equal(h.getAvailable.mock.callCount(), 0);
    assert.equal(h.runtime.enabled(), false);
    assert.equal(h.dream.mock.callCount(), 0);
});

test("viewing untrusted page text cannot send terminal controls or rewrite the stored page", async (t) => {
    const h = harness(t);
    const content = "Hello\x1b[2J\r\nworld\u202e";
    await h.invoke("memory", "new Notes", content, "Save");
    await h.invoke("memory", "view Notes");
    assert.match(h.messages.at(-1)!.message, /Hello.*\nworld/);
    assert.doesNotMatch(h.messages.at(-1)!.message, /[\x1b\r\u202e]/);
    assert.equal(h.snapshot().pages[0].content, content);
});

test("edits publish against the viewed revision and never overwrite an intervening update", async (t) => {
    const h = harness(t);
    await h.invoke("memory", "new Notes", "first", "Save");
    t.mock.method(h.ctx.ui, "editor", async () => {
        const store = h.runtime.open();
        try {
            const {revision, pages} = store.snapshot();
            store.publish(revision, [{kind: "put", id: pages[0].id, title: "Notes", content: "other writer"}]);
        } finally {
            store.close();
        }
        return "my draft";
    });
    await h.invoke("memory", "edit Notes", "Save");
    assert.equal(h.messages.at(-1)?.type, "error");
    assert.equal(h.snapshot().pages[0].content, "other writer");
});

test("dream controls use registered models and confirmed bounded settings without enabling lookup", async (t) => {
    const h = harness(t);
    const initial = h.runtime.settings();
    assert.equal(initial.maxTurns, 8);
    h.models.push({provider: "provider", id: "org/model"});
    await h.invoke("dreaming", "", "model", "provider/org/model", "Cancel");
    assert.deepEqual(h.prompts.at(-2)?.options, ["provider/org/model"]);
    assert.deepEqual(h.runtime.settings(), initial);
    for (const args of ["model org/model", "level unknown", "budget 1", "budget 33", "budget 2.5", "budget 2x"]) {
        await h.invoke("dreaming", args);
        assert.equal(h.messages.at(-1)?.type, "error");
        assert.deepEqual(h.runtime.settings(), initial);
    }
    await h.invoke("dreaming", "model provider/org/model", "Save");
    await h.invoke("dreaming", "level high", "Save");
    await h.invoke("dreaming", "budget", "2", "Save");
    assert.equal(h.runtime.settings().maxTurns, 2);
    await h.invoke("dreaming", "budget 32", "Save");
    assert.deepEqual(h.runtime.settings(), {enabled: false, model: "provider/org/model", thinking: "high", maxTurns: 32});
    await h.invoke("memory", "on", "Cancel");
    assert.equal(h.runtime.enabled(), false);
    await h.invoke("memory", "on", "Save");
    assert.equal(h.runtime.enabled(), true);
    await h.invoke("memory", "off", "Save");
    assert.equal(h.runtime.enabled(), false);
    assert.equal(h.dream.mock.callCount(), 0);
});

test("confirmation binds the displayed model and settings saves cannot undo another writer's change", async (t) => {
    const h = harness(t);
    const confirmed = {...h.runtime.settings(), enabled: true, model: "local/one"};
    const changed = {...confirmed, model: "remote/two"};
    t.mock.method(h.ctx.ui, "select", async (_title: string, options: string[]) => {
        h.runtime.save(changed);
        return options[1];
    });
    h.runtime.save(confirmed);
    await h.invoke("dreaming", "run");
    assert.deepEqual(h.dream.mock.calls[0].arguments, [h.ctx, confirmed]);
    h.runtime.save(confirmed);
    await h.invoke("dreaming", "budget 16");
    assert.equal(h.messages.at(-1)?.type, "error");
    assert.deepEqual(h.runtime.settings(), changed);
});

test("manual dreaming requires enabled memory, a model and fresh explicit consent for each run", async (t) => {
    const h = harness(t);
    const settings = {...h.runtime.settings(), enabled: true, model: "provider/test"};
    h.runtime.save({...settings, enabled: false});
    await h.invoke("dreaming", "run");
    h.runtime.save({...settings, model: ""});
    await h.invoke("dreaming", "run");
    h.runtime.save(settings);
    h.ctx.hasUI = false;
    h.ctx.mode = "print";
    await h.invoke("dreaming", "run");
    h.ctx.hasUI = true;
    h.ctx.mode = "rpc";
    await h.invoke("dreaming", "run");
    assert.equal(h.prompts.length, 0);
    h.ctx.mode = "tui";
    await h.invoke("dreaming", "run", "Cancel");
    const permission = h.prompts.at(-1)!;
    assert.deepEqual(permission.options, ["Cancel", "Process history once"]);
    for (const disclosure of [/provider\/test/, /main sessions/, /all projects/, /regardless of age/, /charges/i, /8/]) {
        assert.match(permission.title, disclosure);
    }
    assert.equal(h.dream.mock.callCount(), 0);
    await h.invoke("dreaming", "", "run", "Process history once");
    assert.deepEqual(h.dream.mock.calls[0].arguments, [h.ctx, settings]);
    assert.equal(h.messages.at(-1)?.message, "4 entries · 2 edits · 37 tokens");
    await h.invoke("dreaming", "run", undefined);
    assert.equal(h.dream.mock.callCount(), 1);
});
