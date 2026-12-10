import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import test, {type TestContext} from "node:test";
import {SessionManager, type ExtensionToolContext} from "@earendil-works/pi-coding-agent";
import {PilotSessionRuntime} from "../src/runtime/PilotSessionRuntime.js";
import {SqliteDatabase} from "../src/storage/sqlite.js";
import {WebSearchTool} from "../src/tools/web-search/WebSearchTool.js";
import {ToolDisplayRows} from "../src/tui/tool/ToolDisplayRows.js";
import {defaultWebSearchConfigFile} from "../src/web-search/WebSearchConfig.js";
import {createNativeExtensionApi} from "./fixtures/NativeExtensionApi.js";

const searxng = {baseUrl: "https://searx.example.test"};
const brave = {apiKey: "fixture-subscription-key"};
const privateBody = "private upstream diagnostic";

async function searchFixture(
    t: TestContext,
    configured: {searxng?: typeof searxng; brave?: typeof brave},
    responses: Response[],
) {
    const home = mkdtempSync(path.join(os.tmpdir(), "pilot-search-outcomes-"));
    t.after(() => rmSync(home, {recursive: true, force: true}));
    t.mock.method(os, "homedir", () => home);
    const file = defaultWebSearchConfigFile();
    mkdirSync(path.dirname(file), {recursive: true});
    writeFileSync(file, JSON.stringify({version: 1, providers: ["searxng", "brave"], ...configured}));

    const fetch = t.mock.method(globalThis, "fetch", async () => {
        const response = responses.shift();
        assert.ok(response, "unexpected provider request");
        return response;
    });
    const sessionManager: ExtensionToolContext["sessionManager"] = SessionManager.inMemory(home);
    const ctx = {sessionManager, cwd: home, hasUI: false, mode: "print"} as ExtensionToolContext;
    const runtime = new PilotSessionRuntime(ctx, {
        openDatabase: () => SqliteDatabase.test(false, ":memory:"),
        credentialIpcConfigStore: {load: () => ({})},
    });
    t.after(() => runtime.close());
    const tool = new WebSearchTool(await createNativeExtensionApi(), () => runtime, new ToolDisplayRows()).toolDefinition();
    return {
        execute: () => tool.execute("search-outcomes", {query: "fixture query"}, undefined, undefined, ctx),
        fetch,
    };
}

test("web_search returns an empty result when the available provider finds no matches", async (t) => {
    const fixture = await searchFixture(t, {searxng}, [Response.json({results: []})]);
    const result = await fixture.execute();
    assert.match(result.content.find((part) => part.type === "text")!.text, /no matching results/i);
    assert.equal(result.details.provider, null);
    assert.equal(result.details.resultCount, 0);
    assert.deepEqual(result.details.attempts.map(({status}) => status), ["empty", "unavailable"]);
    assert.equal(fixture.fetch.mock.callCount(), 1);
});

test("web_search distinguishes an unavailable configuration from an empty search", async (t) => {
    const fixture = await searchFixture(t, {}, []);
    await assert.rejects(fixture.execute(), (error: Error) => {
        assert.match(error.message, /unavailable/i);
        assert.match(error.message, /searxng/);
        assert.match(error.message, /brave/);
        return true;
    });
    assert.equal(fixture.fetch.mock.callCount(), 0);
});

test("web_search reports a failed provider even if the fallback search completes empty", async (t) => {
    const fixture = await searchFixture(t, {searxng, brave}, [
        new Response(privateBody, {status: 429}), Response.json({web: {results: []}}),
    ]);
    await assert.rejects(fixture.execute(), (error: Error) => {
        assert.match(error.message, /searxng/);
        assert.match(error.message, /429/);
        assert.match(error.message, /brave/);
        assert.match(error.message, /empty|no (matching )?results/i);
        assert.ok(!error.message.includes(privateBody));
        return true;
    });
    assert.equal(fixture.fetch.mock.callCount(), 2);
});

test("web_search reports a provider timeout without serializing the transport error", async (t) => {
    const fixture = await searchFixture(t, {searxng}, []);
    t.mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new Error(privateBody)));
    fixture.fetch.mock.mockImplementation(async (_input, init) => {
        init?.signal?.throwIfAborted();
        return Response.json({results: []});
    });
    await assert.rejects(fixture.execute(), (error: Error) => {
        assert.match(error.message, /searxng.*timed out/i);
        assert.ok(!error.message.includes(privateBody));
        return true;
    });
    assert.equal(fixture.fetch.mock.callCount(), 1);
});

test("web_search returns usable fallback citations without exposing raw failed-provider diagnostics", async (t) => {
    const citation = "https://docs.example.test/report";
    const fixture = await searchFixture(t, {searxng, brave}, [
        new Response(privateBody, {status: 503}), Response.json({web: {results: [{url: citation, title: "Report"}]}}),
    ]);
    const result = await fixture.execute();
    assert.ok(result.content.find((part) => part.type === "text")!.text.includes(citation));
    assert.equal(result.details.provider, "brave");
    assert.deepEqual(result.details.attempts.map(({status}) => status), ["error", "success"]);
    assert.ok(!JSON.stringify(result).includes(privateBody));
    assert.equal(fixture.fetch.mock.callCount(), 2);
});
