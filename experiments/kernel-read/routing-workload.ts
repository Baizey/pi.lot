import assert from "node:assert/strict";
import {lstatSync, mkdirSync, readdirSync, readFileSync, rmSync} from "node:fs";
import type {ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import type PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {PolicyArea, PolicyFallbackResponse} from "../../src/policy/types.js";
import {testMount, workerCheck} from "./adapter.js";
import {total} from "./lease.js";
import {checkpoint} from "./resources.js";

// Each worker has its own output tree. The append detects any accidental replay.
const script = String.raw`
    set -euo pipefail
    export LC_ALL=C GIT_CONFIG_NOSYSTEM=1
    # Keep both commit IDs reproducible across worker launches.
    export GIT_AUTHOR_DATE=2024-01-01T00:00:00Z GIT_COMMITTER_DATE=2024-01-01T00:00:00Z
    git init --quiet --template= .
    grep -rhF --include='*.ts' -- NetworkDecision /trees/large/p1 | wc -l >> count
    git add -- count
    git -c user.email=guest@example.invalid -c user.name=Guest commit --quiet -m initial
    printf 'verified\n' >> count
    git -c user.email=guest@example.invalid -c user.name=Guest commit --quiet -am update
    git fsck --strict --full --no-progress
    git rev-parse HEAD~1 HEAD~1^{tree} HEAD~1:count HEAD HEAD^{tree} HEAD:count
    git show HEAD~1:count
    git show HEAD:count
    git status --porcelain
    printf 'changed\n' > count
    git restore --worktree count
    cat count
`;

// Inspect the backing tree after teardown, independently of the worker's view.
function checkRepository(path: string, ids: string[]) {
    assert.equal(new Set(ids).size, 6);
    for (const id of ids) assert.match(id, /^[0-9a-f]{40}$/);
    const objects = new Set(ids.map(id => ".git/objects/" + id.slice(0, 2) + "/" + id.slice(2)));
    assert.deepEqual(readdirSync(path).sort(), [".git", "count"]);
    for (const name of readdirSync(path, {recursive: true, encoding: "utf8"})) {
        assert.doesNotMatch(name, /\.lock$|(^|\/)\.?tmp/);
        const stat = lstatSync(path + "/" + name);
        if (stat.isDirectory()) continue;
        assert.ok(stat.isFile() && stat.nlink === 1, name);
        if (name.startsWith(".git/objects/")) {
            assert.ok(objects.delete(name), name);
            assert.equal(stat.mode & 0o222, 0, name);
        }
    }
    assert.equal(objects.size, 0);
    assert.equal(readFileSync(path + "/count", "utf8"), "109\nverified\n");
}

export async function checkRouting(bash: ToolDefinition, ctx: ExtensionToolContext, policy: PolicyRuntime) {
    const root = "/trees/edit/git-";
    const before = total();
    const clean = checkpoint();
    async function run(id: "stock" | "fallback" | "a" | "b" | "c" | "edit") {
        const path = root + id;
        const mount = id === "stock" ? undefined : id === "edit" ? "edit" : "mixed";
        const expected = id === "fallback" ? "none" : mount ?? "none";
        const command = workerCheck(expected) + "\ncd " + path + " || exit 96\n" + script;
        mkdirSync(path, {mode: 0o700});
        try {
            const result = await testMount(mount, () => bash.execute(
                "git-" + id, {command, purpose: "Index, commit and restore a repository search result"},
                AbortSignal.timeout(90_000), undefined, ctx,
            ));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1000));
            const [view, ...lines] = data.output.trimEnd().split("\n");
            assert.match(view, expected === "none" ? /^VIEW_CHECK none$/ : /^VIEW_CHECK \d+:\d+$/);
            const ids = lines.slice(0, 6);
            assert.deepEqual(lines.slice(6), ["109", "109", "verified", "109", "verified"]);
            checkRepository(path, ids);
            return ids;
        } finally {
            rmSync(path, {recursive: true, force: true});
        }
    }
    // Wait for both workers to release their mounts before propagating errors.
    async function pair(first: "stock" | "b", second: "a" | "c") {
        const results = await Promise.allSettled([run(first), run(second)]);
        const [left, right] = results.map(result => {
            if (result.status === "rejected") throw result.reason;
            return result.value;
        });
        assert.deepEqual(left, right);
        return left;
    }
    const baseline = await pair("stock", "a");
    assert.equal(total(), before + 2);
    await clean();
    // Unknown authority must select FUSE before a kernel lease is acquired.
    policy.setDefaultResponse(PolicyArea.fs_mmap_paths, PolicyFallbackResponse.ask_user);
    try {
        assert.deepEqual(await run("fallback"), baseline);
        assert.equal(total(), before + 2);
        // The workspace can still be selected independently. Unresolved
        // runtime authority must keep all system files on the FUSE root.
        const result = await testMount(10, () => bash.execute("runtime-fallback", {
            command: workerCheck("hybrid", false) + "busybox true",
            purpose: "Verify runtime fallback before worker launch",
        }, AbortSignal.timeout(30_000), undefined, ctx));
        const data = result.structuredContent;
        assert.ok(data && typeof data === "object" && "exit_code" in data && data.exit_code === 0);
        assert.match(String(data.output), /^VIEW_CHECK \d+:\d+\s*$/);
    } finally {
        policy.setDefaultResponse(PolicyArea.fs_mmap_paths, PolicyFallbackResponse.deny);
    }
    assert.equal(total(), before + 3);
    await clean();
    assert.deepEqual(await pair("b", "c"), baseline);
    assert.equal(total(), before + 7);
    await clean();
    console.log("PASS stock Git writes, pre-launch FUSE fallback and concurrent mixed workers");
    // Both mixed workers must release their views before the edit mount starts.
    assert.deepEqual(await run("edit"), baseline);
    assert.equal(total(), before + 9);
    await clean();
    console.log("PASS stock and kernel edit Git commits, object integrity and restore");
}
