import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {SessionManager, type ExtensionAPI, type ExtensionContext, type ToolDefinition} from "@earendil-works/pi-coding-agent";
import {DreamEditor} from "../src/memory/DreamEditor.js";
import {MemoryExtension} from "../src/memory/MemoryExtension.js";
import {MemoryRuntime, type MemorySettings} from "../src/memory/MemoryRuntime.js";

const settings: MemorySettings = {enabled: true, model: "fake/dream", thinking: "low", maxTurns: 6};
const proposal = {edits: [
    {kind: "put", title: "Project / Shutdown", content: "Finish uploads later.", evidence: [0]},
    {kind: "landing", content: "See [[Project / Shutdown]]"},
]};

function fixture(t: TestContext) {
    const root = mkdtempSync(path.join(os.tmpdir(), "pilot-dream-"));
    const old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, "pi");
    t.after(() => {
        if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = old;
        rmSync(root, {force: true, recursive: true});
    });
    const directory = path.join(root, "memory");
    const session = SessionManager.create(root, path.join(root, "custom"));
    const entryId = session.appendMessage({role: "user", content: "Do not wait for uploads on shutdown.", timestamp: 1});
    const ctx = {sessionManager: session, modelRegistry: {getAvailable: () => [{provider: "fake", id: "dream"}]}} as unknown as ExtensionContext;
    const runtime = (editor: DreamEditor) => new MemoryRuntime(directory, undefined, undefined, editor);
    return {directory, ctx, session, entryId, runtime};
}

test("lookups are opt-in, shared across processes and revoked for retained child tools", async t => {
    const {directory} = fixture(t);
    const names: string[] = ["read"];
    const api = {
        registerTool(tool: ToolDefinition<any, any>) { names.push(tool.name); },
        registerCommand() {}, getActiveTools: () => names,
        setActiveTools(tools: string[]) { names.splice(0, names.length, ...tools); },
    } as unknown as ExtensionAPI;
    const extension = new MemoryExtension(api, directory);
    extension.register();
    assert.deepEqual(names, ["read"]);
    assert.deepEqual(extension.childTools(), []);
    const remote = new MemoryRuntime(directory);
    remote.save(settings);
    extension.refresh();
    const [retained] = extension.childTools();
    assert.equal(retained.name, "memory");
    assert.deepEqual(names, ["read", "memory"]);
    assert.deepEqual(remote.history(), []);
    remote.save({...settings, enabled: false});
    await assert.rejects(retained.execute("request", {purpose: "test"}, undefined, undefined,
        {sessionManager: SessionManager.inMemory(directory)} as unknown as Parameters<typeof retained.execute>[4]), /disabled/);
    extension.refresh();
    assert.deepEqual(names, ["read"]);
    remote.save(settings);
    extension.refresh();
    assert.deepEqual(names, ["read", "memory"]);
});

test("manual dreaming stages a fresh review, publishes evidence once and tracks usage", async t => {
    const {entryId, ctx, runtime} = fixture(t);
    const budgets: number[] = [];
    const editor = new DreamEditor(async options => {
        budgets.push(options.maxTurns);
        assert.equal(options.model.id, "dream");
        assert.deepEqual(options.tools.map(tool => tool.name), ["memory_overview", "memory_search", "memory_fetch"]);
        options.onUsage?.({kind: "memory", model: "dream", provider: "fake", usage: {
            input: 5, output: 1, totalTokens: 6, cacheRead: 0, cacheWrite: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
        }});
        const evidence = JSON.parse(options.prompt).evidence;
        if (budgets.length === 3) {
            assert.equal(evidence.length, 0, "previously consumed entries never become fresh evidence");
            return options.submit.accept({edits: []});
        }
        assert.equal(evidence[0].entry, entryId);
        assert.match(evidence[0].text, /Do not wait/);
        if (budgets.length === 1) return options.submit.accept(proposal);
        assert.match(options.prompt, /Finish uploads later/);
        return options.submit.accept({accept: true});
    });
    const local = runtime(editor);
    await assert.rejects(local.dream(ctx, settings), /Enable memory/);
    local.save(settings);
    await assert.rejects(local.dream(ctx, {...settings, maxTurns: 8}), /settings changed/);
    assert.deepEqual(budgets, []);
    assert.match(await local.dream(ctx, settings), /1 entries.*2 edits.*0 pending.*12 tokens/);
    assert.deepEqual(budgets, [4, 2]);
    const store = local.open();
    try {
        const snapshot = store.snapshot();
        assert.equal(snapshot.landing, "See [[Project / Shutdown]]");
        const [source] = snapshot.pages[0].sources;
        assert.equal(source.entryId, entryId);
        assert.ok(store.processed(source));
    } finally { store.close(); }
    assert.match(await local.dream(ctx, settings), /0 entries.*0 edits/);
    assert.equal(local.history().length, 2);
});

test("review rejection and invalid source references do not advance checkpoints", async t => {
    const {ctx, runtime} = fixture(t);
    let attempt = 0;
    const local = runtime(new DreamEditor(async options => {
        assert.equal(JSON.parse(options.prompt).evidence.length, 1);
        if (++attempt === 1) return options.submit.accept(proposal);
        if (attempt === 2) return options.submit.accept({accept: false});
        if (attempt === 3) return options.submit.accept({edits: [{...proposal.edits[0], evidence: [999]}]});
        if (attempt === 4) return options.submit.accept({edits: [{kind: "delete", original: "unread"}]});
        return options.submit.accept({edits: []});
    }));
    local.save(settings);
    await assert.rejects(local.dream(ctx, settings), /rejected/);
    await assert.rejects(local.dream(ctx, settings), /evidence index/);
    await assert.rejects(local.dream(ctx, settings), /unread/);
    assert.match(local.status(), /revision 0/);
    assert.match(await local.dream(ctx, settings), /1 entries.*0 edits/);
    assert.match(local.status(), /revision 1/);
});

test("another writer cannot dream concurrently, and cancellation releases the lock without publishing", async t => {
    const {ctx, runtime} = fixture(t);
    let notify!: () => void;
    const ready = new Promise<void>((resolve) => { notify = resolve; });
    const first = runtime(new DreamEditor(async options => {
        notify();
        await new Promise<void>(resolve => options.signal.addEventListener("abort", () => resolve(), {once: true}));
        return options.submit.accept({edits: []});
    }));
    const second = runtime(new DreamEditor(async options => options.submit.accept({edits: []})));
    first.save(settings);
    const running = first.dream(ctx, settings);
    await Promise.race([ready, running]);
    try {
        await assert.rejects(second.dream(ctx, settings), /already running/);
    } finally { first.cancel(); }
    await assert.rejects(running, {name: "AbortError"});
    assert.match(await second.dream(ctx, settings), /1 entries/);
});
