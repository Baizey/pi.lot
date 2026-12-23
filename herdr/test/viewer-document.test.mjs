import assert from "node:assert/strict";
import test from "node:test";
import { describe, format, localPath, pageAsset } from "../mods/artifact-inspector/document.js";
import { flowchart } from "../mods/artifact-inspector/flowchart.js";

const target = { path: "/review.MARKDOWN" };

test("only absolute local paths; format selection is not a catch-all link handler", () => {
    for (const path of [null, "./a.md", "file:///a.md", "//host/share.md", "/dev/x", "/proc/self/mem", "/a\n.md", "/a\u202e.md"])
        assert.equal(localPath(path), false);
    assert.ok(localPath("/work docs/a.md"));
    assert.equal(format("/a.JPEG"), "image");
    assert.equal(format("/a.html"), "html");
    assert.equal(format("/a.HTM"), "html");
    assert.equal(format("/a.WeBm"), "video");
    assert.equal(format("/a.mp4.js"), "text");
    assert.equal(format("/a.svg"), "text");
    assert.equal(format("/a.md.js"), "text");
});

test("only supported assets in or below the page directory, excluding hidden paths and traversal", () => {
    const page = "/project files/index.html";
    for (const ext of ["CSS", "js", "mjs", "png", "jpg", "jpeg", "gif", "bmp", "avif", "webp", "svg", "ico",
        "ttf", "otf", "woff", "woff2", "mp4", "webm", "mp3", "wav", "ogg"]) {
        assert.ok(pageAsset(page, `/project files/asset.${ext}`), ext);
        assert.ok(pageAsset(page, `/project files/nested/media/asset.${ext}`), ext);
    }
    assert.ok(pageAsset("/home/me/./page.html", "/var/home/me/css/theme.css"));
    for (const path of [null, "./app.js", "https://example.invalid/x.js", "/project files2/app.js", "/other/app.js",
        "/project files/nested/../app.js", "/project files/../app.js", "/project files/bad\n.js", "/project files/secret.txt",
        "/project files/./app.js", "/project files/.hidden/a.js", "/project files/.app.js", "/project files/foo//app.js",
        "/project files/base.css.bak", "/project files/movie.mov", "/project files/js", page]) assert.equal(pageAsset(page, path), false, path);
});

test("Markdown image syntax never reaches the native Markdown parser; source stays intact", () => {
    const source = "![file](file:/etc/x) ![ref][] ![short] ![[wiki]] [![x](data:x)](https://example.invalid)\n"
        + "![remote](https://example.invalid/x)\n![ref][a]\n[a]: https://example.invalid/a\n<img src='x'>";
    const doc = describe(source, target);
    assert.equal(doc.source, source);
    assert.ok(!doc.markdown.includes("!["));
    assert.equal(describe(source, { path: "/script.html" }).markdown, undefined);
});

test("source selection uses UTF-16 offsets after newline normalization and bounds the line hint", () => {
    const doc = describe("😀\r\nsection two\r\n", { ...target, line: 2, column: 7 });
    assert.deepEqual(doc.location, { label: "L2:7", range: { start: 3, end: 14 }, excerpt: "section two" });
    assert.match(describe("x", { ...target, line: Number.MAX_SAFE_INTEGER }).location.label, /outside/);
    assert.equal(describe("x\n", { ...target, line: 2 }).location.excerpt, "(blank line)");
});

test("reject binary/missing/oversize input; larger readable files fall back without truncation", () => {
    for (const text of [null, "", "a\0b", "x".repeat(262145)]) assert.ok(describe(text, target).error);
    for (const text of ["x".repeat(65537), "\n".repeat(2001)]) {
        const doc = describe(text, target);
        assert.equal(doc.source, text);
        assert.ok(!doc.markdown);
        assert.match(doc.note, /source only/);
    }
});

test("native flowchart subset: branches, node reuse, directions and fenced Markdown", () => {
    const diagram = 'flowchart TD\nA[Start] --> B{Ready?}\nB -->|Yes| C["Ship"]\nB -->|No| D[Wait]';
    const chart = describe(diagram, { path: "/example.mmd" }).chart;
    assert.equal(chart.nodes.length, 4);
    assert.equal(chart.edges[1].label, "Yes");
    assert.equal(chart.edges[1].to.label, "Ship");
    assert.equal(chart.edges[1].from, chart.edges[0].to);
    assert.ok(chart.edges[1].from.decision);
    assert.ok(chart.edges.every(({ from, to }) => to.y > from.y));
    assert.notEqual(chart.nodes[2].x, chart.nodes[3].x);
    assert.deepEqual(describe("# Notes\n```mermaid\n" + diagram + "\n```", target).chart, chart);
    assert.ok(flowchart("graph LR;A-->B-->C").edges.every(({ from, to }) => to.x > from.x));
});

test("unsupported, interactive, ambiguous and unbounded graphs fall back as a whole", () => {
    for (const source of ["sequenceDiagram", "flowchart LR\nA-->B\nclick B callback", "graph TD;A-->B-->A",
        "graph TD; A; B; C; D; A-->|yes|D; B-->|no|C", "graph LR;A;B;C;D;A-->D;B-->|no|C",
        "graph TB;A-->B-->C;A-->C", "graph TD;A-->B;A-->B", "graph TD;A[<img>]", "graph TD;A-->",
        "graph TD;" + Array.from({ length: 25 }, (_, n) => `N${n}`).join("-->")]) {
        assert.equal(flowchart(source), null, source);
        const fallback = describe(source, { path: "/x.mermaid" });
        assert.equal(fallback.source, source);
        assert.match(fallback.note, /Unsupported/);
    }
});
