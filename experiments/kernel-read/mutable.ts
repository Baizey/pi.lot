import assert from "node:assert/strict";
import {
    chmodSync, closeSync, linkSync, lstatSync, mkdirSync, opendirSync, openSync, readdirSync, readFileSync, readSync,
    renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import {PolicyAccessType, PolicyLifetime, PolicyResponse} from "../../src/policy/types.js";
import {PolicyDao} from "../../src/storage/PolicyDao.js";
import type {SqliteDatabase} from "../../src/storage/sqlite.js";
import {checkpoint} from "./checkpoint.js";

const repo = "/trees/edit/repo";
const locked = repo + "/locked";
const secret = locked + "/data";

// Keep this session separate from the benchmark with untouched filesystem defaults.
export function seedDirtyPolicies(db: SqliteDatabase) {
    const rule = (pattern: string, accessType: PolicyAccessType, status: PolicyResponse) => ({
        pattern, info: {[accessType]: {accessType, status, lifetime: PolicyLifetime.LOCAL, reason: "Guest fixture"}},
    });
    new PolicyDao(db).upsertPolicies([
        rule(repo, PolicyAccessType.FS_WRITE, PolicyResponse.ALLOWED),
        rule(locked, PolicyAccessType.FS_READ, PolicyResponse.DENIED),
        rule(locked, PolicyAccessType.FS_WRITE, PolicyResponse.DENIED),
    ]);
}

const edit = String.raw`
    set -euo pipefail
    cd repo
    export GIT_CONFIG_NOSYSTEM=1
    git init --quiet --template= .
    mkdir src
    printf 'base\n' > src/query.ts
    git add -- src/query.ts
    git -c user.email=guest@example.invalid -c user.name=Guest commit --quiet -m base
    printf 'staged\n' >> src/query.ts
    git add -- src/query.ts
    cat src/query.ts > src/.new
    printf 'dirty\n' | tee -a src/.new
    mv src/.new src/query.ts
    printf 'untracked\n' > 'src/working copy.ts'
    git show HEAD:src/query.ts
    git show :src/query.ts
    git status --porcelain -z --untracked-files=all -- src | tr '\0' '\n'
    printf 'once\n' >> applied
`;

type Run = (command: string, accelerated?: boolean, exit?: number) => Promise<{ms: number, output: string}>;

// These changes happen *after* validation, when a real controller is live.
// Check both a retained handle and a fresh open, then restore the fixture.
export function checkMutation(source: string) {
    const host = "/trees/edit/current/a.ts";
    const upper = source + "/current/a.ts";
    const fd = openSync(upper, "r");
    const read = () => readSync(fd, Buffer.alloc(1), 0, 1, 0);
    try {
        assert.equal(read(), 1);
        assert.throws(() => openSync(upper, "r+"), {code: "EROFS"});
        const other = host + ".link";
        linkSync(host, other);
        try {
            assert.throws(read, {errno: -116}); // Linux ESTALE has no libuv error name.
            assert.throws(() => readFileSync(upper), {code: "EACCES"});
        } finally {
            rmSync(other);
        }
        assert.equal(read(), 1);
        renameSync(host, other);
        try {
            symlinkSync("b.ts", host);
            assert.throws(read);
            assert.throws(() => readFileSync(upper));
        } finally {
            renameSync(other, host);
        }
        assert.equal(read(), 1);
        const directory = opendirSync(source + "/current");
        const mode = lstatSync("/trees/edit/current").mode & 0o777;
        try {
            chmodSync("/trees/edit/current", 0o400);
            assert.throws(() => directory.readSync(), {code: "EACCES"});
        } finally {
            chmodSync("/trees/edit/current", mode);
            directory.closeSync();
        }
    } finally {
        closeSync(fd);
    }
}

// Make changes between calls in one live session. Selection and contents must
// both follow the current tree, even when the target path and size stay fixed.
export async function runMutableProbe(label: string, run: Run) {
    const clean = checkpoint();
    const dir = "/trees/edit/current";
    const alias = "/trees/edit/alias";
    const grep = "/usr/bin/grep -rhF -- mark current";
    const lines = (s: string) => s.trimEnd().split("\n").sort();
    mkdirSync(dir);
    try {
        writeFileSync(dir + "/a.ts", "mark A\n");
        writeFileSync(dir + "/b.ts", "mark B\n");
        assert.deepEqual(lines((await run(grep, label === "auto")).output), ["mark A", "mark B"]);
        writeFileSync(dir + "/a.ts", "mark C\n");
        writeFileSync(dir + "/new", "mark D\n");
        renameSync(dir + "/new", dir + "/b.ts");
        writeFileSync(dir + "/c.ts", "mark E\n");
        const expected = ["mark C", "mark D", "mark E"];
        symlinkSync("current/a.ts", alias);
        try {
            assert.deepEqual(lines((await run(grep)).output), expected);
        } finally {
            rmSync(alias);
        }
        chmodSync(dir + "/a.ts", 0);
        const denied = await run("/usr/bin/grep -rhF -- mark current/a.ts", false, 2);
        assert.match(denied.output, /Permission denied/);
        assert.doesNotMatch(denied.output, /mark C/);
        chmodSync(dir + "/a.ts", 0o600);
        const rg = "/usr/bin/rg --no-config --no-filename -F -- mark current";
        assert.deepEqual(lines((await run(rg, label === "auto")).output), expected);
    } finally {
        rmSync(dir, {recursive: true});
    }
    await clean();
}

export async function runDirty(label: string, run: Run) {
    const clean = checkpoint();
    mkdirSync(repo);
    try {
        mkdirSync(locked);
        writeFileSync(secret, "restricted-payload\n", {flag: "wx"});
        const before = lstatSync(secret, {bigint: true});
        const {output, ms} = await run(edit);
        assert.deepEqual(output.trimEnd().split("\n"), [
            "dirty", "base", "base", "staged", "MM src/query.ts", "?? src/working copy.ts",
        ]);
        assert.equal(readFileSync(repo + "/applied", "utf8"), "once\n");
        assert.equal(readFileSync(repo + "/src/query.ts", "utf8"), "base\nstaged\ndirty\n");
        assert.equal(readFileSync(repo + "/src/working copy.ts", "utf8"), "untracked\n");
        assert.deepEqual(readdirSync(repo + "/src").sort(), ["query.ts", "working copy.ts"]);
        const files = readdirSync(repo + "/.git", {recursive: true, encoding: "utf8"});
        assert.ok(files.includes("index") && !files.some(name => name.endsWith(".lock")));
        assert.equal((await run("/usr/bin/grep -rhF -- dirty repo/src")).output, "dirty\n");
        assert.equal((await run("/usr/bin/rg --no-config --no-filename -F -- untracked repo/src")).output, "untracked\n");
        if (label !== "raw") {
            symlinkSync("locked/data", repo + "/alias");
            const denied = await run("/usr/bin/grep -rF -- restricted repo/locked/data", false, 2);
            const writes = await run("if cat repo/alias; then exit 90; fi; echo bad >> repo/locked/data", false, 1);
            for (const [result, access] of [[denied, "FS_READ"], [writes, "FS_WRITE"]] as const) {
                assert.ok(result.output.includes(`The uri '${secret}' had an attempted access of type ${access}`), result.output);
                assert.doesNotMatch(result.output, /restricted-payload|\[pi\.lot:fuse\] decision=DENY error=/);
            }
            assert.deepEqual(lstatSync(secret, {bigint: true}), before);
            assert.equal(readFileSync(secret, "utf8"), "restricted-payload\n");
        }
        console.log("DIRTY_GIT " + JSON.stringify({label, ms}));
    } finally {
        rmSync(repo, {recursive: true});
    }
    await clean();
}
