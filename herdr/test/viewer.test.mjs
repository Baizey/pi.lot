import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test, { beforeEach } from "node:test";
import { setImmediate as tick } from "node:timers/promises";

// Model the native host at its module boundary. No real panes, storage, files
// or external programs are touched by a click, drop, picker or timer here.
let app;
const source = { machine: null, tab: "A", pane: "chat", space: "here", terminal: "fake" };
const host = {
    checking: () => false, focused: () => app.focus, panes: () => app.panes, theme: () => ({}),
    settings: () => ({ zoom: 1 }), appHome: () => "/app", notify: n => app.notices.push(n),
    window: () => ({ visible: true }), writeTextFile: async (path, text) => app.writes.push({ path, text }),
    pickFiles: async options => { app.picker = options; return app.pick; }, readTextFile: path => app.request({ path }),
    exec: (program, args, options) => app.request({ program, args, options }),
    nextCommand: () => new Promise(resolve => { app.deliver = resolve; }),
    run(cmd, args) {
        app.commands.push([cmd, args]);
        if (app.fail) throw new Error("Unavailable tab");
        if (cmd === "pane.split") app.panes.push({ tab: "A", mod: args.mod, pane: "viewer" });
        if (cmd === "pane.zoom") {
            const pane = app.panes.find(p => p.pane === args.pane);
            pane.zoomed = !pane.zoomed;
        }
        if (cmd === "artifact-inspector.inspect") app.deliver("inspect");
    }
};
function element(props = {}) {
    return new Proxy({}, { get: (self, method, el) => arg => {
        props[method] = arg;
        if (method === "child" && typeof arg === "string") app.labels.push(arg);
        if (method === "tooltip" && props.id) app.tooltips.set(props.id, arg);
        if (method === "on_click") app.buttons.set(props.id, () => arg({}, app.cx));
        if (method === "on_drop") app.drop = path => arg({ paths: [path] }, app.cx);
        return el;
    } });
}
const ui = {
    View: class {}, div: element, h_flex: element, v_flex: element, image: path => element({ path }), PathBuilder: {},
    EditorState: { new: options => ({ options, set_selected_range(range) { this.range = range; }, release() { this.released = true; } }) },
    Editor: { new: () => element() }, TextView: { markdown(id, text) { app.preview = { id, text }; return element(app.preview); } }
};
const modules = { herdr: host, "gpui-base": ui, "gpui-kit": ui, "fs/promises": { unlink: async path => app.deleted.push(path) } };
globalThis.viewerModules = modules;
const hooks = registerHooks({ resolve(name, context, next) {
    if (!Object.hasOwn(modules, name)) return next(name, context);
    const js = `export const { ${Object.keys(modules[name])} } = globalThis.viewerModules[${JSON.stringify(name)}];`;
    return { url: "data:text/javascript," + encodeURIComponent(js), shortCircuit: true };
} });
const { handleLink, takeRequest } = await import("../mods/artifact-inspector/link.js");
const { BrowserSurface } = await import("../mods/artifact-inspector/browser.js");
const { default: Inspector } = await import("../mods/artifact-inspector/main.js");
hooks.deregister();
delete globalThis.viewerModules;

class Harness {
    focus = { ...source, pane: "previous" };
    panes = [{ ...source }, { tab: "B", mod: "artifact-inspector" }];
    commands = [];
    requests = [];
    writes = [];
    labels = [];
    tooltips = new Map();
    deleted = [];
    notices = [];
    buttons = new Map();
    storage = new Map();
    view = new Inspector();
    cx = {
        notify() {}, spawn: fn => fn(this.cx), focus_handle: () => ({ focus() {}, release() {} }),
        timer: {
            after: (ms, fn) => this.timer = { ms, fire: () => fn(this.cx), cancel() { this.cancelled = true; } },
            every: () => ({ cancel() {} })
        }
    };

    click(path, coords, changes) {
        return handleLink({ source: { ...source, ...changes }, link: { kind: "file", raw: "untrusted", path, ...coords } });
    }

    request(args) {
        const read = Promise.withResolvers();
        this.requests.push({ ...read, ...args });
        return read.promise;
    }

    async start(path = "/notes draft.MD", content = "Hello") {
        assert.equal(this.click(path), "handled");
        this.view.init(null, this.cx);
        await tick();
        this.requests[0].resolve(content);
        await tick();
        this.render();
    }

