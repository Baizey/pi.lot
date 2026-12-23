import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("../mods/artifact-inspector/render.py", import.meta.url));
const python = "/usr/bin/python3";
const skip = process.platform !== "linux" || !existsSync(python) ? "Needs Linux system Python" : false;

function fixture(t) {
    const home = mkdtempSync(join(tmpdir(), "viewer-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    function render(kind, path) {
        const result = spawnSync(python, ["-I", "-B", helper, kind, path, home], { encoding: "utf8", timeout: 10000 });
        assert.equal(result.status, 0, result.stderr);
        return JSON.parse(result.stdout);
    }
    return { home, render };
}

test("HTML becomes text blocks, not markup, references, styles or scripts", { skip }, t => {
    const { home, render } = fixture(t);
    const path = join(home, "review ; $(false).html");
    const html = '<head><title>ignored</title></head><h1>A &amp; B</h1><p>Hello <a href="javascript:bad">reader</a>'
        + '<img src="https://example.invalid/x"></p><script>doNotExecute()</script><style>body{}</style>'
        + '<iframe src="file:/x">hidden</iframe><li>&lt;img src=x&gt;</li>';
    writeFileSync(path, html);
    assert.deepEqual(render("html", path), { source: html, blocks: [
        { tag: "h1", text: "A & B" }, { tag: "p", text: "Hello reader" }, { tag: "li", text: "<img src=x>" }
    ] });
    const unicode = "<p>" + "😀".repeat(2049) + "</p>";
    writeFileSync(path, unicode);
    assert.deepEqual(render("html", path), { source: unicode, blocks: [] });
    writeFileSync(path, "<p>x</p>".repeat(257));
    assert.deepEqual(render("html", path).blocks, []);
});

test("helper rejects non-regular paths, over-limit, malformed and unsupported input", { skip }, t => {
    const { home, render } = fixture(t);
    const path = join(home, "test.html");
    writeFileSync(path, Buffer.from([255]));
    // Use an already known system link where available; no symlink creation permission required.
    if (lstatSync(python).isSymbolicLink()) assert.match(render("html", python).error, /regular file/);
    assert.match(render("html", home).error, /regular file/);
    assert.ok(render("html", path).error);
    assert.ok(render("video", path).error);
    truncateSync(path, 1048577);
    assert.match(render("html", path).error, /1 MiB/);
});

test("raster helper decodes an actual PNG, preserves input, isolates cache and rejects disguised HTML", { skip }, t => {
    const { home, render } = fixture(t);
    const path = join(home, "sample.png");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    writeFileSync(path, png);
    const result = render("image", path);
    if (result.error?.includes("Pillow")) return t.skip(result.error);
    assert.equal(result.error, undefined);
    assert.equal(result.width, 1);
    assert.equal(result.height, 1);
    assert.match(result.asset, /^preview-[a-z0-9_]+\.png$/);
    const cache = join(home, "data/artifact-inspector"), preview = join(cache, result.asset);
    assert.equal(statSync(cache).mode & 0o077, 0);
    assert.equal(statSync(preview).mode & 0o077, 0);
    assert.deepEqual(readFileSync(path), png);
    assert.deepEqual(readFileSync(preview).subarray(0, 8), png.subarray(0, 8));
    utimesSync(preview, 1, 1);
    const unrelated = join(cache, "original.png");
    writeFileSync(unrelated, png);
    utimesSync(unrelated, 1, 1);
    assert.notEqual(render("image", path).asset, result.asset);
    assert.ok(existsSync(preview), "another pane may still own this older preview");
    assert.ok(existsSync(unrelated));
    writeFileSync(path, '<svg><image href="https://example.invalid"/></svg>');
    assert.ok(render("image", path).error);
});
