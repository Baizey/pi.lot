import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stage } from "../stage.mjs";
import { frameFile } from "../mods/artifact-inspector/assets.js";

test("bounded frame filenames leave a gap between eviction and reuse", () => {
    const names = Array.from({length: 10000}, (_, i) => frameFile(i));
    assert.equal(new Set(names).size, 20);
    assert.equal(new Set(names.slice(12, 32)).size, 20);
});

test("staged Chromium launches offline, accepts input, and expires without a client", {
    skip: process.env.HERDR_BROWSER_CHECK !== "1" && "Opt in on a Linux host with the playback prerequisites",
    timeout: 30000
}, async t => {
    const base = mkdtempSync(join(tmpdir(), "herdr-browser-"));
    const home = join(base, "app");
    const layout = join(base, "main.json");
    writeFileSync(layout, JSON.stringify({id: "agents", type: "block", content: {mod: "sheet-side", props: {part: "agents"}}}));
    stage(layout, home);
    const parent = join(home, "data/artifact-inspector");
    mkdirSync(parent, {recursive: true, mode: 0o755});
    const helper = join(home, "mods/artifact-inspector/browser.py");
    const page = join(base, "page.html");
    const script = join(base, "example.js");
    writeFileSync(page, '<style>body{background:blue}</style><script src="example.js"></script>');
    writeFileSync(script, 'onclick=()=>document.body.style.background="red"');
    const result = JSON.parse(execFileSync("/usr/bin/python3", ["-IB", helper, home, "html", page, script], {
        env: {HOME: process.env.HOME, XDG_RUNTIME_DIR: base}, timeout: 5000
    }));
    assert.match(result.session ?? "", /^[a-f0-9]{32}$/, result.error);
    const folder = "stream-" + result.session;
    const cache = join(parent, "browser", folder);
    const frames = join(home, "mods", folder);
    async function until(fn, ms) {
        const deadline = Date.now() + ms;
        while (!fn()) {
            assert.ok(Date.now() < deadline, "Timed out waiting for the renderer");
            await delay(50);
        }
    }
    const cleaned = () => !existsSync(cache) && !existsSync(frames);
    t.after(async () => {
        if (existsSync(cache)) writeFileSync(join(cache, "close"), "");
        await until(cleaned, 8000);
        rmSync(base, {recursive: true, force: true});
    });
    const state = join(cache, "state");
    function frame() {
        if (!existsSync(state)) return 0;
        const info = JSON.parse(readFileSync(state));
        assert.ifError(info.error);
        return info.frame;
    }
    let batch = 0;
    const send = events => writeFileSync(join(cache, "input-" + batch++), JSON.stringify(events));
    send([["visible", false], ["size", 400, 300]]);
    await until(() => existsSync(state), 4000);
    await delay(700);
    assert.equal(frame(), 0);
    send([["visible", true]]);
    await until(() => frame() > 0, 4500);
    await delay(350);
    const start = frame();
    const first = readFileSync(join(frames, frameFile(start)));
    send([["down", 0.5, 0.5], ["up"]]);
    await until(() => frame() > start && !first.equals(readFileSync(join(frames, frameFile(frame())))), 3000);
    assert.ok(readdirSync(frames).length <= 12);
    await until(cleaned, 9000);
});
