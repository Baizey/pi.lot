import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import PolicyRuntime from "../src/policy/PolicyRuntime.js";
import {protectedMemoryDirectory} from "../src/policy/path/MemoryAccess.js";
import {readOnlyInput, searchTarget} from "../src/policy/path/native/KernelSearch.js";
import {PolicyAccessType, PolicyArea, PolicyFallbackResponse, PolicyLifetime, PolicyResponse} from "../src/policy/types.js";
import {scriptedPolicyApproval} from "./fixtures/QueuedPolicyApproval.js";

const cwd = "/trees";
const env = {PATH: "/usr/bin:/bin"};

test("kernel search recognizes a single input for grep and ripgrep", () => {
    const searches = [
        '/usr/bin/grep -r --include="*.ts" -hF -- NetworkDecision large',
        '/usr/bin/rg --no-config --hidden --no-ignore --threads 2 --color never --no-heading ' +
            '--no-line-number --no-filename -g "*.ts" -F -- NetworkDecision large',
    ];
    for (const command of searches) assert.equal(searchTarget(command, cwd, env), "/trees/large", command);
    for (const command of ["rg Foo .", "grep -r Foo .", "rg Foo", "grep -r Foo"]) {
        assert.equal(searchTarget(command, cwd, env), cwd, command);
    }
});

test("unrecognized shell syntax, extra inputs and ambiguous search options stay on FUSE", () => {
    for (const command of [
        "find /trees -xdev", "grep Foo .", "rg", "rg Foo one two", "grep -r Foo . -",
        "rg Foo . | wc -l", "rg Foo . >out", "rg Foo . 2>&1", "rg Foo . && true", "rg Foo .; true",
        "rg Foo .\ntrue", "rg Foo . &", "rg Foo . # comment", "rg $(pwd) .", 'rg "${pattern}" .',
        "rg Foo `pwd`", "rg Foo <(cat file)", "rg Foo *", "rg Foo {one,two}", 'rg "Foo .',
        "env rg Foo .", "command rg Foo .", "./rg Foo .", "/tmp/grep -r Foo .",
        "rg --pre cat Foo .", "rg --pre=cat Foo .", "rg --files Foo .", "rg --one-file-system Foo .",
        "rg -f patterns .", "rg --threads nope Foo .", "rg -g", "grep -r -f patterns .",
        "rg '' large", "grep -r -- needle '' large", 'rg "" .', 'rg Foo "a$(true)"',
        "grep -r --exclude-from=list Foo .", "grep -r --unknown Foo .",
    ]) assert.equal(searchTarget(command, cwd, env), undefined, command);
});

test("search selection rejects shadowed executables and startup hooks", () => {
    for (const PATH of [undefined, "/tmp:/usr/bin", "/usr/bin-extra:/usr/bin", ":/usr/bin"]) {
        assert.equal(searchTarget("rg Foo .", cwd, {PATH}), undefined, String(PATH));
    }
    for (const key of ["BASH_ENV", "BASH_FUNC_rg%%", "LD_PRELOAD", "LD_AUDIT", "SSH_CLIENT", "SSH2_CLIENT", "RIPGREP_CONFIG_PATH"]) {
        assert.equal(searchTarget("rg Foo .", cwd, {...env, [key]: "/tmp/hook"}), undefined, key);
    }
});

test("input eligibility follows live authority and excludes protected memory and nested rules", async () => {
    const root = "/trees/large";
    const sibling = root + "-archive";
    const agent = "kernel-scan";
    const read = PolicyAccessType.FS_READ;
    const runtime = new PolicyRuntime(agent, {
        initializeSchema() {}, upsertPolicies() {}, deletePolicy() {},
        loadPolicies: () => [{
            pattern: sibling + "/private",
            info: {[read]: {
                accessType: read, status: PolicyResponse.DENIED, lifetime: PolicyLifetime.LOCAL, reason: "private",
            }},
        }],
    }, scriptedPolicyApproval((uri, accessType) => ({
        uri, accessType, status: PolicyResponse.ALLOWED, lifetime: PolicyLifetime.ONCE, reason: "single call",
    })));
    const view = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
    const {allow, deny, ask_user} = PolicyFallbackResponse;
    try {
        assert.equal(readOnlyInput(view, root, "search"), true);
        assert.equal(readOnlyInput(view, sibling, "search"), false);
        assert.equal(readOnlyInput(view, root), false);
        runtime.setDefaultResponse(PolicyArea.fs_write, deny);
        runtime.setDefaultResponse(PolicyArea.fs_mmap_paths, deny);
        assert.equal(readOnlyInput(view, root), true);
        assert.equal(readOnlyInput(view, sibling), false);
        const memory = protectedMemoryDirectory();
        for (const target of [memory, path.dirname(memory), path.join(memory, "data")]) {
            assert.equal(readOnlyInput(view, target), false, target);
            assert.equal(readOnlyInput(view, target, "search"), false, target);
        }
        for (const area of [PolicyArea.fs_read, PolicyArea.fs_write, PolicyArea.fs_mmap_paths]) {
            runtime.setDefaultResponse(area, ask_user);
            assert.equal(readOnlyInput(view, root), false, area);
            assert.equal(readOnlyInput(view, root, "search"), area !== PolicyArea.fs_read, area);
            runtime.setDefaultResponse(area, area === PolicyArea.fs_read ? deny : allow);
            assert.equal(readOnlyInput(view, root), false, area);
            assert.equal(readOnlyInput(view, root, "search"), area !== PolicyArea.fs_read, area);
            runtime.setDefaultResponse(area, area === PolicyArea.fs_read ? allow : deny);
            assert.equal(readOnlyInput(view, root), true, area);
        }
        // Even a shadowed ONCE grant affects workload eligibility for this call alone.
        runtime.setDefaultResponse(PolicyArea.fs_write, ask_user);
        await view.evaluate(root + "/nested", PolicyAccessType.FS_WRITE);
        runtime.setDefaultResponse(PolicyArea.fs_write, deny);
        assert.equal(view.onceSnapshot().revision, 1);
        assert.equal(readOnlyInput(view, root), false);
        assert.equal(readOnlyInput(view, root, "search"), true);
        runtime.setDefaultResponse(PolicyArea.fs_read, ask_user);
        await view.evaluate(root + "/nested", PolicyAccessType.FS_READ);
        runtime.setDefaultResponse(PolicyArea.fs_read, allow);
        assert.equal(readOnlyInput(view, root, "search"), false);
        const other = runtime.beginNativeFilesystemToolCall(agent, {toolName: "bash"});
        assert.equal(readOnlyInput(other, root), true);
    } finally {
        runtime.beginShutdown();
    }
});