    browser(kind, path, assets = []) {
        const request = this.requests.at(-1);
        assert.equal(request.program, "/usr/bin/python3");
        assert.deepEqual(request.args, ["-I", "-B", "/app/mods/artifact-inspector/browser.py", "/app", kind, path, ...assets]);
        return request;
    }

    render() {
        this.buttons.clear();
        this.labels = [];
        this.view.render();
    }

    press(label) {
        this.render();
        assert.ok(this.buttons.has(label), label);
        this.buttons.get(label)();
    }
}

beforeEach(() => {
    app = new Harness();
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
        getItem: key => app.storage.get(key), setItem: (key, value) => app.storage.set(key, value),
        removeItem: key => app.storage.delete(key)
    } });
});

test("manifest handles Markdown, pages and video; image, remote, missing and unrelated links pass through", () => {
    const manifest = JSON.parse(readFileSync(new URL("../mods/artifact-inspector/mod.json", import.meta.url)));
    assert.equal(manifest.link_handlers.length, 1);
    const [{ kind, pattern }] = manifest.link_handlers;
    assert.equal(kind, "file");
    assert.ok(pattern.startsWith("(?i)"));
    const rule = new RegExp(pattern.slice(4), "i");
    for (const ext of ["md", "MARKDOWN", "htm", "HTML", "mp4", "webm"])
        assert.ok(rule.test(`/file.${ext}`), ext);
    for (const ext of ["png", "JPG", "webp", "txt", "md.js", "mp4.html.bak", "mov", "mkv", "avi", "m4v", "mpg", "mpeg"]) {
        assert.ok(!rule.test(`/file.${ext}`), ext);
        assert.equal(app.click(`/file.${ext}`), "pass");
    }
    assert.equal(manifest.place, "none");
    assert.equal(manifest.palette[0].command, "pane.split");
    for (const path of [null, "./x.md", "//host/share.md", "/x.png", "/x.txt", "/x.md.js", "/x.html.js", "/x\n.md", "/proc/self/clip.mp4"])
        assert.equal(app.click(path), "pass");
    assert.equal(app.click("/x.md", { kind: "url", url: "https://example.invalid/x.md" }), "pass");
    for (const changes of [{ machine: "remote" }, { pane: null }, { pane: "stale" }, { tab: "B" }])
        for (const path of ["/x.md", "/x.HTML", "/x.mp4"]) assert.equal(app.click(path, {}, changes), "pass");
    app.panes[0].zoomed = true;
    assert.equal(app.click("/x.md"), "handled");
    assert.match(app.notices.at(-1).title, /Unzoom/);
    assert.equal(app.commands.length + app.requests.length + app.storage.size, 0);
});

test("one-shot handoff rejects stale, malformed or wrong-tab requests and clears failed commands", () => {
    app.click("/a.md");
    assert.equal(takeRequest("B"), null);
    assert.deepEqual(takeRequest("A"), { path: "/a.md" });
    assert.equal(takeRequest("A"), null);
    app.storage.set("artifact-inspector.next", JSON.stringify({ tab: "A", time: Date.now(),
        target: { path: "/page.html", mode: "run", assets: ["/chosen.js"] } }));
    assert.deepEqual(takeRequest("A"), { path: "/page.html" });
    for (const raw of ["{", JSON.stringify({ tab: "A", target: { path: "/a.md" }, time: 1 }),
        JSON.stringify({ tab: "A", target: { path: "/x.png" }, time: Date.now() })]) {
        app.storage.set("artifact-inspector.next", raw);
        assert.equal(takeRequest("A"), null);
        assert.equal(app.storage.size, 0);
    }
    app.fail = true;
    app.click("/b.md");
    assert.equal(app.storage.size, 0);
    assert.equal(app.notices.at(-1).level, "warning");
});

