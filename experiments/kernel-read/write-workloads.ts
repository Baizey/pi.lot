import assert from "node:assert/strict";
import {cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from "node:fs";
import type {createBashToolDefinition, ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {checkpoint} from "./resources.js";
import {testMount, workerCheck} from "./adapter.js";

const root = "/trees/edit/bash-work";
const edits = 32;
const rounds = 5;
const script = String.raw`
    set -euo pipefail
    cd /trees/edit/bash-work
    /write-checks --regular
    printf 'first\n' > 'draft name.txt'
    printf 'second\n' >> 'draft name.txt'
    tr a-z A-Z < 'draft name.txt' | tee result.txt
    printf 'THIRD\n' | tee -a result.txt
    node -e '
        const fs = require("node:fs");
        const text = fs.readFileSync("result.txt", "utf8");
        fs.writeFileSync(".new", text.replace("SECOND", "edited"), {flag: "wx"});
        fs.renameSync(".new", "result.txt");
        fs.appendFileSync("result.txt", "last\n");
        fs.utimesSync("result.txt", 1700000000, 1700000001);
        fs.writeFileSync("payload", Buffer.from([0, 255, 10]));
        console.log(fs.readFileSync("payload").toString("hex"));
        fs.unlinkSync("payload");
        fs.mkdirSync("stage", {mode: 0o700});
        fs.mkdirSync("published", {mode: 0o700});
        const samples = [];
        // The untimed first pass creates all destinations. Every timed rename replaces a file.
        for (let round = 0; round <= ${rounds}; round++) {
            const start = process.hrtime.bigint();
            for (let i = 0; i < ${edits}; i++) {
                const path = "published/" + i;
                const contents = round + ":" + i + "\n";
                fs.writeFileSync("stage/.new", contents, {flag: "wx"});
                fs.renameSync("stage/.new", path);
                if (fs.readFileSync(path, "utf8") !== contents) throw Error("Stale edit " + path);
            }
            if (round) samples.push(Number(process.hrtime.bigint() - start) / 1e6);
        }
        console.log("EDIT_BENCH", JSON.stringify(samples));
        fs.mkdirSync("stage/release");
        fs.renameSync("published", "stage/release");
        fs.renameSync("stage/release", "published");
        const assert = require("node:assert/strict");
        function changeModes(path, modes) {
            const {uid, gid} = fs.lstatSync(path);
            assert.deepEqual([uid, gid], [process.getuid(), process.getgid()]);
            fs.chownSync(path, uid, gid);
            for (const mode of modes) {
                fs.chmodSync(path, mode);
                const current = fs.lstatSync(path);
                assert.deepEqual([current.mode & 0o7777, current.uid, current.gid], [mode, uid, gid]);
            }
        }
        changeModes("permissions/nested", [0o755, 0o700, 0o755]);
        changeModes("draft name.txt", [0o600, 0o644, 0o400]);
        assert.throws(() => fs.appendFileSync("draft name.txt", "unexpected"), {code: "EACCES"});
        const permissions = [];
        for (let round = 0; round <= ${rounds}; round++) {
            const start = process.hrtime.bigint();
            for (let i = 0; i < ${edits}; i++) {
                const mode = i % 2 ? 0o400 : 0o600;
                fs.chmodSync("draft name.txt", mode);
                assert.equal(fs.statSync("draft name.txt").mode & 0o7777, mode);
            }
            if (round) permissions.push(Number(process.hrtime.bigint() - start) / 1e6);
        }
        console.log("MODE_BENCH", JSON.stringify(permissions));
        const directories = [];
        for (let round = 0; round <= ${rounds}; round++) {
            const start = process.hrtime.bigint();
            for (let i = 0; i < ${edits}; i++) {
                const path = "stage/temporary-" + i;
                fs.mkdirSync(path, {mode: 0o700});
                fs.rmdirSync(path);
            }
            if (round) directories.push(Number(process.hrtime.bigint() - start) / 1e6);
            assert.deepEqual(fs.readdirSync("stage"), []);
        }
        console.log("DIR_BENCH", JSON.stringify(directories));
        const child = "stage/café work/empty child";
        fs.mkdirSync(child, {recursive: true, mode: 0o700});
        assert.throws(() => fs.rmdirSync("stage/café work"), {code: "ENOTEMPTY"});
        fs.mkdirSync("stage/discard/sub", {recursive: true, mode: 0o700});
        fs.writeFileSync("stage/discard/item", "one");
        fs.writeFileSync("stage/discard/sub/name with spaces", "two");
        assert.throws(() => fs.rmdirSync("stage/discard/sub"), {code: "ENOTEMPTY"});
        assert.equal(fs.readFileSync("stage/discard/sub/name with spaces", "utf8"), "two");
    '
    busybox rmdir 'stage/café work/empty child' 'stage/café work'
    busybox rm -r stage/discard
    cat result.txt

    cd checkout
    export LC_ALL=C GIT_CONFIG_NOSYSTEM=1
    git restore --worktree .
    # A failed lock acquisition must leave both the file and the lock alone.
    [[ ! -e .git/index.lock ]]
    printf 'held\n' > .git/index.lock
    if git mv src/a.txt data/renamed.txt 2>/dev/null; then exit 82; fi
    [[ -f src/a.txt && ! -e data/renamed.txt && $(<.git/index.lock) == held ]]
    busybox rm .git/index.lock
    checkout_round() {
        git mv src/a.txt data/renamed.txt
        git rm -q -- data/empty
        [[ $(git ls-files) == data/renamed.txt ]]
        printf 'dirty\n' >data/renamed.txt
        git restore --source=HEAD --staged --worktree .
        busybox mkdir -p 'build/tmp dir/nested'
        printf 'discard\n' >'build/tmp dir/nested/file'
        git clean -qfd
        [[ ! -e build && ! -e data/renamed.txt && -f data/empty && -f src/a.txt && ! -e .git/index.lock ]]
    }
    checkout_round
    TIMEFORMAT='CHECKOUT_SECONDS %R'
    for ((i = 0; i < ${rounds}; ++i)); do { time checkout_round; } 2>&1; done
    # Match the five Git processes and one BusyBox in each worktree
    # iteration, but do no repository work inside the timed interval.
    launch_round() {
        for n in 1 2 3 4 5; do git --version >/dev/null; done
        busybox true
    }
    launch_round
    TIMEFORMAT='LAUNCH_SECONDS %R'
    for ((i = 0; i < ${rounds}; ++i)); do { time launch_round; } 2>&1; done
    git status --porcelain
    git ls-files
`;

export async function runWriteWorkloads(
    raw: ReturnType<typeof createBashToolDefinition>, bash: ToolDefinition, ctx: ExtensionToolContext,
) {
    const run = async (label: "raw" | "stock" | "edit") => {
        const tool = label === "raw" ? raw : bash;
        const params = label === "raw" ? {command: script} : {
            command: workerCheck(label === "edit" ? "edit" : "none") + script,
            purpose: "Check file replacement, permissions, directory removal and Git index and worktree changes",
        };
        mkdirSync(root);
        try {
            writeFileSync(root + "/draft name.txt", "previous longer contents must disappear\n");
            mkdirSync(root + "/permissions/nested", {recursive: true, mode: 0o700});
            // Copy only the existing index, refs and objects. Git itself
            // materializes the two tracked files on the selected filesystem.
            cpSync("/trees/workload/.git", root + "/checkout/.git", {recursive: true});
            const draft = lstatSync(root + "/draft name.txt");
            const nested = lstatSync(root + "/permissions/nested");
            const result = await testMount(label === "edit" ? "edit" : undefined, () => tool.execute(
                "write-" + label, params, AbortSignal.timeout(90_000), undefined, ctx,
            ));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1500));
            const output = data.output.split("\n");
            if (label === "edit") assert.match(output.shift() ?? "", /^VIEW_CHECK \d+:\d+$/);
            if (label === "stock") assert.equal(output.shift(), "VIEW_CHECK none");
            for (const key of ["EDIT_BENCH", "MODE_BENCH", "DIR_BENCH"]) {
                const index = output.findIndex(line => line.startsWith(key + " "));
                assert.ok(index >= 0);
                const samples: unknown = JSON.parse(output.splice(index, 1)[0].slice(key.length + 1));
                assert.ok(Array.isArray(samples) && samples.length === rounds &&
                    samples.every(ms => Number.isFinite(ms) && ms > 0));
                console.log(key, label, JSON.stringify(samples));
            }
            for (const key of ["CHECKOUT", "LAUNCH"]) {
                const prefix = key + "_SECONDS ";
                const index = output.findIndex(line => line.startsWith(prefix));
                assert.ok(index >= 0);
                const ms = output.splice(index, rounds).map(line => {
                    assert.ok(line.startsWith(prefix));
                    return Math.round(Number(line.slice(prefix.length)) * 1000);
                });
                assert.ok(ms.length === rounds && ms.every(n => Number.isFinite(n) && n > 0));
                console.log(key + "_BENCH", label, JSON.stringify(ms));
            }
            // Check the backing tree after teardown so cached reads cannot mask a lost write.
            const repo = root + "/checkout";
            assert.deepEqual(readdirSync(repo).sort(), [".git", "data", "src"]);
            assert.deepEqual(readdirSync(repo + "/data"), ["empty"]);
            assert.deepEqual(readdirSync(repo + "/src"), ["a.txt"]);
            assert.equal(readFileSync(repo + "/src/a.txt", "utf8"), "title\nitem alpha\nitem beta\n");
            assert.equal(statSync(repo + "/data/empty").size, 0);
            const git = readdirSync(repo + "/.git", {recursive: true, encoding: "utf8"});
            assert.deepEqual(git.filter(name => name.endsWith(".lock")), []);
            assert.ok(git.includes("index"));
            for (const [path, before, mode] of [
                ["/draft name.txt", draft, 0o100400], ["/permissions/nested", nested, 0o40755],
            ] as const) {
                const after = lstatSync(root + path);
                assert.deepEqual([after.dev, after.ino, after.uid, after.gid, after.mode],
                    [before.dev, before.ino, before.uid, before.gid, mode]);
            }
            assert.deepEqual(readdirSync(root + "/permissions"), ["nested"]);
            assert.deepEqual(readdirSync(root + "/permissions/nested"), []);
            assert.deepEqual(readdirSync(root + "/stage"), []);
            assert.equal(readdirSync(root + "/published").length, edits);
            for (let i = 0; i < edits; i++) {
                assert.equal(readFileSync(root + "/published/" + i, "utf8"), rounds + ":" + i + "\n");
            }
            assert.equal(statSync(root + "/result.txt").mtimeMs, 1700000001000);
            return {
                output: output.join("\n"),
                files: readdirSync(root).sort(),
                draft: readFileSync(root + "/draft name.txt", "utf8"),
                result: readFileSync(root + "/result.txt", "utf8"),
            };
        } finally {
            rmSync(root, {recursive: true, force: true});
        }
    };
    const baseline = await run("raw");
    assert.deepEqual(baseline, {
        output: "FIRST\nSECOND\nTHIRD\n00ff0a\nFIRST\nedited\nTHIRD\nlast\ndata/empty\nsrc/a.txt\n",
        files: ["checkout", "draft name.txt", "permissions", "published", "result.txt", "stage"],
        draft: "first\nsecond\n",
        result: "FIRST\nedited\nTHIRD\nlast\n",
    });
    assert.deepEqual(await run("stock"), baseline);
    assert.deepEqual(await run("edit"), baseline);
    console.log("PASS raw, stock and kernel Bash writes");
    console.log("PASS raw, stock and kernel Git index, restore and clean");

    const clean = checkpoint();
    const cancel = new AbortController();
    const command = workerCheck("edit") + String.raw`
        set -eu
        exec 8> /trees/edit/bash-work/partial
        printf before >&8
        sleep 30 &
        echo EDIT_OPEN
        wait
        printf after >&8
    `;
    mkdirSync(root);
    try {
        await assert.rejects(testMount("edit", () => bash.execute("interrupted-edit", {
            command, purpose: "Check cancellation while the shell and a child hold a writable file",
        }, AbortSignal.any([cancel.signal, AbortSignal.timeout(30_000)]), update => {
            if (update.content.some(item => item.type === "text" && item.text.includes("EDIT_OPEN"))) cancel.abort();
        }, ctx)), /abort/i);
        assert.ok(cancel.signal.aborted);
        assert.deepEqual(readdirSync(root), ["partial"]);
        assert.equal(readFileSync(root + "/partial", "utf8"), "before");
    } finally {
        rmSync(root, {recursive: true, force: true});
    }
    await clean();
    console.log("PASS interrupted edit preserves completed writes and releases inherited descriptors");
}
