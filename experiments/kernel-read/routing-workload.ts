import assert from "node:assert/strict";
import {mkdirSync, readdirSync, readFileSync, rmSync} from "node:fs";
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
    git init --quiet --template= .
    grep -rhF --include='*.ts' -- NetworkDecision /trees/large/p1 | wc -l >> count
    git add -- count
    git -c user.email=guest@example.invalid -c user.name=Guest commit --quiet -m initial
    git rev-parse HEAD^{tree}
    git show HEAD:count
    git status --porcelain
    printf 'changed\n' > count
    git restore --worktree count
    cat count
`;

export async function checkRouting(bash: ToolDefinition, ctx: ExtensionToolContext, policy: PolicyRuntime) {
    const root = "/trees/edit/git-";
    const before = total();
    const clean = checkpoint();
    async function run(id: "stock" | "fallback" | "a" | "b" | "c") {
        const path = root + id;
        const mixed = id !== "stock" && id !== "fallback";
        const command = workerCheck(mixed ? "mixed" : "none") + "\ncd " + path + " || exit 96\n" + script;
        mkdirSync(path, {mode: 0o700});
        try {
            const result = await testMount(id === "stock" ? undefined : "mixed", () => bash.execute(
                "git-" + id, {command, purpose: "Index, commit and restore a repository search result"},
                AbortSignal.timeout(90_000), undefined, ctx,
            ));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1000));
            const [view, tree, ...contents] = data.output.trimEnd().split("\n");
            assert.match(view, mixed ? /^VIEW_CHECK \d+:\d+$/ : /^VIEW_CHECK none$/);
            assert.match(tree, /^[0-9a-f]{40}$/);
            assert.deepEqual(contents, ["109", "109"]);
            assert.deepEqual(readdirSync(path).sort(), [".git", "count"]);
            assert.equal(readFileSync(path + "/count", "utf8"), "109\n");
            assert.deepEqual(readdirSync(path + "/.git", {recursive: true, encoding: "utf8"}).filter(p => p.endsWith(".lock")), []);
            return tree;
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
        assert.equal(left, right);
        return left;
    }
    const baseline = await pair("stock", "a");
    assert.equal(total(), before + 2);
    await clean();
    // Unknown authority must select FUSE before a kernel lease is acquired.
    policy.setDefaultResponse(PolicyArea.fs_mmap_paths, PolicyFallbackResponse.ask_user);
    try {
        assert.equal(await run("fallback"), baseline);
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
    assert.equal(await pair("b", "c"), baseline);
    assert.equal(total(), before + 7);
    await clean();
    console.log("PASS stock Git writes, pre-launch FUSE fallback and concurrent mixed workers");
}
