import assert from "node:assert/strict";
import {existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {SessionManager} from "@earendil-works/pi-coding-agent";
import {ArchiveSessions} from "../src/server/ArchiveSessions.js";
import {captureArchiveSourceScope} from "../src/server/ArchiveSourceScopeCapture.js";
import {CHILD_SESSION_DIRECTORY} from "../src/sessions/ChildSessionStorage.js";
import {migrateChildSessions} from "../src/sessions/MigrateChildSessions.js";
import {SessionKind} from "../src/sessions/SessionIdentity.js";

async function moves(directory: string, apply: boolean) {
    const results = [];
    for await (const move of migrateChildSessions(directory, apply)) results.push(move);
    return results;
}

function fixture(t: TestContext) {
    const directory = mkdtempSync(path.join(os.tmpdir(), "pilot-child-move-"));
    const original = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(directory, "agent");
    t.after(() => {
        if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = original;
        rmSync(directory, {force: true, recursive: true});
    });
    const create = (id: string, parentSession?: string) => {
        const session = SessionManager.create(directory, undefined, {id, parentSession});
        session.appendMessage({role: "user", content: id, timestamp: Date.now()});
        return session;
    };
    const root = create("root");
    return {directory, root, create, sessionDir: root.getSessionDir()};
}

test("the offline move keeps native resume lists clean and legacy ancestry available to both archive scopes", async (t) => {
    const {directory, root, create, sessionDir} = fixture(t);
    const child = create("subagent-legacy", path.basename(root.getSessionFile()!));
    const reviewer = create("policy-approver-legacy", child.getSessionFile());
    const paths = [child.getSessionFile()!, reviewer.getSessionFile()!];
    const bodies = paths.map((file) => readFileSync(file));
    const destination = path.join(sessionDir, CHILD_SESSION_DIRECTORY);
    const relocated = paths.map((file) => path.join(destination, path.basename(file)));
    const unrelated = path.join(sessionDir, "ordinary-subdirectory");
    mkdirSync(unrelated);
    writeFileSync(path.join(unrelated, "ignore.jsonl"), bodies[0]!);
    assert.equal((await SessionManager.listAll()).length, 3);
    const plan = await moves(sessionDir, false);
    assert.deepEqual(plan.map(({from}) => from).sort(), [...paths].sort());
    assert.ok(plan.every(({status}) => status === "planned"));
    assert.ok(!existsSync(destination));
    assert.ok((await moves(sessionDir, true)).every(({status}) => status === "moved"));
    assert.ok(paths.every((file) => !existsSync(file)));
    assert.deepEqual(relocated.map((file) => readFileSync(file)), bodies);
    assert.deepEqual(await moves(sessionDir, true), []);
    assert.deepEqual((await SessionManager.list(directory)).map(({id}) => id), ["root"]);
    assert.deepEqual((await SessionManager.listAll()).map(({id}) => id), ["root"]);
    assert.equal(SessionManager.continueRecent(directory).getSessionId(), "root");
    assert.equal(SessionManager.open(relocated[1]!).getSessionId(), reviewer.getSessionId());

    for (const scope of ["current", "all"] as const) {
        const source = captureArchiveSourceScope(root, scope);
        const seen = new Set<string>();
        let cursor = null;
        do {
            const page = await new ArchiveSessions(source).discoverPage(cursor, 1);
            assert.deepEqual(page.issues, []);
            page.files.forEach((file) => seen.add(file));
            cursor = page.cursor;
        } while (cursor);
        assert.deepEqual(seen, new Set([root.getSessionFile()!, ...relocated]));
        const archive = new ArchiveSessions(source);
        const parent = await archive.captureSource(relocated[0]!, []);
        const nested = await archive.captureSource(relocated[1]!, [parent.evidence]);
        assert.equal(parent.metadata.kind, SessionKind.Subagent);
        assert.equal(nested.metadata.kind, SessionKind.PolicyApprover);
        assert.equal(nested.metadata.root_session_id, "root");
        assert.equal(nested.membership, "included");
        assert.deepEqual(nested.body, bodies[1]);
    }
});

test("migration will not clobber another file", async (t) => {
    const {create, root, sessionDir} = fixture(t);
    const child = create("subagent-collision", root.getSessionFile()).getSessionFile()!;
    const body = readFileSync(child);
    const reserved = path.join(sessionDir, CHILD_SESSION_DIRECTORY);
    mkdirSync(reserved);
    const existing = path.join(reserved, path.basename(child));
    writeFileSync(existing, "another file");
    assert.deepEqual(await moves(sessionDir, true), [{from: child, to: existing, status: "collision"}]);
    assert.deepEqual(readFileSync(child), body);
    assert.equal(readFileSync(existing, "utf8"), "another file");
});

test("migration can finish an interrupted move", async (t) => {
    const {create, root, sessionDir} = fixture(t);
    const child = create("subagent-interrupted-move", root.getSessionFile()).getSessionFile()!;
    const body = readFileSync(child);
    const reserved = path.join(sessionDir, CHILD_SESSION_DIRECTORY);
    mkdirSync(reserved);
    const existing = path.join(reserved, path.basename(child));
    linkSync(child, existing);
    if (lstatSync(child).ino !== lstatSync(existing).ino) {
        t.skip("This filesystem emulates hard links without preserving inode identity.");
        return;
    }
    assert.deepEqual(await moves(sessionDir, true), [{from: child, to: existing, status: "moved"}]);
    assert.ok(!existsSync(child));
    assert.deepEqual(readFileSync(existing), body);
});

test("a root reopened in another cwd still archives children beside its existing transcript", async (t) => {
    const {directory, root, sessionDir} = fixture(t);
    const child = SessionManager.create(directory, path.join(sessionDir, CHILD_SESSION_DIRECTORY), {id: "subagent-new"});
    child.appendMessage({role: "user", content: "child", timestamp: 1});
    const resumed = SessionManager.open(root.getSessionFile()!, undefined, path.join(directory, "new-cwd"));
    assert.notEqual(resumed.getSessionDir(), sessionDir);
    for (const scope of ["current", "all"] as const) {
        const archive = new ArchiveSessions(captureArchiveSourceScope(resumed, scope));
        const page = await archive.discoverPage(null, 64);
        assert.ok(page.files.includes(child.getSessionFile()!));
        assert.deepEqual(page.issues, []);
    }

    const custom = path.join(directory, "custom-sessions");
    const legacy = SessionManager.create(directory, custom, {id: "subagent-legacy-custom", parentSession: root.getSessionFile()});
    legacy.appendMessage({role: "user", content: "legacy child", timestamp: 1});
    const configured = SessionManager.open(root.getSessionFile()!, custom);
    const archive = new ArchiveSessions(captureArchiveSourceScope(configured));
    const page = await archive.discoverPage(null, 64);
    assert.ok(page.files.includes(child.getSessionFile()!));
    assert.ok(page.files.includes(legacy.getSessionFile()!));
    assert.deepEqual(page.issues, []);
});
