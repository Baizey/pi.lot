import assert from "node:assert/strict";
import {lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statfsSync, statSync} from "node:fs";
import type {ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {testMount, workerCheck} from "./adapter.js";

const root = "/trees/edit/bash-metadata";
const script = String.raw`
    set -euo pipefail
    cd ${root}
    export LC_ALL=C
    grep -rhF --include='*.ts' -- NetworkDecision /trees/large/p1 | wc -l > matches
    node -e '
        const fs = require("node:fs");
        const assert = require("node:assert/strict");
        const dir = "published";
        const stage = "published/stage";
        const temp = "published/stage/.new";
        const file = "published/config";
        fs.mkdirSync(stage, {recursive: true, mode: 0o700});
        fs.writeFileSync(file, "previous contents\n");
        const contents = fs.readFileSync("matches", "utf8");
        fs.unlinkSync("matches");
        fs.writeFileSync(temp, contents, {flag: "wx", mode: 0o600});
        assert.throws(() => fs.rmdirSync(stage), {code: "ENOTEMPTY"});
        fs.chmodSync(temp, 0o640);
        fs.chownSync(temp, process.getuid(), process.getgid());
        fs.renameSync(temp, file);
        fs.rmdirSync(stage);
        assert.throws(() => fs.statSync(stage), {code: "ENOENT"});
        fs.mkdirSync("published/pending", {mode: 0o700});
        fs.linkSync(file, "published/pending/hard");
        fs.symlinkSync("../config", "published/pending/relative");
        fs.renameSync("published/pending", "published/live");
        assert.throws(() => fs.statSync("published/pending"), {code: "ENOENT"});
        assert.equal(fs.readlinkSync("published/live/relative"), "../config");
        for (const link of ["published/live/hard", "published/live/relative"]) {
            assert.equal(fs.readFileSync(link, "utf8"), contents);
        }
        fs.chmodSync(dir, 0o750);
        fs.chownSync(dir, process.getuid(), process.getgid());
        fs.utimesSync(dir, 1700000010, 1700000011);
        const directory = fs.statSync(dir);
        const config = fs.statSync(file);
        const metadata = s => [s.mode, s.uid, s.gid];
        console.log(JSON.stringify([metadata(directory), metadata(config), directory.atimeMs,
            directory.mtimeMs, fs.readFileSync(file, "utf8")]));
        const {bsize, blocks, bfree, bavail, files} = fs.statfsSync(dir);
        console.log(JSON.stringify([bsize, blocks, bfree, bavail, files]));
    '
`;

export async function runMetadataWorkload(bash: ToolDefinition, ctx: ExtensionToolContext) {
    const run = async (label: "stock" | "mixed") => {
        const command = workerCheck(label === "mixed" ? "mixed" : "none") + script;
        mkdirSync(root, {mode: 0o700});
        try {
            const result = await testMount(label === "mixed" ? "mixed" : undefined, () => bash.execute(
                "metadata-" + label, {command, purpose: "Publish a repository search through linked files and verify metadata"},
                AbortSignal.timeout(60_000), undefined, ctx,
            ));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1500));
            const [view, metadata, space, ...extra] = data.output.trimEnd().split("\n");
            if (label === "mixed") assert.match(view, /^VIEW_CHECK \d+:\d+$/);
            else assert.equal(view, "VIEW_CHECK none");
            assert.deepEqual(extra, []);

            const dir = root + "/published";
            const file = dir + "/config";
            const directory = lstatSync(dir);
            const config = lstatSync(file);
            const actual = [
                [directory.mode, directory.uid, directory.gid], [config.mode, config.uid, config.gid],
                directory.atimeMs, directory.mtimeMs, readFileSync(file, "utf8"),
            ];
            assert.deepEqual(JSON.parse(metadata), actual);
            assert.deepEqual(readdirSync(root), ["published"]);
            assert.deepEqual(readdirSync(dir).sort(), ["config", "live"]);
            const links = dir + "/live";
            assert.ok(lstatSync(links).isDirectory());
            assert.deepEqual(readdirSync(links).sort(), ["hard", "relative"]);
            assert.equal(readlinkSync(links + "/relative"), "../config");
            assert.equal(config.nlink, 2);
            // FUSE can report synthetic inode numbers. Check identities on the backing filesystem.
            for (const link of [lstatSync(links + "/hard"), statSync(links + "/relative")]) {
                assert.deepEqual([link.dev, link.ino, link.nlink], [config.dev, config.ino, 2]);
            }

            // Worker teardown may release temporary files between the two statfs calls.
            const lower = statfsSync(dir);
            const [bsize, blocks, bfree, bavail, files, ...rest] = JSON.parse(space);
            assert.deepEqual([bsize, blocks, files, rest], [lower.bsize, lower.blocks, lower.files, []]);
            assert.ok(Number.isSafeInteger(bfree) && Number.isSafeInteger(bavail) &&
                bavail > 0 && bavail <= bfree && bfree <= blocks);
            assert.ok(Math.abs(bfree - lower.bfree) * bsize <= 1024 * 1024);
            assert.ok(Math.abs(bavail - lower.bavail) * bsize <= 1024 * 1024);
            return actual;
        } finally {
            rmSync(root, {recursive: true, force: true});
        }
    };
    const stock = await run("stock");
    assert.deepEqual(stock, [[0o40750, 1000, 1000], [0o100640, 1000, 1000], 1700000010000, 1700000011000, "109\n"]);
    assert.deepEqual(await run("mixed"), stock);
    console.log("PASS stock and mixed Bash metadata, links, directory changes and statfs");
}
