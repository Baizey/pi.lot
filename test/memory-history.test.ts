import assert from "node:assert/strict";
import {appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {SessionManager} from "@earendil-works/pi-coding-agent";
import {collectHistory} from "../src/memory/MemoryHistory.js";
import {MemoryStore} from "../src/memory/MemoryStore.js";
import {CHILD_SESSION_DIRECTORY} from "../src/sessions/ChildSessionStorage.js";
import {recordChildSessionIdentity, SessionKind} from "../src/sessions/SessionIdentity.js";

function fixture(t: TestContext) {
    const root = mkdtempSync(path.join(os.tmpdir(), "pilot-memory-history-"));
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
    const custom = path.join(root, "custom");
    mkdirSync(custom);
    const store = new MemoryStore(path.join(root, "wiki"));
    t.after(() => {
        store.close();
        if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previous;
        rmSync(root, {recursive: true, force: true});
    });
    const collect = (maxChars = 32_000, dirs = [custom], signal = new AbortController().signal) =>
        collectHistory(store, dirs, signal, maxChars);
    const session = (id: string, dir = custom) => SessionManager.create(root, dir, {id});
    return {root, custom, store, collect, session};
}

function user(manager: SessionManager, content: string) {
    return manager.appendMessage({role: "user", timestamp: 1, content});
}

test("discovers saved main sessions in every Pi project and known custom directories, not arbitrary descendants", async t => {
    const {root, custom, collect, session} = fixture(t);
    const first = SessionManager.create(root, undefined, {id: "first"});
    user(first, "one");
    user(SessionManager.create(path.join(root, "elsewhere"), undefined, {id: "second"}), "two");
    user(session("third"), "three");
    user(SessionManager.inMemory(root, {id: "ephemeral"}), "hidden");
    const children = path.join(custom, CHILD_SESSION_DIRECTORY);
    user(session("reserved", children), "hidden");
    const unrelated = session("outside", path.join(custom, "nested"));
    user(unrelated, "hidden");
    const result = await collect(10_000, [custom, first.getSessionDir(), path.join(custom, "."), children, path.join(root, "missing")]);
    assert.deepEqual(result.entries.map(e => e.source.sessionId).sort(), ["first", "second", "third"]);
    assert.equal(result.pending, 3);
});

test("ignores symlinked transcripts and deduplicates explicitly known aliases of a session directory", async t => {
    const {root, custom, collect, session} = fixture(t);
    user(session("main"), "only once");
    const other = session("outside", path.join(root, "elsewhere"));
    user(other, "hidden");
    const alias = path.join(root, "alias");
    try {
        symlinkSync(other.getSessionFile()!, path.join(custom, "link.jsonl"));
        symlinkSync(custom, alias, "dir");
    } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || !["EPERM", "ENOTSUP", "ENOSYS"].includes(String(error.code))) throw error;
        t.skip(`Symlink creation unavailable in this environment (${error.code})`);
        return;
    }
    const result = await collect(10_000, [custom, alias]);
    assert.deepEqual(result.entries.map(e => e.source.sessionId), ["main"]);
    assert.equal(result.pending, 1);
});

test("checks the whole file for child and conflict evidence, without mistaking a fork for its parent", async t => {
    const {root, custom, collect, session} = fixture(t);
    for (const id of ["subagent-legacy", "policy-approver-legacy"]) user(session(id), "hidden");
    const unbound = session("old-id");
    user(unbound, "hidden");
    unbound.appendCustomEntry("pilot.subagent", {parentAgentIdentifier: "parent"});
    const named = session("old-name");
    named.appendSessionInfo("Subagent: worker");
    user(named, "hidden");
    for (const kind of [SessionKind.PolicyApprover, SessionKind.Subagent] as const) {
        const child = session(kind);
        user(child, "hidden");
        recordChildSessionIdentity(child, {parentAgentIdentifier: "parent", kind});
    }
    const conflict = session("conflict");
    user(conflict, "not eligible");
    conflict.appendCustomEntry("pilot.archive", {version: 1, sessionId: "conflict", rootSessionId: "conflict", kind: "main"});
    recordChildSessionIdentity(conflict, {parentAgentIdentifier: "parent"});
    const fork = SessionManager.create(root, custom, {id: "fork", parentSession: conflict.getSessionFile()});
    fork.appendCustomEntry("pilot.subagent", {version: 1, sessionId: "original", parentAgentIdentifier: "parent", kind: "subagent"});
    user(fork, "a native fork");
    const result = await collect();
    assert.equal(result.skipped, 1);
    assert.equal(result.pending, 1);
    assert.equal(result.entries[0]!.source.sessionId, "fork");
});