test("split and immediately restore focus; inert Markdown; zoom explicitly without reopening or losing mode", async () => {
    const input = "![tracker](https://example.invalid) <img src='x'> [x](javascript:blocked)";
    await app.start("/notes draft.MD", input);
    assert.deepEqual(app.commands, [["pane.split", { direction: "right", pane: "chat", mod: "artifact-inspector" }],
        ["pane.focus", { pane: "previous" }]]);
    assert.equal(app.storage.size, 0);
    assert.equal(app.requests[0].path, "/notes draft.MD");
    assert.ok(!app.preview.text.includes("!["));
    assert.equal(app.preview.raw_html, false);
    app.preview.on_link_click("javascript:blocked");
    assert.match(app.notices.at(-1).title, /disabled/);
    const editor = app.view.editor;
    assert.equal(editor.options.value, input);
    assert.equal(editor.options.readonly, true);
    app.press("Source");
    app.press("Full width");
    app.press("Restore");
    assert.equal(app.view.mode, "source");
    assert.equal(app.view.editor, editor);
    assert.equal(app.requests.length, 1);
    assert.deepEqual(app.commands.slice(2), Array(2).fill(["pane.zoom", { pane: "viewer" }]));
    app.panes.push({ tab: "A", mod: "artifact-inspector", pane: "another" });
    app.view.zoom();
    app.click("/another.md");
    assert.equal(app.commands.length, 4);
    assert.match(app.notices.at(-1).title, /Multiple/);
});

test("reuse and pin defer reads; newest request wins and never refocuses", async () => {
    await app.start();
    const old = app.view.editor;
    app.click("/review.md", { line: 2, column: 7 }); await tick();
    assert.ok(old.released);
    app.requests.at(-1).resolve("😀\r\nsection two\r\n"); await tick();
    assert.equal(app.view.mode, "source");
    assert.deepEqual(app.view.editor.range, { start: 3, end: 14 });
    app.press("Pin");
    app.click("/defer.md"); await tick(); app.click("/latest.md"); await tick();
    assert.equal(app.requests.length, 2);
    app.press("Switch"); await tick();
    const slow = app.requests.at(-1);
    assert.equal(slow.path, "/latest.md");
    app.click("/fresh.md"); await tick();
    app.requests.at(-1).resolve("fresh"); await tick(); slow.resolve("stale"); await tick();
    assert.equal(app.view.doc.source, "fresh");
    assert.ok(app.commands.slice(2).every(([cmd]) => cmd === "artifact-inspector.inspect"));
});

test("timeouts and failed reads are retryable, manual text uses source", async () => {
    await app.start();
    app.press("Reload"); await tick(); app.timer.fire();
    app.requests.at(-1).resolve("late"); await tick(); assert.match(app.view.doc.error, /timed out/);
    app.press("Reload"); await tick(); app.requests.at(-1).reject(new Error("private")); await tick();
    assert.match(app.view.doc.error, /Cannot read/);
    app.pick = ["/example.json"]; app.press("Open…"); await tick(); app.requests.at(-1).resolve("{}"); await tick();
    assert.equal(app.view.mode, "source");
});

test("HTML reader is plain text only; bad helper output or a missing interpreter fails closed", async () => {
    await app.start();
    const first = app.preview;
    app.drop("/page.html"); await tick();
    const source = '<script>alert(1)</script><p>![bad](https://example.invalid)</p>';
    const blocks = [{ tag: "p", text: "![bad](https://example.invalid)" }];
    app.requests.at(-1).resolve({ code: 0, stdout: JSON.stringify({ source, blocks }) }); await tick();
    app.view.render();
    assert.deepEqual(app.view.doc.blocks, blocks);
    assert.equal(app.preview, first, "Reader does not call the Markdown renderer");
    app.press("Source");
    assert.equal(app.view.editor.options.value, source);
    app.press("Reload"); await tick();
    app.requests.at(-1).resolve({ code: 0, stdout: JSON.stringify({ source, blocks: [{ tag: "p", text: {} }] }) }); await tick();
    assert.match(app.view.doc.error, /helper/);
    app.press("Reload"); await tick();
    app.requests.at(-1).reject(new Error("unavailable")); await tick();
    assert.match(app.view.doc.error, /Python/);
});

const page = "/demo/index.HTML";
const reader = { code: 0, stdout: JSON.stringify({
    source: '<script src="app.js"></script>\n<p>Example</p>', blocks: [{ tag: "p", text: "Example" }]
}) };

