import assert from "node:assert/strict";
import {mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import type {ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {testMount, workerCheck} from "./adapter.js";
import {checkpoint} from "./resources.js";

const root = "/trees/edit/shared";

export async function runSharedWorkload(bash: ToolDefinition, ctx: ExtensionToolContext) {
    for (const mode of ["stock", "mixed"] as const) {
        const mixed = mode === "mixed";
        for (const name of ["allowed", "denied"] as const) {
            const clean = checkpoint();
            const file = root + "/" + name;
            const expected = Buffer.alloc(2 * 4096, "A");
            const command = workerCheck(mixed ? "mixed" : "none") + `
                set -euo pipefail
                grep -qF '"name": "pilot"' /trees/large/p1/package.json
                exec /shared-checks ${file}
            `;
            mkdirSync(root, {mode: 0o700});
            try {
                writeFileSync(file, expected, {flag: "wx", mode: 0o600});
                let output = "";
                const run = testMount(mixed ? "mixed" : undefined, () => bash.execute(
                    `shared-${mode}-${name}`, {command, purpose: "Verify shared mapping writeback after a repository read"},
                    AbortSignal.timeout(45_000), update => {
                        for (const item of update.content) if (item.type === "text") output = item.text;
                    }, ctx,
                ));
                if (name === "allowed") {
                    const {structuredContent: data} = await run;
                    assert.ok(data && typeof data === "object" && "exit_code" in data && data.exit_code === 0);
                    assert.equal(data.truncated, false);
                    assert.equal(data.output, output);
                    expected[0] = "P".charCodeAt(0);
                    expected[expected.length - 1] = "C".charCodeAt(0);
                } else {
                    // The worker succeeded. Only the mount's final syncfs may report the denial.
                    await assert.rejects(run, /Native FUSE filesystem sync failed.*drain native FUSE mapped writes/);
                }
                assert.match(output, mixed ? /^VIEW_CHECK \d+:\d+\n/ : /^VIEW_CHECK none\n/);
                assert.match(output, /^SHARED_DIRTY$/m);
                assert.deepEqual(readdirSync(root), [name]);
                assert.deepEqual(readFileSync(file), expected);
            } finally {
                rmSync(root, {recursive: true, force: true});
            }
            await clean();
        }
    }
    console.log("PASS stock and mixed Bash shared mmap writeback and denial");
}
