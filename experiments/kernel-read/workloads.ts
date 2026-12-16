import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import type {ExtensionToolContext, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {testMount, workerCheck} from "./adapter.js";

const files = ["src/sub dir/café.txt", "src/sub dir/delta test.txt"];
const items = ["item alpha", "item beta", "item delta", "item gamma"];
const page = Buffer.concat([Buffer.alloc(4096), Buffer.from([254, 255]), Buffer.from("ABCDEF\n")]);
const digest = createHash("sha256").update(page).digest("hex");

const workloads = [
    {
        name: "git",
        command: String.raw`
            export GIT_OPTIONAL_LOCKS=0
            git ls-files
            git status --porcelain --untracked-files=no
            git show HEAD:src/a.txt
            git grep -h -F beta HEAD -- src/a.txt
            rg --no-config --mmap --no-filename alpha src/a.txt
            sed -n 2p src/a.txt | awk '{print $2}'
        `,
        expected: ["data/empty", "src/a.txt", "title", "item alpha", "item beta", "item beta", "item alpha", "alpha"],
    },
    {
        name: "search",
        command: String.raw`
            printf '%s\n' src/*/*.txt
            find src -type f -print | sort
            grep -rhF --include='*.txt' -- 'item ' src | sort
            rg --no-config --no-ignore --no-mmap -j1 --no-filename -g '*.txt' '^item (alpha|gamma)$' src | sort
            if grep -rhF -- 'no such item' src; then exit 31; else [[ $? == 1 ]]; fi
            cmp <(printf 'item gamma\n') 'src/sub dir/café.txt'
            find src -name '*.txt' -print0 | xargs -0 -n1 -P2 grep -hF -- 'item ' | sort
        `,
        expected: [...files, "src/.hidden", "src/a.txt", ...files, ...items, "item alpha", "item gamma", ...items],
    },
    {
        name: "reads",
        command: String.raw`
            test -L current && test -L linked || exit 32
            readlink current
            readlink linked
            cmp current linked/a.txt
            cmp current src/a.txt
            stat -c '%s %a' data/page.bin data/empty
            tail -c 7 data/page.bin
            grep -aoF -- ABCDEF data/page.bin
            sha256sum data/page.bin
            tar -cf - data/page.bin | tar -xOf - data/page.bin | sha256sum
            node -e '
                const fs = require("node:fs");
                const fd = fs.openSync("data/page.bin", "r");
                const buffer = Buffer.alloc(8);
                const count = fs.readSync(fd, buffer, 0, 8, 4094);
                console.log(count, buffer.toString("hex"), fs.readSync(fd, buffer, 0, 8, 4105));
                fs.fdatasyncSync(fd);
                fs.fsyncSync(fd);
                fs.closeSync(fd);
                process.stdout.write(fs.readFileSync("src/sub dir/café.txt"));
                for (const path of ["missing", "data/page.bin/child", "src"]) {
                    try { fs.readFileSync(path); throw new Error("Unexpected read of " + path); }
                    catch (error) { if (!error.code) throw error; console.log(error.code); }
                }
            '
        `,
        expected: [
            "src/a.txt", "src",
            "4105 644", "0 644", "ABCDEF", "ABCDEF", digest + "  data/page.bin", digest + "  -",
            "8 0000feff41424344 0", "item gamma", "ENOENT", "ENOTDIR", "EISDIR",
        ],
    },
];

export async function runWorkloads(bash: ToolDefinition, ctx: ExtensionToolContext) {
    for (const [index, workload] of workloads.entries()) {
        const run = async (label: "stock" | "hybrid") => {
            const hybrid = label === "hybrid";
            const command = workerCheck(hybrid ? "hybrid" : "none")
                + "\nset -euo pipefail\nexport LC_ALL=C\ncd /trees/workload\n" + workload.command;
            const result = await testMount(hybrid ? 18 + index : undefined, () => bash.execute(
                `workload-${workload.name}-${label}`, {command, purpose: "Check read-only " + workload.name},
                AbortSignal.timeout(180_000), undefined, ctx,
            ));
            const data = result.structuredContent;
            assert.ok(data && typeof data === "object" && "output" in data && typeof data.output === "string");
            assert.ok(data.exit_code === 0 && !data.truncated, JSON.stringify(result.content).slice(0, 1500));
            const lines = data.output.trimEnd().split("\n");
            const view = lines.shift();
            if (hybrid) assert.match(view ?? "", /^VIEW_CHECK \d+:\d+$/);
            else assert.equal(view, "VIEW_CHECK none");
            return lines;
        };
        const stock = await run("stock");
        assert.deepEqual(stock, workload.expected);
        assert.deepEqual(await run("hybrid"), stock);
        console.log("PASS stock and hybrid Bash " + workload.name);
    }
}