test("HTML clicks stay inert, including forged run hints, line links and reloads after running", async () => {
    await app.start(page, reader);
    assert.deepEqual(app.commands[0], ["pane.split", { direction: "right", pane: "chat", mod: "artifact-inspector" }]);
    assert.equal(app.view.mode, "preview");
    assert.ok(app.buttons.has("Reader") && !app.buttons.has("+ Assets…"));
    assert.match(app.tooltips.get("Run page"), /scripts/);
    const staleRun = app.buttons.get("Run page");
    app.click(page, { line: 2, run: true, mode: "html", assets: ["/demo/app.js"] }); await tick();
    app.requests.at(-1).resolve(reader); await tick();
    staleRun(); await tick();
    assert.equal(app.view.mode, "source");
    assert.equal(app.view.doc.location.label, "L2");
    assert.equal(app.requests.length, 2);
    for (const { args } of app.requests) assert.deepEqual(args, ["-I", "-B", "/app/mods/artifact-inspector/render.py", "html", page, "/app"]);
    app.press("Run page"); await tick();
    const launch = app.browser("html", page);
    app.press("Full width"); app.press("Restore");
    assert.equal(app.requests.length, 3);
    launch.resolve({ code: 0, stdout: JSON.stringify({ error: "Chromium unavailable" }) }); await tick();
    app.render();
    assert.match(app.labels.join(" "), /Chromium unavailable/);
    app.press("Reader");
    assert.equal(app.view.mode, "preview");
    app.press("Run page"); await tick();
    app.browser("html", page);
    app.press("Reload"); await tick();
    assert.equal(app.requests.at(-1).args[2], "/app/mods/artifact-inspector/render.py");
    app.requests.at(-1).resolve(reader); await tick(); app.render();
    assert.equal(app.requests.length, 5);
    assert.ok(!app.buttons.has("+ Assets…"));
});

test("a script-only page opens in Source and returns there without running again", async () => {
    const source = "<script>run()</script>";
    await app.start(page, { code: 0, stdout: JSON.stringify({ source, blocks: [] }) });
    assert.equal(app.view.mode, "source");
    assert.equal(app.requests.length, 1);
    assert.ok(!app.buttons.has("Reader"));
    app.press("Run page"); await tick();
    app.browser("html", page);
    app.press("Source"); app.render();
    assert.equal(app.view.editor.options.value, source);
    assert.equal(app.requests.length, 2);
    assert.ok(!app.buttons.has("+ Assets…"));
});

test("only explicitly selected page assets restart a running page; stale picker results are ignored", async t => {
    const close = t.mock.method(BrowserSurface.prototype, "close");
    await app.start(page, reader);
    app.press("Run page"); await tick();
    for (const selection of [null, ["/demo/a.css", "/other/app.js"], ["/demo/private.txt"]]) {
        app.pick = selection;
        app.press("+ Assets…"); await tick();
    }
    assert.equal(app.picker.multiple, true);
    assert.equal(app.notices.length, 2);
    assert.equal(app.requests.length, 2);
    assert.equal(close.mock.callCount(), 0);
    const chosen = ["/demo/a.css", "/demo/scripts/app.js", "/demo/media/photo.png"];
    app.pick = chosen;
    app.press("+ Assets…"); await tick();
    app.browser("html", page, chosen);
    assert.equal(close.mock.callCount(), 1);
    app.pick = [chosen[1], "/demo/chart.js"];
    app.press("+ Assets…"); await tick();
    app.browser("html", page, [...chosen, "/demo/chart.js"]);
    const late = Promise.withResolvers();
    app.pick = late.promise;
    app.press("+ Assets…"); app.press("Source");
    late.resolve(["/demo/late.js"]); await tick();
    assert.equal(app.requests.length, 4);
    assert.equal(close.mock.callCount(), 3);
    app.press("Run page"); await tick();
    app.browser("html", page);
    await app.view.close();
    assert.equal(close.mock.callCount(), 4);
});

test("pinned video waits for Switch; reload retries; replacement and close stop the renderer", async t => {
    const close = t.mock.method(BrowserSurface.prototype, "close");
    await app.start();
    app.press("Pin");
    app.click(page); await tick(); app.click("/clip.mp4", { line: 4 }); await tick();
    assert.equal(app.requests.length, 1);
    app.press("Switch"); await tick();
    app.browser("video", "/clip.mp4");
    app.press("Full width"); app.press("Restore");
    assert.equal(app.requests.length, 2);
    assert.ok(!app.buttons.has("Run page"));
    app.press("Reload"); await tick();
    app.browser("video", "/clip.mp4");
    assert.equal(close.mock.callCount(), 1);
    app.pick = [page]; app.press("Open…"); await tick();
    assert.equal(close.mock.callCount(), 2);
    const pending = app.requests.at(-1), timeout = app.timer;
    assert.equal(pending.args[3], "html");
    app.drop("/other.WeBM"); await tick();
    assert.ok(timeout.cancelled);
    timeout.fire(); pending.resolve(reader); await tick(); app.render();
    assert.ok(!app.buttons.has("Run page"));
    app.browser("video", "/other.WeBM");
    app.pick = ["/movie.mp4"]; app.press("Open…"); await tick();
    app.browser("video", "/movie.mp4");
    await app.view.close();
    assert.equal(close.mock.callCount(), 4);
    assert.equal(app.writes.length, 0);
});

