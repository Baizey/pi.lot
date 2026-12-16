import assert from "node:assert/strict";
import {mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync} from "node:fs";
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
    '
    cat result.txt
`;

export async function runWriteWorkloads(
    raw: ReturnType<typeof createBashToolDefinition>, bash: ToolDefinition, ctx: ExtensionToolContext,
) {
    const run = async (label: "raw" | "stock" | "edit") => {
        const tool = label === "raw" ? raw : bash;
        const params = label === "raw" ? {command: script} : {
            command: workerCheck(label === "edit" ? "edit" : "none") + script,
            purpose: "Check shell output and atomic file replacement",
        };
        mkdirSync(root);
        try {
            writeFileSync(root + "/draft name.txt", "previous longer contents must disappear\n");
            const result = await testMount(label === "edit" ? "edit" : undefined, () => tool.execute(
                "write-" + label, params, AbortSignal.timeout(90_000), undefined, ctx,
            ));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1500));
            const output = data.output.split("\n");
            if (label === "edit") assert.match(output.shift() ?? "", /^VIEW_CHECK \d+:\d+$/);
            if (label === "stock") assert.equal(output.shift(), "VIEW_CHECK none");
            const index = output.findIndex(line => line.startsWith("EDIT_BENCH "));
            assert.ok(index >= 0);
            const samples: unknown = JSON.parse(output.splice(index, 1)[0].slice("EDIT_BENCH ".length));
            assert.ok(Array.isArray(samples) && samples.length === rounds &&
                samples.every(ms => Number.isFinite(ms) && ms > 0));
            console.log("EDIT_BENCH", label, JSON.stringify(samples));
            // Check the backing tree after teardown so cached reads cannot mask a lost write.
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
        output: "FIRST\nSECOND\nTHIRD\n00ff0a\nFIRST\nedited\nTHIRD\nlast\n",
        files: ["draft name.txt", "published", "result.txt", "stage"],
        draft: "first\nsecond\n",
        result: "FIRST\nedited\nTHIRD\nlast\n",
    });
    assert.deepEqual(await run("stock"), baseline);
    assert.deepEqual(await run("edit"), baseline);
    console.log("PASS raw, stock and kernel Bash writes");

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
