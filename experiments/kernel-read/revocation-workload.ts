import assert from "node:assert/strict";
import {lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import type {ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import type PolicyRuntime from "../../src/policy/PolicyRuntime.js";
import {PolicyArea, PolicyFallbackResponse} from "../../src/policy/types.js";
import {testMount, workerCheck} from "./adapter.js";
import {total} from "./lease.js";
import {checkpoint} from "./resources.js";

const root = "/trees/edit/revocation";
const file = root + "/data";
const denial = `The uri '${file}' had an attempted access of type FS_READ`;

export async function runRevocationWorkload(bash: ToolDefinition, ctx: ExtensionToolContext, policy: PolicyRuntime) {
    const bytes = Buffer.alloc(8 * 1024 * 1024, "A");
    bytes[bytes.length - 1] = "Z".charCodeAt(0);
    for (const hybrid of [false, true]) {
        // Stock creates the broker's session-scoped policy file on first use.
        // Compare the paired worker to that state, then check session teardown.
        const clean = hybrid ? checkpoint() : undefined;
        const count = total();
        const label = hybrid ? "pilot" : "fuse";
        const command = workerCheck(hybrid ? "hybrid" : "none") + "exec /mmap-checks --worker";
        let revoked = false;
        let restored = false;
        mkdirSync(root, {mode: 0o700});
        try {
            writeFileSync(file, bytes, {flag: "wx", mode: 0o600});
            const result = await testMount(hybrid ? 20 : undefined, () => bash.execute(
                "revoke-" + label, {command, purpose: "Check live read revocation and recovery in a running worker"},
                AbortSignal.timeout(60_000), update => {
                    for (const item of update.content) {
                        if (item.type !== "text") continue;
                        if (!revoked && /^READ_READY$/m.test(item.text)) {
                            revoked = true;
                            policy.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.deny);
                            writeFileSync(root + "/revoked", "", {flag: "wx"});
                        }
                        // Wait for the worker and the independent denial report in either order.
                        if (revoked && !restored && /^READ_DENIED$/m.test(item.text) && item.text.includes(denial)) {
                            restored = true;
                            policy.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.allow);
                            writeFileSync(root + "/restored", "", {flag: "wx"});
                        }
                    }
                }, ctx,
            ));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated && revoked && restored, data.output);
            assert.match(data.output, hybrid ? /^VIEW_CHECK \d+:\d+\n/ : /^VIEW_CHECK none\n/);
            assert.ok(data.output.split("\n").includes("READ_RESTORED " + label));
            assert.ok(data.output.includes(denial));
            assert.doesNotMatch(data.output, /\[pi\.lot:fuse\] decision=DENY error=/);
            assert.deepEqual(readdirSync(root).sort(), ["data", "restored", "revoked"]);
            assert.deepEqual(readFileSync(file), bytes);
            assert.equal(total(), count + (hybrid ? 2 : 0));
        } finally {
            policy.setDefaultResponse(PolicyArea.fs_read, PolicyFallbackResponse.allow);
            rmSync(root, {recursive: true, force: true});
        }
        await clean?.();
    }
    console.log("PASS stock and hybrid Bash live read revocation, mapping faults and recovery");
}

// An allowed parent must never confer access under a denied child. Check
// backing identities and metadata independently of the worker's exit code.
export async function runRestrictedEdits(bash: ToolDefinition, ctx: ExtensionToolContext) {
    const dir = "/trees/edit/restricted";
    const protectedFile = dir + "/locked/data";
    const probe = String.raw`
        set -eu
        cd /trees/edit/restricted
        node -e '
            const fs = require("node:fs");
            const assert = require("node:assert/strict");
            const file = "locked/data";
            fs.writeFileSync("locked-sibling", "ok");
            for (const attempt of [
                () => fs.readFileSync(file),
                () => fs.appendFileSync(file, "bad"),
                () => fs.truncateSync(file, 0),
                () => fs.chmodSync(file, 0o777),
                () => fs.utimesSync(file, 1, 1),
                () => fs.unlinkSync(file),
                () => fs.renameSync("locked-sibling", file),
                () => fs.renameSync(file, "outside"),
                () => fs.writeFileSync("locked/new", "bad"),
                () => fs.mkdirSync("locked/sub"),
            ]) assert.throws(attempt, {code:"EACCES"});
            assert.equal(fs.readFileSync("locked-sibling", "utf8"), "ok");
            console.log("NESTED_DENIALS_OK");
        '
    `;
    const clean = checkpoint();
    for (const route of ["stock", "ordinary", "edit"] as const) {
        const edit = route === "edit";
        const count = total();
        mkdirSync(dir, {mode: 0o700});
        try {
            mkdirSync(dir + "/locked", {mode: 0o700});
            writeFileSync(protectedFile, "untouched", {mode: 0o600, flag: "wx"});
            const before = lstatSync(protectedFile, {bigint: true});
            const run = () => bash.execute(
                "restricted-" + route, {
                    command: workerCheck(edit ? "edit" : "none") + probe,
                    purpose: "Verify nested denials under a writable parent",
                }, AbortSignal.timeout(60_000), undefined, ctx,
            );
            const result = await (route === "ordinary" ? run() : testMount(edit ? "edit" : undefined, run));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated, data.output);
            assert.match(data.output, /^NESTED_DENIALS_OK$/m);
            for (const access of ["FS_READ", "FS_WRITE"]) {
                assert.ok(data.output.includes(`The uri '${protectedFile}' had an attempted access of type ${access}`), data.output);
            }
            assert.doesNotMatch(data.output, /\[pi\.lot:fuse\] decision=DENY error=/);
            assert.deepEqual(readdirSync(dir).sort(), ["locked", "locked-sibling"]);
            assert.deepEqual(readdirSync(dir + "/locked"), ["data"]);
            assert.deepEqual(lstatSync(protectedFile, {bigint: true}), before);
            assert.equal(readFileSync(protectedFile, "utf8"), "untouched");
            assert.equal(readFileSync(dir + "/locked-sibling", "utf8"), "ok");
            assert.equal(total(), count + (edit ? 2 : 0));
        } finally {
            rmSync(dir, {recursive: true, force: true});
        }
        await clean();
    }
    console.log("PASS stock, ordinary and edit Bash nested denials and writable sibling");
}
