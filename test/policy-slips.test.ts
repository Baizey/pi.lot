import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import type {ExtensionAPI, ExtensionCommandContext} from "@earendil-works/pi-coding-agent";
import {PolicyCommand} from "../src/commands/PolicyCommand.js";
import {MAX_POLICY_REASON_LENGTH} from "../src/policy/PolicyGuidance.js";
import {PolicySlips} from "../src/policy/PolicySlips.js";

const slip = {name: "Local tests", text: "Use the local fixture.\nNo external data."};

function fixture(t: TestContext) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pilot-policy-slips-"));
    t.after(() => fs.rmSync(directory, {recursive: true, force: true}));
    return {directory, file: path.join(directory, "policy-slips.json"), slips: new PolicySlips(directory)};
}

test("policy slips persist privately and stale edits cannot replace concurrent changes", t => {
    const {directory, file, slips} = fixture(t);
    assert.deepEqual(slips.list(), []);
    assert.deepEqual(fs.readdirSync(directory), []);
    slips.save([], [slip]);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const other = new PolicySlips(directory);
    const snapshot = other.list();
    assert.deepEqual(snapshot, [slip]);
    const revised = {...slip, text: "Updated reason"};
    slips.save(slips.list(), [revised]);
    assert.throws(() => other.save(snapshot, []), /changed/);
    assert.deepEqual(other.list(), [revised]);
});

test("policy slips reject ambiguous names, unsafe terminal text and oversized entries", t => {
    const {slips} = fixture(t);
    for (const change of [
        {name: ""}, {name: "a\nb"}, {name: "a".repeat(49)}, {name: "a\u202eb"},
        {text: "  \n"}, {text: "a\x1b[0m"}, {text: "a\x9b"}, {text: "a\u2066"}, {text: "a\ud800"},
        {text: "a".repeat(MAX_POLICY_REASON_LENGTH + 1)}, {active: true},
    ]) assert.throws(() => slips.save([], [{...slip, ...change}]));
    assert.throws(() => slips.save([], [slip, {...slip, name: slip.name.toLowerCase()}]), /already exists/);
    assert.throws(() => slips.save([], Array.from({length: 65}, (_, i) => ({...slip, name: String(i)}))));
    const longest = {...slip, text: "界".repeat(MAX_POLICY_REASON_LENGTH)};
    slips.save([], [longest]);
    assert.deepEqual(slips.list(), [longest]);
});

test("policy slips never replace a corrupt or oversized catalog", t => {
    const {file, slips} = fixture(t);
    for (const data of ["[", "{}", JSON.stringify([slip, slip]), JSON.stringify([{...slip, text: "\x1b"}]),
        "[]".padEnd(600_000), Buffer.from('[{"name":"Test","text":"\xff"}]', "latin1")]) {
        fs.writeFileSync(file, data);
        assert.throws(() => slips.list(), /Invalid policy-slips.json/);
        assert.throws(() => slips.save([], [slip]), /Invalid policy-slips.json/);
        assert.deepEqual(fs.readFileSync(file), Buffer.from(data));
    }
});

test("policy slips never replace a symlinked catalog", t => {
    const {file, slips} = fixture(t);
    fs.writeFileSync(`${file}.target`, "[]");
    try {
        fs.symlinkSync(`${file}.target`, file);
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EPERM") {
            t.skip("Symlink creation is unavailable in this sandbox");
            return;
        }
        throw error;
    }
    assert.throws(() => slips.save([], [slip]), /Unable to read/);
    assert.ok(fs.lstatSync(file).isSymbolicLink());
});

test("/policy creates, previews, edits, renames and confirms deletion without activating slips", async t => {
    const {slips} = fixture(t);
    let command!: Parameters<ExtensionAPI["registerCommand"]>[1];
    const pi = {registerCommand(name: string, options: typeof command) {
        assert.equal(name, "policy");
        command = options;
    }} as ExtensionAPI;
    new PolicyCommand(pi, slips, () => assert.fail("Editing the library should not touch active guidance")).register();
    const errors: string[] = [];
    const previews: (string | undefined)[] = [];
    const run = async (action: string, name: string, answer?: string | boolean) => {
        const ctx = {mode: "rpc", hasUI: true, ui: {
            select: async (title: string, options: string[]) => {
                const choice = title === "Policy" ? action : name;
                assert.ok(options.includes(choice));
                return choice;
            },
            input: async () => action === "Create slip" ? name : answer,
            editor: async (_title: string, prefill?: string) => { previews.push(prefill); return answer; },
            confirm: async () => answer,
            notify(message: string, type: string) { if (type === "error") errors.push(message); },
        }} as unknown as ExtensionCommandContext;
        await command.handler("", ctx);
    };
    await run("Create slip", slip.name, slip.text);
    await run("View / edit slip", slip.name);
    assert.deepEqual(slips.list(), [slip]);
    await run("View / edit slip", slip.name, "Revised");
    assert.deepEqual(previews, [undefined, slip.text, slip.text]);
    await run("Rename slip", slip.name, "Fixture");
    await run("Delete slip", "Fixture", false);
    assert.deepEqual(slips.list(), [{name: "Fixture", text: "Revised"}]);
    await run("Delete slip", "Fixture", true);
    assert.deepEqual(slips.list(), []);
    assert.deepEqual(errors, []);
});