test("exposes dialogue text and branch ancestry, not reasoning, tools, images, system prompts or summaries", async t => {
    const {custom, collect} = fixture(t);
    const message = (id: string, parentId: string | null, role: string, content: unknown) =>
        ({type: "message", id, parentId, message: {role, content}});
    const rows = [
        {type: "session", id: "tree", version: 3, cwd: "/project"},
        message("s", null, "system", "hidden system"),
        message("u", "s", "user", [{type: "text", text: "choose"}, {type: "image", data: "hidden image"}]),
        message("a", "u", "assistant", [{type: "thinking", thinking: "hidden thought"},
            {type: "text", text: "option A", textSignature: "hidden signature"}, {type: "toolCall", arguments: {a: "hidden call"}}]),
        message("t", "u", "toolResult", [{type: "text", text: "hidden result"}]),
        {type: "branch_summary", id: "b", parentId: "t", fromId: "a", summary: "hidden summary"},
        message("v", "b", "user", "option B"),
    ];
    writeFileSync(path.join(custom, "tree.jsonl"), rows.map(row => JSON.stringify(row)).join("\n"));
    const {entries, pending} = await collect();
    assert.equal(pending, 3);
    assert.deepEqual(entries.map(e => e.source.entryId), ["u", "a", "v"]);
    assert.doesNotMatch(JSON.stringify(entries), /hidden/);
    assert.match(entries[1]!.text, /alternate.*assistant.*parent=u.*\/project\noption A/);
    assert.match(entries[2]!.text, /active.*user.*parent=u.*\/project\noption B/);
});

test("read-only legacy scans retry until publication, notice edits and appends, and recover incomplete tails", async t => {
    const {custom, store, collect} = fixture(t);
    const file = path.join(custom, "old.jsonl");
    const row = (content: string) => JSON.stringify({type: "message", message: {role: "user", content}}) + "\n";
    const initial = '{"type":"session","id":"legacy","version":1}\n' + row("old") + row("keep");
    writeFileSync(file, initial);
    const first = await collect();
    assert.equal(first.pending, 2);
    assert.deepEqual(await collect(), first);
    assert.equal(readFileSync(file, "utf8"), initial);
    store.publish(store.snapshot().revision, [], first.entries.map(e => e.source));
    assert.equal((await collect()).pending, 0);
    writeFileSync(file, initial.replace("old", "new"));
    const changed = await collect();
    assert.equal(changed.pending, 1);
    assert.equal(changed.entries[0]!.source.entryId, first.entries[0]!.source.entryId);
    assert.notEqual(changed.entries[0]!.source.fingerprint, first.entries[0]!.source.fingerprint);
    appendFileSync(file, row("resume").slice(0, -2));
    assert.deepEqual(await collect(), {entries: [], skipped: 1, pending: 0});
    appendFileSync(file, "}\n");
    assert.equal((await collect()).pending, 2);
});

test("bounded slices checkpoint exactly the text supplied, including a large message's final suffix", async t => {
    const {store, collect, session} = fixture(t);
    const content = "🧭".repeat(350) + "final detail";
    const id = user(session("long"), content);
    let reconstructed = "";
    const fingerprints = new Set<string>();
    const total = (await collect(200)).pending;
    assert.ok(total > 1 && total < 20);
    for (let count = total; count > 0; count--) {
        const batch = await collect(200);
        assert.equal(batch.pending, count);
        assert.equal(batch.entries.length, 1);
        const {source, text} = batch.entries[0]!;
        assert.equal(source.entryId, id);
        assert.ok(text.length <= 200);
        assert.doesNotMatch(text, /\p{Cs}/u);
        assert.ok(!fingerprints.has(source.fingerprint));
        fingerprints.add(source.fingerprint);
        reconstructed += text.slice(text.indexOf("\n") + 1);
        store.publish(store.snapshot().revision, [], [source]);
    }
    assert.equal(reconstructed, content);
    assert.equal((await collect(200)).pending, 0);
});

test("a single native line spanning multiple input buffers remains bounded and complete across batches", async t => {
    const {store, collect, session} = fixture(t);
    const content = "a🧭".repeat(25_000) + "after the boundary";
    user(session("large"), content);
    let reconstructed = "";
    for (let n = 0; n < 6; n++) {
        const {entries, pending} = await collect();
        if (!pending) break;
        assert.ok(entries.length > 0);
        assert.ok(entries.reduce((sum, entry) => sum + entry.text.length, 0) <= 32_000);
        for (const {text} of entries) reconstructed += text.slice(text.indexOf("\n") + 1);
        store.publish(store.snapshot().revision, [], entries.map(e => e.source));
    }
    assert.equal(reconstructed, content);
    assert.equal((await collect()).pending, 0);
});

test("aborting before or during a scan propagates the reason and leaves evidence retryable", async t => {
    const {session, collect, store, custom} = fixture(t);
    const saved = session("cancel");
    user(saved, "one");
    user(saved, "two");
    const reason = new Error("stop history");
    await assert.rejects(collect(500, [custom], AbortSignal.abort(reason)), reason);
    const controller = new AbortController();
    const mock = t.mock.method(store, "processed", () => { controller.abort(reason); return false; });
    await assert.rejects(collect(500, [custom], controller.signal), reason);
    mock.mock.restore();
    const retry = await collect(500);
    assert.equal(retry.pending, 2);
    store.publish(store.snapshot().revision, [], retry.entries.map(e => e.source));
    const resumed = SessionManager.open(saved.getSessionFile()!);
    const next = user(resumed, "three");
    assert.deepEqual((await collect(500)).entries.map(e => e.source.entryId), [next]);
});
