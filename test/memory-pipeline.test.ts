import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {setImmediate} from "node:timers/promises";
import {SessionManager, type ExtensionContext} from "@earendil-works/pi-coding-agent";
import {DreamEditor, DreamRejected} from "../src/memory/DreamEditor.js";
import {MemoryAgentTimeout} from "../src/memory/MemoryAgent.js";
import type {Evidence} from "../src/memory/MemoryHistory.js";
import {MemoryRuntime} from "../src/memory/MemoryRuntime.js";
import type {Change} from "../src/memory/MemoryStore.js";

function gate() {
    let open!: () => void;
    const ready = new Promise<void>(resolve => { open = resolve; });
    return {open, ready};
}

function fixture(t: TestContext, readers: number) {
    const root = mkdtempSync(path.join(os.tmpdir(), "pilot-pipeline-"));
    const old = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(root, "pi");
    t.after(() => {
        if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = old;
        rmSync(root, {force: true, recursive: true});
    });
    // Session IDs break ties when several headers share the same timestamp.
    const sessions = [1, 2, 3, 4].map(n => {
        const session = SessionManager.create(root, path.join(root, "custom"), {id: `session-${n}`});
        session.appendMessage({role: "user", timestamp: Date.now(), content: `Decision ${n}`});
        return session;
    });
    const number = ([entry]: Evidence[]) => sessions.findIndex(s => s.getSessionId() === entry.source.sessionId) + 1;
    const sessionManager: ExtensionContext["sessionManager"] = sessions[0];
    const ctx = {sessionManager} as ExtensionContext;
    const editor = new DreamEditor();
    const runtime = new MemoryRuntime(path.join(root, "memory"), undefined, editor);
    const settings = {...runtime.settings(), readers};
    runtime.save(settings);
    const dream = (signal?: AbortSignal) => runtime.dream(ctx, {settings, model: "fake/dream", signal});
    return {dream, editor, number, sessions, runtime};
}

test("bounded readers finish out of order while one chronological writer sees each prior commit", async t => {
    const {dream, editor, number} = fixture(t, 2);
    const firstStarted = gate();
    const secondDone = gate();
    const reads: number[] = [];
    const writes: number[] = [];
    t.mock.method(editor, "extract", async (...[, , entries]: Parameters<DreamEditor["extract"]>) => {
        const n = number(entries);
        assert.ok(n <= writes.length + 2, "prefetch exceeded the reader window");
        if (n === 1) {
            firstStarted.open();
            await secondDone.ready;
        }
        if (n === 2) await firstStarted.ready;
        reads.push(n);
        if (n === 2) secondDone.open();
        return {entries, observations: []};
    });
    t.mock.method(editor, "propose", async (...[, , snapshot, reading]: Parameters<DreamEditor["propose"]>): Promise<Change[]> => {
        const n = number(reading.entries);
        const page = snapshot.pages[0];
        assert.equal(page?.content, n === 1 ? undefined : `Decision ${n - 1}`);
        writes.push(n);
        return [{kind: "put", id: page?.id, title: "Decision", content: `Decision ${n}`}];
    });
    await dream();
    assert.deepEqual(reads.slice(0, 2), [2, 1]);
    assert.deepEqual(writes, [1, 2, 3, 4]);
});

test("queued corrections and reader rejections defer only their own sessions and retry with fresh evidence", async t => {
    const {dream, editor, number, sessions} = fixture(t, 3);
    const secondRead = gate();
    const writes: number[] = [];
    let retry = false;
    t.mock.method(editor, "extract", async (...[, , entries]: Parameters<DreamEditor["extract"]>) => {
        const n = number(entries);
        if (n === 2) secondRead.open();
        if (!retry && n === 3) throw new DreamRejected("No supporting evidence");
        return {entries, observations: []};
    });
    t.mock.method(editor, "propose", async (...[, , , reading]: Parameters<DreamEditor["propose"]>) => {
        const n = number(reading.entries);
        writes.push(n);
        if (n === 1) {
            await secondRead.ready;
            sessions[1].appendMessage({role: "user", timestamp: Date.now(), content: "Correction"});
        }
        if (n === 2) {
            assert.equal(retry, true);
            assert.match(reading.entries.at(-1)!.text, /Correction/);
        }
        return [];
    });
    assert.match(await dream(), /2 sessions processed.*1 skipped.*1 rejected/);
    assert.deepEqual(writes, [1, 4]);
    retry = true;
    writes.length = 0;
    assert.match(await dream(), /2 sessions processed/);
    assert.deepEqual(writes, [2, 3]);
});

