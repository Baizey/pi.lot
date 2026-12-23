import assert from "node:assert/strict";
import test from "node:test";
import { describe, format, localPath } from "../mods/artifact-inspector/document.js";
import { flowchart } from "../mods/artifact-inspector/flowchart.js";

const target = { path: "/review.MARKDOWN" };

test("only absolute local paths; format selection is not a catch-all link handler", () => {
    for (const path of [null, "./a.md", "file:///a.md", "//host/share.md", "/dev/x", "/proc/self/mem", "/a\n.md", "/a\u202e.md"])
        assert.equal(localPath(path), false);
    assert.ok(localPath("/work docs/a.md"));
    assert.equal(format("/a.JPEG"), "image");
    assert.equal(format("/a.html"), "html");
    assert.equal(format("/a.svg"), "text");
    assert.equal(format("/a.md.js"), "text");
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
