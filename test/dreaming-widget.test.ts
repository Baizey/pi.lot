import assert from "node:assert/strict";
import test from "node:test";
import {stripVTControlCharacters} from "node:util";
import {initTheme} from "@earendil-works/pi-coding-agent";
import {theme} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import type {DreamStatus} from "../src/memory/MemoryRuntime.js";
import {DreamingWidget} from "../src/tui/DreamingWidget.js";
import {displayWidth} from "../src/tui/terminalText.js";

initTheme("dark");

test("dreaming shows the live phase without invented progress until inventory is ready", () => {
    let status: DreamStatus = {phase: "Resolving model"};
    const widget = new DreamingWidget(() => status, theme);
    assert.deepEqual(widget.render(80).map(stripVTControlCharacters), ["Dreaming · Resolving model"]);
    status = {phase: "Scanning sessions", total: 0};
    assert.deepEqual(widget.render(80).map(stripVTControlCharacters), ["Dreaming · Scanning sessions"]);
});

test("dreaming counts the active session but fills the bar only for finished sessions", () => {
    const status = {phase: "Editing", completed: 0, total: 4, tokens: 123, model: "local/one"};
    const widget = new DreamingWidget(() => status, theme);
    const row = () => stripVTControlCharacters(widget.render(80)[0]);
    assert.match(row(), /^Dreaming ░+ 1\/4 · Editing · 123 tokens · local\/one$/);
    status.completed = 2;
    assert.match(row(), /█+░+ 3\/4/);
    status.completed = 4;
    assert.match(row(), /█+ 4\/4/);
    assert.doesNotMatch(row(), /░/);
});

test("dreaming keeps deferred failures visible without adding a second row", () => {
    const widget = new DreamingWidget(() => ({phase: "Editing wiki", completed: 8, total: 452, failures: 7}), theme);
    const rows = widget.render(45);
    assert.equal(rows.length, 1);
    assert.match(stripVTControlCharacters(rows[0]), /9\/452 · 7 failed · Editing wiki/);
});

test("dreaming shows rejections neutrally and omits zero outcomes", () => {
    const status = {phase: "Editing", completed: 3, total: 8, failures: 0, rejected: 2};
    const widget = new DreamingWidget(() => status, theme);
    const [row] = widget.render(80);
    assert.match(stripVTControlCharacters(row), /4\/8 · 2 rejected · Editing$/);
    assert.ok(row.includes(theme.fg("muted", " · 2 rejected")));
    status.rejected = 0;
    assert.match(stripVTControlCharacters(widget.render(80)[0]), /4\/8 · Editing$/);
});

test("dreaming keeps failure warnings before rejections as the row shrinks", () => {
    const widget = new DreamingWidget(() => ({
        phase: "Editing", completed: 6, total: 8, failures: 1, rejected: 3, tokens: 100,
    }), theme);
    const [row] = widget.render(80);
    assert.ok(row.includes(theme.fg("warning", " · 1 failed")));
    assert.match(stripVTControlCharacters(row), /7\/8 · 1 failed · 3 rejected · Editing · 100 tokens$/);
    for (let width = 0; width <= 80; width++) {
        const lines = widget.render(width);
        assert.equal(lines.length, 1);
        assert.ok(displayWidth(lines[0]) <= width);
    }
    assert.match(stripVTControlCharacters(widget.render(26)[0]), /^Dreaming 7\/8 · 1 failed/);
});

test("dreaming prioritizes a compact remaining time ahead of usage and model", () => {
    const status = {phase: "Read", total: 4, etaSeconds: 15000, tokens: 123, model: "local/one"};
    const widget = new DreamingWidget(() => status, theme);
    const row = (width: number) => stripVTControlCharacters(widget.render(width)[0]);
    assert.match(row(80), /Read · ~4h 10m left · 123 tokens · local\/one$/);
    status.etaSeconds = 480;
    assert.match(row(45), /Read · ~8m left$/);
    status.etaSeconds = 30;
    assert.match(row(80), /Read · ~30s left · 123 tokens/);
    assert.match(row(36), /Read$/);
});

test("dreaming preserves a single bounded row and drops details before truncating the phase", () => {
    const widget = new DreamingWidget(() => ({
        phase: "Read\r\n夢", total: 3, tokens: 100, model: "local/\x1b[2Jone\ntwo",
    }), theme);
    for (let width = 0; width <= 80; width++) {
        const lines = widget.render(width);
        assert.equal(lines.length, 1);
        assert.ok(displayWidth(lines[0]) <= width);
        assert.doesNotMatch(lines[0], /[\r\n]|\x1b\[2J/);
    }
    assert.equal(stripVTControlCharacters(widget.render(22)[0]), "Dreaming 1/3 · Read 夢");
    assert.match(stripVTControlCharacters(widget.render(80)[0]), /local\/one two$/);
});