test("a later reader timeout cannot cancel the writer or sibling sessions; it retries on the next run", async t => {
    const {dream, editor, number, runtime} = fixture(t, 3);
    const writing = gate();
    const stalled = gate();
    const writes: number[] = [];
    let retry = false;
    t.mock.method(editor, "extract", async (...[, , entries, , usage]: Parameters<DreamEditor["extract"]>) => {
        usage({kind: "memory", model: "reader", provider: "offline", usage: {
            input: 10, output: 1, totalTokens: 11, cacheRead: 0, cacheWrite: 0,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0},
        }});
        if (!retry && number(entries) === 2) {
            await writing.ready;
            stalled.open();
            throw new MemoryAgentTimeout("read");
        }
        return {entries, observations: []};
    });
    t.mock.method(editor, "propose", async (...[, , , reading, , signal]: Parameters<DreamEditor["propose"]>) => {
        if (number(reading.entries) === 1) {
            writing.open();
            await stalled.ready;
            await setImmediate();
            assert.equal(signal.aborted, false);
        }
        writes.push(number(reading.entries));
        return [];
    });
    assert.match(await dream(), /3 sessions processed.*1 failed \(1 read timeout\).*44 tokens \(11 on uncommitted sessions\)/);
    assert.deepEqual(writes, [1, 3, 4]);
    assert.match(runtime.history()[0], /1 failed \(1 read timeout\)/);
    retry = true;
    writes.length = 0;
    await dream();
    assert.deepEqual(writes, [2]);
});

test("isolated writer deadlines and validation failures have private, phase-specific reasons", async t => {
    const {dream, editor, number, runtime} = fixture(t, 2);
    t.mock.method(editor, "extract", async (...[, , entries]: Parameters<DreamEditor["extract"]>) => ({entries, observations: []}));
    t.mock.method(editor, "propose", async (...[, , , reading]: Parameters<DreamEditor["propose"]>) => {
        const n = number(reading.entries);
        if (n === 1) throw new MemoryAgentTimeout("edit");
        if (n === 2) throw new DreamRejected("private-model-text", "review unsupported");
        if (n === 3) throw new MemoryAgentTimeout("review");
        return [];
    });
    const result = await dream();
    assert.match(result, /1 session processed.*1 rejected \(1 review unsupported\).*2 failed \(1 edit timeout, 1 review timeout\)/);
    assert.doesNotMatch(JSON.stringify([result, runtime.history()]), /private-model-text|session-\d/);
});

test("a sustained stall stops further spending rather than timing out the whole inventory", async t => {
    const {dream, editor} = fixture(t, 1);
    const read = t.mock.method(editor, "extract", async () => { throw new MemoryAgentTimeout("read"); });
    await assert.rejects(dream(), /Three sessions timed out.*\nStopped.*3 failed \(3 read timeout\).*1 unfinished/);
    assert.equal(read.mock.callCount(), 3);
});

test("one reader alternates extraction and writing without lookahead", async t => {
    const {dream, editor, number} = fixture(t, 1);
    const events: string[] = [];
    t.mock.method(editor, "extract", async (...[, , entries]: Parameters<DreamEditor["extract"]>) => {
        events.push(`read ${number(entries)}`);
        return {entries, observations: []};
    });
    t.mock.method(editor, "propose", async (...[, , , reading]: Parameters<DreamEditor["propose"]>) => {
        events.push(`write ${number(reading.entries)}`);
        return [];
    });
    await dream();
    assert.deepEqual(events, [1, 2, 3, 4].flatMap(n => [`read ${n}`, `write ${n}`]));
});

for (const stop of ["cancellation", "fatal reader failure"]) {
    test(`${stop} aborts and drains the writer and sibling reader; only uncommitted sessions retry`, async t => {
        const {dream, editor, number} = fixture(t, 3);
        const controller = new AbortController();
        const writer = gate();
        const sibling = gate();
        const drained: number[] = [];
        const writes: number[] = [];
        let retry = false;
        async function waitForAbort(signal: AbortSignal, started: ReturnType<typeof gate>, n: number) {
            const aborted = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), {once: true}));
            started.open();
            await aborted;
            if (n === 4) await setImmediate(); // Reader cleanup outlives the aborted writer.
            drained.push(n);
            signal.throwIfAborted();
        }
        t.mock.method(editor, "extract", async (...[, , entries, signal]: Parameters<DreamEditor["extract"]>) => {
            const n = number(entries);
            if (!retry && n === 4) await waitForAbort(signal, sibling, n);
            if (!retry && n === 3) {
                await Promise.all([writer.ready, sibling.ready]);
                if (stop === "fatal reader failure") throw new Error("Reader offline");
                controller.abort();
            }
            return {entries, observations: []};
        });
        t.mock.method(editor, "propose", async (...[, , , reading, , signal]: Parameters<DreamEditor["propose"]>) => {
            const n = number(reading.entries);
            writes.push(n);
            if (!retry && n === 2) await waitForAbort(signal, writer, n);
            return [];
        });
        const run = dream(controller.signal);
        if (stop === "fatal reader failure") await assert.rejects(run, /Reader offline/);
        else await run;
        assert.deepEqual(drained.sort(), [2, 4]);
        assert.deepEqual(writes, [1, 2]);
        retry = true;
        writes.length = 0;
        await dream();
        assert.deepEqual(writes, [2, 3, 4]);
    });
}
