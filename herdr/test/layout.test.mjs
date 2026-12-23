import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {pilotLayout, stage} from "../stage.mjs";

const agents = {id: "agents", type: "block", content: {mod: "sheet-side", props: {part: "agents"}}, min: 90};
const spaces = {id: "spaces", type: "block", content: {mod: "sheet-side", props: {part: "spaces"}}};
const base = {title: "My layout", children: [{children: [spaces, agents]}], link_handlers: ["image-viewer"]};

test("only replace the agent block, keep other handlers first and leave the input intact", () => {
    const original = structuredClone(base);
    const layout = pilotLayout(base);
    assert.deepEqual(base, original);
    assert.deepEqual(layout.children[0].children, [spaces, {...agents, content: {mod: "pilot-agents"}}]);
    assert.deepEqual(layout.link_handlers, ["image-viewer", "artifact-inspector"]);
    assert.deepEqual(pilotLayout({children: [agents]}).link_handlers, ["artifact-inspector"]);
});

test("do not guess how to replace a missing, duplicated or custom panel", () => {
    for (const children of [[], [agents, agents], [{...agents, content: {mod: "mine"}}]]) {
        assert.throws(() => pilotLayout({children}), /stock Agents/);
    }
    assert.throws(() => pilotLayout({...base, link_handlers: "other"}), /link handler/);
});

test("stage both mods into a fresh directory, never overwrite a prior build", t => {
    const dir = mkdtempSync(join(tmpdir(), "pilot-herdr-"));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const file = join(dir, "base.json");
    writeFileSync(file, JSON.stringify(base));
    const out = join(dir, "stage");
    stage(file, out);
    assert.deepEqual(readdirSync(out).sort(), ["layouts", "mods"]);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "layouts/pilot.json"))), pilotLayout(base));
    for (const name of ["pilot-agents", "artifact-inspector"]) {
        const files = readdirSync(join(out, "mods", name));
        assert.ok(files.includes("main.js") && files.includes("mod.json"));
        if (name === "artifact-inspector") {
            for (const file of ["render.py", "link.js", "browser.py", "browser.js", "renderer.mjs", "content.mjs"]) {
                assert.ok(files.includes(file), file);
            }
        }
        else assert.ok(files.includes("LICENSE-Herdr"));
        assert.ok(!files.includes("gpui-kit.d.ts") && !files.includes("jsconfig.json"));
    }
    assert.throws(() => stage(file, out), {code: "EEXIST"});
});
