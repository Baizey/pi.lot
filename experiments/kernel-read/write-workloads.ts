import assert from "node:assert/strict";
import {mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import type {ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {checkpoint} from "./resources.js";
import {testMount, workerCheck} from "./adapter.js";

const root = "/trees/edit/bash-work";
const script = String.raw`
    set -euo pipefail
    cd /trees/edit/bash-work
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
        fs.writeFileSync("payload", Buffer.from([0, 255, 10]));
        console.log(fs.readFileSync("payload").toString("hex"));
        fs.unlinkSync("payload");
    '
    cat result.txt
`;

export async function runWriteWorkloads(bash: ToolDefinition, ctx: ExtensionToolContext) {
    const run = async (label: "stock" | "edit") => {
        const command = workerCheck(label === "edit" ? "edit" : "none") + script;
        mkdirSync(root);
        try {
            writeFileSync(root + "/draft name.txt", "previous longer contents must disappear\n");
            const result = await testMount(label === "edit" ? "edit" : undefined, () => bash.execute(
                "write-" + label, {command, purpose: "Check shell output and atomic file replacement"},
                AbortSignal.timeout(90_000), undefined, ctx,
            ));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1500));
            const [view, ...output] = data.output.split("\n");
            if (label === "edit") assert.match(view, /^VIEW_CHECK \d+:\d+$/);
            else assert.equal(view, "VIEW_CHECK none");
            // Check the backing tree after teardown so cached reads cannot mask a lost write.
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
    const stock = await run("stock");
    assert.deepEqual(stock, {
        output: "FIRST\nSECOND\nTHIRD\n00ff0a\nFIRST\nedited\nTHIRD\nlast\n",
        files: ["draft name.txt", "result.txt"],
        draft: "first\nsecond\n",
        result: "FIRST\nedited\nTHIRD\nlast\n",
    });
    assert.deepEqual(await run("edit"), stock);
    console.log("PASS stock and kernel Bash writes");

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
