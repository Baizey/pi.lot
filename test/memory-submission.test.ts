import assert from "node:assert/strict";
import test from "node:test";
import type {TextContent} from "@earendil-works/pi-ai";
import {finalSubmission} from "../src/memory/finalSubmission.js";

function signed(text: string, phase: "commentary" | "final_answer"): TextContent {
    return {type: "text", text, textSignature: JSON.stringify({v: 1, id: `msg_${phase}`, phase})};
}

const commentary = signed("Checking evidence", "commentary");
const final = signed('{"notes":[]}', "final_answer");

test("only signed commentary is omitted from a marked submission", () => {
    assert.equal(finalSubmission([commentary, {type: "thinking", thinking: "private"}, final]), final.text);
    assert.equal(finalSubmission([commentary, signed("Result: {}", "final_answer")]), "Result: {}");
});

test("without a marked final the entire visible response must parse", () => {
    assert.equal(finalSubmission([{type: "text", text: "{"}, {type: "text", text: "}"}]), "{\n}");
    assert.throws(() => JSON.parse(finalSubmission([commentary, {type: "text", text: "{}"}])));
    assert.throws(() => finalSubmission([signed('{"accept":true}', "commentary")]));
});

test("ambiguous blocks cannot combine into valid JSON or be silently dropped", () => {
    assert.throws(() => JSON.parse(finalSubmission([signed("{", "final_answer"), signed("}", "final_answer")])));
    for (const textSignature of [undefined, "{", '{"phase":"commentary"}', '{"v":2,"id":"msg","phase":"commentary"}']) {
        const extra: TextContent = {type: "text", text: " ", textSignature};
        assert.throws(() => JSON.parse(finalSubmission([extra, final])));
        assert.throws(() => JSON.parse(finalSubmission([final, extra])));
    }
});
