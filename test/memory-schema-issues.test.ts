import assert from "node:assert/strict";
import test from "node:test";
import {Type} from "typebox";
import {schemaIssues} from "../src/memory/schemaIssues.js";

const proposal = Type.Object({
    edits: Type.Array(Type.Union([
        Type.Object({
            kind: Type.Literal("put"),
            title: Type.String(),
            content: Type.String({maxLength: 2000}),
        }, {additionalProperties: false}),
        Type.Object({
            kind: Type.Literal("landing"),
            content: Type.String({maxLength: 4000}),
        }, {additionalProperties: false}),
    ])),
});

test("edit diagnostics use only the selected branch and measure Unicode code points", () => {
    const put = {kind: "put", title: "sample", content: "🌱".repeat(2108)};
    assert.deepEqual(schemaIssues(proposal, {edits: [put]}), ["/edits/0/content maxLength 2000 (got 2108)"]);
    const landing = {kind: "landing", content: "x".repeat(4001)};
    assert.deepEqual(schemaIssues(proposal, {edits: [{...put, content: "ok"}, landing]}), [
        "/edits/1/content maxLength 4000 (got 4001)",
    ]);
});

test("missing and invalid edit fields never echo keys, pointer fragments or discriminator values", () => {
    const edit = {kind: "put", content: 12345, "private/field~\n": "hidden", "12345": "hidden"};
    assert.deepEqual(schemaIssues(proposal, {edits: [edit]}).sort(), [
        "/edits/0 additionalProperties", "/edits/0/content expected string", "/edits/0/title required",
    ]);
    assert.deepEqual(schemaIssues(proposal, {edits: [{kind: "hidden"}]}), ["/edits/0/kind const"]);
    assert.deepEqual(schemaIssues(proposal, {edits: [{}]}), ["/edits/0/kind required"]);
});

test("evidence diagnostics show bounds and array sizes, not submitted numbers", () => {
    const schema = Type.Object({evidence: Type.Array(Type.Integer({minimum: 0}), {maxItems: 2, uniqueItems: true})});
    assert.deepEqual(schemaIssues(schema, {evidence: [-7345, 6543, 6543]}).sort(), [
        "/evidence maxItems 2 (got 3)", "/evidence uniqueItems", "/evidence/0 minimum 0",
    ]);
});

test("an incomplete deletion reports its missing title, not a replacement body", () => {
    const edit = Type.Union([
        Type.Object({kind: Type.Literal("put"), content: Type.String()}),
        Type.Object({kind: Type.Literal("delete"), title: Type.String()}),
    ]);
    assert.deepEqual(schemaIssues(edit, {kind: "delete"}), ["/title required"]);
});

test("diagnostics stop at five and survive a throwing validator input", () => {
    const schema = Type.Object({accept: Type.Boolean()});
    assert.deepEqual(schemaIssues(Type.Array(schema), Array.from({length: 8}, () => ({}))),
        Array.from({length: 5}, (_, i) => `/${i}/accept required`));
    assert.deepEqual(schemaIssues(schema, {get accept() { throw new Error("hidden"); }}), ["/ invalid"]);
});