test("stale renderer startup closes only its own session and releases its focus", async () => {
    const session = "a".repeat(32);
    let released = 0;
    app.cx.focus_handle = () => ({ release() { released++; } });
    const surface = new BrowserSurface("/demo.mp4", "video", [], "A", app.cx);
    await surface.close();
    app.browser("video", "/demo.mp4").resolve({code: 0, stdout: JSON.stringify({session})});
    await tick();
    await surface.close();
    assert.equal(released, 1);
    assert.deepEqual(app.writes, [{path: `/app/data/artifact-inspector/browser/stream-${session}/close`, text: ""}]);
});

test("hidden startup can wait for a frame; resume precedes the first input", async t => {
    let now = 100000;
    t.mock.method(Date, "now", () => now);
    app.focus.tab = "B";
    const surface = new BrowserSurface("/demo.mp4", "video", [], "A", app.cx);
    app.browser("video", "/demo.mp4").resolve({code: 0, stdout: JSON.stringify({session: "b".repeat(32)})});
    await tick();
    assert.deepEqual(JSON.parse(app.writes[0].text), [["visible", false]]);
    async function frame(n) {
        await tick(); // The input write must complete before the state read.
        app.requests.at(-1).resolve(JSON.stringify({frame: n, time: now}));
        await tick();
    }
    await frame(0);
    now += 30000;
    surface.tick(app.cx); await frame(0);
    assert.equal(surface.closed, false);
    app.focus.tab = "A";
    now += 300;
    surface.tick(app.cx); await frame(4);
    assert.equal(surface.frame, 4);
    now += 300;
    app.focus.tab = "B";
    surface.tick(app.cx); await frame(4);
    app.focus.tab = "A";
    surface.send(["down", 0.3, 0.5], app.cx);
    assert.deepEqual(JSON.parse(app.writes.at(-1).text), [["visible", true], ["down", 0.3, 0.5]]);
    await surface.close();
    assert.match(app.writes.at(-1).path, /\/close$/);
});

test("explicit image path goes to a fixed program; pan bounds and cache ownership survive races and close", async () => {
    await app.start();
    const path = "/pictures/$(unsafe).png";
    app.drop(path); await tick();
    const request = app.requests.at(-1);
    assert.equal(request.program, "/usr/bin/python3");
    assert.deepEqual(request.args, ["-I", "-B", "/app/mods/artifact-inspector/render.py", "image", path, "/app"]);
    assert.ok(request.options.timeout <= 10000);
    const result = asset => ({ code: 0, stdout: JSON.stringify({ asset, width: 800, height: 600 }) });
    request.resolve(result("preview-first.png")); await tick();
    const photo = app.view.photo;
    photo.width = 400; photo.height = 300; photo.fit();
    assert.equal(photo.scale, 0.5);
    app.press("1:1"); photo.pan(-1000, 1000);
    assert.deepEqual([photo.x, photo.y], [-200, 150]);
    app.press("Full width"); app.press("Restore");
    assert.equal(app.view.photo, photo);
    assert.equal(photo.scale, 1);
    app.drop("/bad.png"); await tick();
    app.requests.at(-1).resolve(result("../original.png")); await tick();
    assert.ok(app.view.doc.error);
    app.drop("/late.webp"); await tick();
    const late = app.requests.at(-1);
    app.drop("/last.png"); await tick();
    late.resolve(result("preview-late.png")); await tick();
    app.requests.at(-1).resolve(result("preview-last.png")); await tick();
    await app.view.close();
    assert.deepEqual(app.deleted, ["first", "late", "last"].map(name => `/app/data/artifact-inspector/preview-${name}.png`));
});
